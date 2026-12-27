/**
 * prava sessions create — Create payment session and poll for token
 *
 * Posts to /v1/sessions/agent with the flat multi-product schema.
 * Polls /v1/sessions/agent/:sessionId/payment-result for tokenization.
 * Decrypts the encrypted response and prints token/cryptogram/expiry.
 *
 * Exit codes: 0 = success, 1 = error/timeout, 2 = not linked
 */

import { AgentStore } from '../storage/agent-store.js';
import { PravaClient } from '../http/client.js';
import { decryptTokenPayload, type DecryptedToken, type EncryptedPayload } from '../crypto/decrypt.js';
import { isUsablePrivateKey } from '../crypto/keys.js';
import { config } from '../config.js';

const POLL_INITIAL_INTERVAL_MS = 3_000;
const POLL_MAX_INTERVAL_MS = 20_000;
const POLL_MAX_WAIT_MS = 10 * 60 * 1000; // 10 minutes

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SessionCreateResponse {
  session_id: string;
  payment_url: string;
  expires_at: string;
}

interface SessionResultResponse {
  session_id?: string;
  status: string;
  encrypted_payload?: EncryptedPayload;
}

/** Exponential backoff: 3s → 4.5s → 6.75s → ... cap at 20s */
function nextInterval(current: number): number {
  return Math.min(current * 1.5, POLL_MAX_INTERVAL_MS);
}

function retryAfterMs(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof Error && (error.name === 'AbortError' || error.message === 'fetch failed'));
}

function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  return ['ephemeral_public_key', 'iv', 'auth_tag', 'data']
    .every((field) => typeof payload[field] === 'string' && payload[field].length > 0);
}

/**
 * Decrypt without letting an error escape: crypto errors are noise to the user, and a JSON parse
 * error quotes the decrypted plaintext (i.e. the credentials).
 */
function readCredentials(payload: EncryptedPayload, publicKey: string): DecryptedToken | undefined {
  let token: DecryptedToken;
  try {
    token = decryptTokenPayload(payload, publicKey);
  } catch {
    return undefined;
  }
  // The agent route does not document field types, so numeric values are accepted too.
  const usable = token && [token.token, token.cryptogram, token.expiry_month, token.expiry_year]
    .every((field: unknown) => typeof field === 'number' || (typeof field === 'string' && field.length > 0));
  return usable ? token : undefined;
}

export async function sessionsCreateCommand(opts: {
  totalAmount: string;
  currency: string;
  merchantName: string;
  merchantUrl: string;
  merchantCountry: string;
  product: string[];
}): Promise<void> {
  const store = new AgentStore();
  const data = store.load();

  if (!data) {
    console.error('No agent configured. Run: prava setup --name "<name>"');
    process.exit(2);
  }

  // Auto-check link status if not linked locally
  if (!data.linked) {
    const client = new PravaClient();
    try {
      const response = await client.request<{ status: string; agent_id?: string }>({
        method: 'GET',
        path: `/v1/agents/link/status?lid=${data.linkId}`,
      });

      if (response.data.status === 'approved' && response.data.agent_id) {
        data.linked = true;
        data.agentId = response.data.agent_id;
        data.linkedAt = new Date().toISOString();
        store.save(data);
      } else {
        console.error('Agent not linked. Run: prava setup --name "<name>"');
        process.exit(2);
      }
    } catch {
      console.error('Agent not linked. Run: prava setup --name "<name>"');
      process.exit(2);
    }
  }

  // Parse product JSON strings
  const products = opts.product.map((p) => {
    try {
      const parsed = JSON.parse(p);
      return {
        description: parsed.description as string,
        unit_price: parsed.unit_price as string,
        quantity: (parsed.quantity as number) || 1,
      };
    } catch {
      console.error(`Invalid product JSON: ${p}`);
      console.error('Expected format: \'{"description":"...","unit_price":"...","quantity":1}\'');
      process.exit(1);
    }
  });

  if (products.length === 0) {
    console.error('At least one --product is required.');
    process.exit(1);
  }

  const client = new PravaClient();

  // Create session
  const sessionResponse = await client.request<SessionCreateResponse>({
    method: 'POST',
    path: '/v1/sessions/agent',
    body: {
      total_amount: opts.totalAmount,
      currency: opts.currency.toUpperCase(),
      merchant_name: opts.merchantName,
      merchant_url: opts.merchantUrl,
      merchant_country: opts.merchantCountry.toUpperCase(),
      products,
    },
    agentId: data.agentId,
    privateKey: data.privateKey,
  });

  if (sessionResponse.status !== 201 && sessionResponse.status !== 200) {
    const errData = sessionResponse.data as any;
    console.error(`Failed to create session: ${errData?.error?.message || JSON.stringify(errData)}`);
    process.exit(1);
  }

  const session = sessionResponse.data;

  console.log(`\nSession created.`);
  console.log(`Session ID: ${session.session_id}`);
  console.log(`Payment URL: ${session.payment_url}`);
  console.log(`\nShare this URL to complete card entry.`);
  console.log(`Run \`prava sessions poll --session-id ${session.session_id}\` to wait for card entry.`);
}

export async function sessionsPollCommand(opts: {
  sessionId: string;
}): Promise<void> {
  const store = new AgentStore();
  const data = store.load();

  if (!data) {
    console.error('No agent configured. Run: prava setup --name "<name>"');
    process.exit(2);
  }

  if (!data.linked || !data.agentId) {
    console.error('Agent not linked. Run: prava setup --name "<name>"');
    process.exit(2);
  }

  // Check up front: inside the loop a bad key can surface as a TypeError, just like a network failure.
  if (!isUsablePrivateKey(data.privateKey)) {
    console.error('Invalid local agent configuration: the signing key is missing or unusable. No request was sent.');
    process.exit(2);
  }

  const client = new PravaClient();

  console.log(`Waiting for card entry on session ${opts.sessionId}...`);

  const repollHint =
    `Re-run \`prava sessions poll --session-id ${opts.sessionId}\`. ` +
    'Do not create another session automatically; this one may still be payable.';
  const startTime = Date.now();
  let interval = POLL_INITIAL_INTERVAL_MS;

  while (Date.now() - startTime < POLL_MAX_WAIT_MS) {
    await sleep(Math.min(interval, POLL_MAX_WAIT_MS - (Date.now() - startTime)));
    if (Date.now() - startTime >= POLL_MAX_WAIT_MS) break;
    process.stdout.write('.');

    let resultResponse;
    try {
      resultResponse = await client.request<SessionResultResponse>({
        method: 'GET',
        path: `/v1/sessions/agent/${opts.sessionId}/payment-result`,
        agentId: data.agentId,
        privateKey: data.privateKey,
        // Never outlive the polling deadline, but keep the configured per-request timeout.
        timeoutMs: Math.min(
          config.requestTimeoutMs,
          Math.max(1, POLL_MAX_WAIT_MS - (Date.now() - startTime)),
        ),
      });
    } catch (error) {
      if (!isNetworkFailure(error)) {
        // Never print the raw error.
        console.error('\n\nSession polling failed: could not send the request. Check the local agent configuration.');
        process.exit(1);
      }
      interval = nextInterval(interval);
      continue;
    }

    if (resultResponse.status === 429) {
      // A long Retry-After is honored; the sleep above still stops at the polling deadline.
      const retryAfter = retryAfterMs(resultResponse.headers?.['retry-after'], Date.now());
      interval = Math.max(retryAfter ?? 0, nextInterval(interval));
      continue;
    }

    if (resultResponse.status === 408 || (resultResponse.status >= 500 && resultResponse.status <= 599)) {
      interval = nextInterval(interval);
      continue;
    }

    if (resultResponse.status === 404) {
      console.error('\n\nSession not found. Check the session ID.');
      process.exit(1);
    }
    if (resultResponse.status === 401 || resultResponse.status === 403) {
      console.error('\n\nNot authorized to poll this session. Check agent authorization.');
      process.exit(1);
    }
    if (resultResponse.status !== 200) {
      console.error(`\n\nSession polling failed (HTTP ${resultResponse.status}). ${repollHint}`);
      process.exit(1);
    }

    const result: SessionResultResponse | null | undefined = resultResponse.data;
    if (result?.session_id != null && result.session_id !== opts.sessionId) {
      console.error(`\n\nInvalid session result response. ${repollHint}`);
      process.exit(1);
    }

    if (result?.status === 'completed' && isEncryptedPayload(result.encrypted_payload)) {
      const token = readCredentials(result.encrypted_payload, data.publicKey);
      if (!token) {
        console.error(`\n\nCould not read the payment credentials. ${repollHint}`);
        process.exit(1);
      }
      console.log(`\n\nCard tokenized.\n`);
      console.log(`Token:        ${token.token}`);
      console.log(`Cryptogram:   ${token.cryptogram}`);
      console.log(`Expiry:       ${token.expiry_month}/${token.expiry_year}`);
      return;
    }
    if (result?.status === 'failed') {
      console.error('\n\nTokenization failed.');
      process.exit(1);
    }
    // Anything else is not a result yet: a pending or unknown status, an empty or malformed body, or
    // 'completed' without a full encrypted payload. Keep polling until the deadline.
    interval = nextInterval(interval);
  }

  console.error(`\n\nSession polling timed out. ${repollHint}`);
  process.exit(1);
}

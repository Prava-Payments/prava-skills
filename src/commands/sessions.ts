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
import { SessionPollStore } from '../storage/session-poll-store.js';
import { PravaClient } from '../http/client.js';
import { decryptTokenPayload, type DecryptedToken, type EncryptedPayload } from '../crypto/decrypt.js';
import { isMatchingKeyPair } from '../crypto/keys.js';
import { config } from '../config.js';

const POLL_INITIAL_INTERVAL_MS = 3_000;
const POLL_MAX_INTERVAL_MS = 20_000;
const POLL_MAX_WAIT_MS = 10 * 60 * 1000; // 10 minutes
const FINAL_CHECK_WINDOW_MS = 4_000;
const PROCESSING_RECHECK_MS = 30_000; // Fixed extra time for a post-deadline lookup that is still 'processing'

function expiryTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return undefined;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const calendarDay = new Date(Date.UTC(year, month - 1, day));
  if (calendarDay.getUTCFullYear() !== year || calendarDay.getUTCMonth() + 1 !== month || calendarDay.getUTCDate() !== day) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Timers may fire before their target; always re-check the clock. */
async function waitUntil(target: number): Promise<void> {
  while (Date.now() < target) await sleep(target - Date.now());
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

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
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
 * Statuses that may mean an approval exists. Neither proves it without credentials, and
 * 'awaiting_result' is not documented for the agent route, so both are only grounds for caution.
 */
function mayIndicateApproval(result: SessionResultResponse | null | undefined): boolean {
  return result?.status === 'completed' || result?.status === 'awaiting_result';
}

/**
 * True only when the server clearly answered that nothing has started. 'processing' is not pending:
 * the merchant route documents it as an existing transaction, and the agent route is unverified.
 */
function isConfirmedPending(status: number, result: SessionResultResponse | null | undefined): boolean {
  if (status === 202 && result?.status == null) return true;
  return (status === 200 || status === 202) && result?.status === 'pending';
}

const unconfirmedResultMessage = 'The payment result could not be confirmed; an approved payment may already exist. Stop polling and tell the user. Ask before checking this session again or creating a replacement session.';

const invalidKeyPairMessage = 'Invalid local agent configuration: the signing key pair is missing, unusable, or mismatched. No request was sent. Ask the user to contact Prava support; preserve the current agent credentials and any unresolved sessions.';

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

function retryAfterGuidance(until: number, status: number, serverExpiry: number | undefined): string {
  const date = new Date(until);
  const waitUntilText = Number.isFinite(date.getTime()) ? date.toISOString() : 'the server-requested delay has elapsed';
  const reason = status === 429 ? 'Rate limited' : 'Service temporarily unavailable';
  const later = serverExpiry !== undefined && until < serverExpiry
    ? ` The session may still be payable until ${new Date(serverExpiry).toISOString()}; ask the user before checking this same session once more after the wait.`
    : ' The payment result could not be confirmed; an approved payment may already exist.';
  return `\n\n${reason} (HTTP ${status}, Retry-After). Do not retry before ${waitUntilText}. Stop this poll and tell the user.${later} Do not automatically poll again or create a replacement session.`;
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

  if (!isMatchingKeyPair(data.privateKey, data.publicKey)) {
    console.error(invalidKeyPairMessage);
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
        const current = store.load();
        if (!current || current.privateKey !== data.privateKey || current.publicKey !== data.publicKey || current.linkId !== data.linkId) {
          console.error('Local agent configuration changed during linking. Stop and check the current agent before creating a session.');
          process.exit(2);
        }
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

  if (!data.agentId) {
    console.error('Agent not linked. Check the current agent before creating a session.');
    process.exit(2);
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
  const createdAt = Date.now();
  const serverExpiry = expiryTime(session.expires_at);
  const deadline = serverExpiry ?? createdAt + POLL_MAX_WAIT_MS;

  console.log(`\nSession created.`);
  console.log(`Session ID: ${session.session_id}`);
  console.log(`Payment URL: ${session.payment_url}`);
  console.log(`Expires at: ${serverExpiry !== undefined ? session.expires_at : 'unavailable; polling is limited to 10 minutes from creation'}`);
  console.log(`\nShare this URL to complete card entry.`);
  console.log(`Run \`prava sessions poll --session-id ${session.session_id}\` to wait for card entry.`);
  const saved = new SessionPollStore(store).createOrLoad(data.agentId, session.session_id, {
    deadline: new Date(deadline).toISOString(),
    ...(serverExpiry !== undefined ? { serverExpiresAt: session.expires_at } : {}),
  });
  if (saved.kind !== 'found') {
    console.error('Warning: could not save the polling deadline locally. Keep this session ID and payment URL. If one poll invocation times out, stop and tell the user; do not automatically poll again or create a replacement session.');
  }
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
  if (!isMatchingKeyPair(data.privateKey, data.publicKey)) {
    console.error(invalidKeyPairMessage);
    process.exit(2);
  }

  const now = Date.now();
  const pollStore = new SessionPollStore(store);
  let lookup = pollStore.load(data.agentId, opts.sessionId);
  if (lookup.kind === 'missing') {
    lookup = pollStore.createOrLoad(data.agentId, opts.sessionId, {
      deadline: new Date(now + POLL_MAX_WAIT_MS).toISOString(),
    });
  }
  const savedRecord = lookup.kind === 'found' ? lookup.record : undefined;
  const savedDeadline = expiryTime(savedRecord?.deadline);
  const savedServerExpiry = expiryTime(savedRecord?.serverExpiresAt);
  const trackingAvailable = savedDeadline !== undefined &&
    (savedRecord?.serverExpiresAt === undefined || savedServerExpiry !== undefined);
  if (!trackingAvailable) {
    console.error('Warning: polling deadline storage is unavailable or unusable. This is the only automatic poll attempt; if it times out, stop and tell the user. Do not automatically poll again or create a replacement session.');
  }
  const serverExpiry = trackingAvailable ? savedServerExpiry : undefined;
  const recoveryDeadline = trackingAvailable
    ? Math.min(savedDeadline, serverExpiry ?? Infinity) : now + POLL_MAX_WAIT_MS;
  const client = new PravaClient();
  const stopHint = 'Stop polling and tell the user. Do not create another session automatically.';

  // Strongest status seen that may indicate an approval. Never cleared: a later response must not hide it.
  let observedStatus: string | undefined;
  const conflictNote = () => observedStatus === undefined ? '' :
    ` The server earlier reported status '${observedStatus}' for this session, so the outcome is uncertain. Tell the user about both statuses. Do not create a replacement session automatically.`;

  /** One read-only status request. Returns undefined on a network failure. */
  const requestResult = async (timeoutMs: number) => {
    try {
      return await client.request<SessionResultResponse | null | undefined>({
        method: 'GET',
        path: `/v1/sessions/agent/${opts.sessionId}/payment-result`,
        agentId: data.agentId,
        privateKey: data.privateKey,
        timeoutMs,
      });
    } catch (error) {
      if (isNetworkFailure(error)) return undefined;
      // Never print the raw error.
      console.error('\n\nSession polling failed: could not send the request. Check the local agent configuration.');
      process.exit(1);
    }
  };

  /**
   * Handles a non-transient response. Returns true once credentials are printed, false when there is
   * no result yet, and exits on every terminal outcome.
   */
  const handleResult = (status: number, result: SessionResultResponse | null | undefined): boolean => {
    if (status === 404) {
      console.error(`\n\nSession not found. Check the session ID. ${stopHint}`);
      process.exit(1);
    }
    if (status === 401 || status === 403) {
      console.error(`\n\nNot authorized to poll this session. Check agent authorization. ${stopHint}`);
      process.exit(1);
    }
    if (status !== 200 && status !== 202) {
      console.error(`\n\nSession polling failed (HTTP ${status}). ${stopHint}`);
      process.exit(1);
    }
    if (result?.session_id != null && result.session_id !== opts.sessionId) {
      console.error(`\n\nInvalid session result response. ${stopHint}`);
      process.exit(1);
    }
    // Conservatively allow a 202 to remain pending; completion still requires HTTP 200.
    if (status === 202) return false;
    if (result?.status === 'completed' && isEncryptedPayload(result.encrypted_payload)) {
      const token = readCredentials(result.encrypted_payload, data.publicKey);
      if (!token) {
        console.error(`\n\nCould not read the payment credentials. ${stopHint}`);
        process.exit(1);
      }
      console.log(`\n\nCard tokenized.\n`);
      console.log(`Token:        ${token.token}`);
      console.log(`Cryptogram:   ${token.cryptogram}`);
      console.log(`Expiry:       ${token.expiry_month}/${token.expiry_year}`);
      return true;
    }
    if (result?.status === 'failed') {
      console.error(`\n\nTokenization failed.${conflictNote()}`);
      process.exit(1);
    }
    if (result?.status === 'expired') {
      console.error(`\n\nServer confirmed the session expired. Stop polling. Tell the user and ask before creating a replacement session.${conflictNote()}`);
      process.exit(1);
    }
    // Anything else is not a result yet: a pending or unknown status, an empty or malformed body, or
    // 'completed' without a full encrypted payload.
    return false;
  };

  console.log(`Waiting for card entry on session ${opts.sessionId}...`);

  const deadline = Math.min(Date.now() + POLL_MAX_WAIT_MS, recoveryDeadline);
  const latestStart = deadline - Math.min(FINAL_CHECK_WINDOW_MS, config.requestTimeoutMs);
  let interval = POLL_INITIAL_INTERVAL_MS;
  let retryAfterUntil = 0;
  let requested = false;
  let confirmedPending = false; // Describes the latest check only.

  while (Date.now() < latestStart) {
    confirmedPending = false;
    const nextStart = Math.max(Date.now() + interval, retryAfterUntil);
    await waitUntil(Math.min(nextStart, latestStart));
    if (Date.now() >= deadline) break;
    if (Date.now() < retryAfterUntil) continue;
    process.stdout.write('.');
    requested = true;

    // Never outlive the polling deadline, but keep the configured per-request timeout.
    const response = await requestResult(Math.min(config.requestTimeoutMs, Math.max(1, deadline - Date.now())));
    if (response && isTransientHttpStatus(response.status)) {
      const retryAfter = retryAfterMs(response.headers?.['retry-after'], Date.now());
      if (retryAfter !== undefined) {
        retryAfterUntil = Date.now() + retryAfter;
        if (retryAfterUntil > latestStart) {
          // Too late for another check. A short wait is served below, before the usual timeout message.
          if (retryAfter <= POLL_INITIAL_INTERVAL_MS) break;
          console.error(retryAfterGuidance(retryAfterUntil, response.status, serverExpiry));
          process.exit(1);
        }
      }
    } else if (response) {
      if (handleResult(response.status, response.data)) return;
      confirmedPending = isConfirmedPending(response.status, response.data);
      const status = response.data?.status;
      if (mayIndicateApproval(response.data) && observedStatus !== status && observedStatus !== 'completed') {
        observedStatus = status;
        console.error(`\nThe server reported status '${observedStatus}' for this session without credentials the CLI can use. This does not confirm an approval or a merchant payment, but an approval may already exist. Do not create a replacement session automatically.`);
      }
    }
    interval = nextInterval(interval);
  }

  if (!requested) {
    // The saved deadline has passed or is too close for the loop. Check once, without restarting
    // polling, so an already approved payment is not stranded. Only 'processing' is checked again,
    // for a short fixed time. Whether Core still returns credentials after expiry is unverified.
    let recheckUntil: number | undefined;
    for (;;) {
      const response = await requestResult(recheckUntil === undefined
        ? config.requestTimeoutMs : Math.min(config.requestTimeoutMs, Math.max(1, recheckUntil - Date.now())));
      if (response && isTransientHttpStatus(response.status)) {
        const retryAfter = retryAfterMs(response.headers?.['retry-after'], Date.now());
        if (retryAfter !== undefined && retryAfter > POLL_INITIAL_INTERVAL_MS) {
          console.error(retryAfterGuidance(Date.now() + retryAfter, response.status, serverExpiry));
          process.exit(1);
        }
        await waitUntil(Date.now() + (retryAfter ?? 0));
      } else if (response) {
        if (handleResult(response.status, response.data)) return;
        confirmedPending = isConfirmedPending(response.status, response.data);
        if (response.data?.status === 'processing') {
          recheckUntil ??= Date.now() + PROCESSING_RECHECK_MS;
          if (Date.now() + POLL_INITIAL_INTERVAL_MS < recheckUntil) {
            process.stdout.write('.');
            await waitUntil(Date.now() + POLL_INITIAL_INTERVAL_MS);
            continue;
          }
        }
      }
      break;
    }
    if (!confirmedPending) {
      console.error(`\n\n${unconfirmedResultMessage}`);
      process.exit(1);
    }
  }

  // Also outlast a short Retry-After, so that an immediate re-run cannot send a request too early.
  await waitUntil(Math.max(deadline, retryAfterUntil));
  const mayContinue = trackingAvailable && serverExpiry !== undefined && Date.now() < recoveryDeadline;
  if (!mayContinue && (observedStatus !== undefined || !confirmedPending)) {
    console.error(`\n\nSession polling timed out. ${unconfirmedResultMessage}`);
  } else if (serverExpiry !== undefined && Date.now() >= serverExpiry) {
    console.error('\n\nSession expiry has passed. Stop polling. Tell the user and ask before creating a replacement session.');
  } else if (!trackingAvailable || serverExpiry === undefined || Date.now() >= recoveryDeadline) {
    console.error('\n\nSession polling timed out. The polling recovery window has ended; session expiry is unconfirmed. Stop polling, tell the user, and ask before creating a replacement session.');
  } else {
    console.error(`\n\nSession polling timed out. The session may still be payable until ${new Date(serverExpiry).toISOString()}. Re-run \`prava sessions poll --session-id ${opts.sessionId}\` only before that expiry. Do not create another session automatically.`);
  }
  process.exit(1);
}

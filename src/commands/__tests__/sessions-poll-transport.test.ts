import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { generateKeyPair } from '../../crypto/keys';

// Nothing in the CLI is mocked here: the real PravaClient talks to a loopback server and payloads
// go through real AES-256-GCM. Only time is faked, and it pauses while a request is on the wire so
// that slow machines do not skew the measured gaps.

const realSetTimeout = globalThis.setTimeout;
const realDelay = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));
const keys = generateKeyPair();
const SYNTHETIC = { token: '4000SYNTHETIC0001', cryptogram: '987', expiry_month: '12', expiry_year: '2030' };

function encrypt(plaintext: string) {
  const nonce = randomBytes(32);
  const key = createHash('sha256').update(Buffer.from(keys.publicKey, 'base64')).update(nonce).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ephemeral_public_key: nonce.toString('base64'),
    iv: iv.toString('base64'),
    auth_tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

type Handler = (res: ServerResponse) => void;
const send = (status: number, body: unknown, headers: Record<string, string> = {}): Handler => (res) => {
  res.writeHead(status, { connection: 'close', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const session = (status: string, extra: object = {}) => send(200, { session_id: 'ses_test', status, ...extra });
const completed = (credentials: object = SYNTHETIC) =>
  session('completed', { encrypted_payload: encrypt(JSON.stringify(credentials)) });
const hang: Handler = () => {};
const stallBody = (status: number): Handler => (res) => {
  res.writeHead(status);
  res.write('{"session_id":');
};
const dropBody: Handler = (res) => {
  res.writeHead(200, { 'content-length': '500' });
  res.write('{"session_id":');
  setImmediate(() => res.destroy());
};

describe('sessionsPollCommand over real HTTP and decryption', () => {
  let dir: string;
  let server: Server;
  let handlers: Handler[];
  let requestTimes: number[];
  let output: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'prava-session-transport-'));
    seedAgent(keys.privateKey);
    handlers = [];
    requestTimes = [];
    output = [];
    server = createServer((_req, res) => {
      requestTimes.push(Date.now());
      // The last handler repeats, so "forever" scenarios need only one entry.
      const handler = handlers.length > 1 ? handlers.shift()! : handlers[0];
      handler(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('PRAVA_STATE_DIR', dir);
    vi.stubEnv('PRAVA_SERVER_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('PRAVA_TIMEOUT_MS', undefined);
    vi.resetModules(); // config reads the environment at import time
    const capture = (...args: unknown[]) => { output.push(format(...args)); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT_${code}`); }) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function seedAgent(privateKey: unknown, publicKey: unknown = keys.publicKey) {
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      privateKey, publicKey, linkId: 'link', name: 'Test', linked: true, agentId: 'agent_test',
    }));
  }

  /** Runs the command; returns its error message (undefined on success) and faked elapsed ms. */
  async function poll(...sequence: Handler[]) {
    handlers = sequence;
    const { sessionsPollCommand } = await import('../sessions');
    const start = Date.now();
    const fetchSpy = vi.spyOn(globalThis, 'fetch'); // passes through; only counts calls
    let seen = 0;
    let settled = false;
    let error: string | undefined;
    const run = sessionsPollCommand({ sessionId: 'ses_test' })
      .catch((e: Error) => { error = e.message; })
      .finally(() => { settled = true; });
    while (!settled && Date.now() - start < 700_000) {
      await vi.advanceTimersByTimeAsync(250);
      if (fetchSpy.mock.calls.length > seen) {
        seen = fetchSpy.mock.calls.length;
        while (!settled && requestTimes.length < seen) await realDelay(1);
        await realDelay(20); // let the client consume the response
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    expect(settled).toBe(true);
    await run;
    return { error, elapsed: Date.now() - start, at: requestTimes.map((t) => t - start), text: output.join('\n') };
  }

  it('prints credentials decrypted from a real response', async () => {
    const r = await poll(session('pending'), completed());
    expect(r.error).toBeUndefined();
    expect(r.text).toContain('4000SYNTHETIC0001');
    expect(r.text).toContain('12/2030');
  });

  it.each([
    ['the default 30s timeout', undefined, 30_000],
    ['PRAVA_TIMEOUT_MS', '10000', 10_000],
  ])('abandons a hung request after %s and polls again', async (_name, env, timeout) => {
    vi.stubEnv('PRAVA_TIMEOUT_MS', env);
    const r = await poll(hang, completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    const gap = r.at[1] - r.at[0];
    expect(gap).toBeGreaterThanOrEqual(timeout);
    expect(gap).toBeLessThan(timeout + 4_500 + 5_000); // + backoff + pump slack
  });

  it.each(['not-a-number', '0', '-1', 'Infinity', '999999999999999999'])(
    'does not spin when PRAVA_TIMEOUT_MS is %s', async (value) => {
      vi.stubEnv('PRAVA_TIMEOUT_MS', value);
      const r = await poll(send(503, {}), completed());
      expect(r.error).toBeUndefined();
      expect(r.at).toHaveLength(2);
      expect(r.at[1] - r.at[0]).toBeGreaterThanOrEqual(4_500);
      expect(r.text).toContain('4000SYNTHETIC0001');
    },
  );

  it.each([
    ['hung requests', hang],
    ['stalled bodies', stallBody(200)],
  ])('reports a timeout at the 10-minute deadline for endless %s', async (_name, handler) => {
    const r = await poll(handler);
    expect(r.error).toBe('EXIT_1');
    expect(r.text).toMatch(/timed out/i);
    expect(r.at.length).toBeGreaterThan(8);
    expect(r.elapsed).toBeGreaterThanOrEqual(600_000);
    expect(r.elapsed).toBeLessThan(605_000);
  });

  it('cuts off a request that is still hanging at the deadline', async () => {
    // Retry-After places the second request at ~593s, so its 30s timeout would overrun by ~23s.
    const r = await poll(send(429, {}, { 'retry-after': '590' }), hang);
    expect(r.at).toHaveLength(2);
    expect(r.text).toMatch(/timed out/i);
    expect(r.elapsed).toBeLessThan(605_000);
  });

  it.each([
    ['dropped', dropBody],
    ['stalled', stallBody(200)],
  ])('polls again after a %s response body', async (_name, handler) => {
    const r = await poll(handler, completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('Card tokenized');
  });

  it('stops on a 404 even when its body never arrives', async () => {
    const r = await poll(stallBody(404), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.text).toContain('Session not found');
  });

  it('hides crypto errors when the auth tag was tampered with', async () => {
    const payload = { ...encrypt(JSON.stringify(SYNTHETIC)), auth_tag: randomBytes(16).toString('base64') };
    const r = await poll(session('completed', { encrypted_payload: payload }), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.text).toContain('Could not read the payment credentials');
    expect(r.text).not.toMatch(/unsupported state|authenticate data/i);
  });

  it('never exposes decrypted plaintext that is not valid JSON', async () => {
    const r = await poll(session('completed', { encrypted_payload: encrypt('4000SYNTHETIC0001|987|12|2030') }));
    expect(r.error).toBe('EXIT_1'); // an escaping SyntaxError would quote the plaintext
    expect(r.text).toContain('Could not read the payment credentials');
    expect(r.text).not.toContain('4000');
  });

  it('never exposes partially valid credentials', async () => {
    const r = await poll(completed({ token: SYNTHETIC.token, cryptogram: '' }));
    expect(r.error).toBe('EXIT_1');
    expect(r.text).not.toContain('4000');
  });

  it.each([
    ['malformed string', 'SYNTHETIC-BAD-KEY'],
    ['number', 987654321],
    ['object', { leak: 'SYNTHETIC-BAD-KEY' }],
    ['missing', undefined],
    ['empty', ''],
    ['non-Ed25519', generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')],
  ])('refuses to poll with an unusable signing key (%s)', async (_name, key) => {
    seedAgent(key);
    const r = await poll(completed());
    expect(r.error).toBe('EXIT_2');
    expect(r.at).toHaveLength(0);
    expect(r.elapsed).toBeLessThan(3_000); // before the first poll interval
    // The whole output is this fixed line: no key, stack trace or raw exception text.
    expect(r.text).toBe(
      'Invalid local agent configuration: the signing key pair is missing, unusable, or mismatched. No request was sent. Ask the user to contact Prava support; preserve the current agent credentials and any unresolved sessions.',
    );
  });

  it.each([
    ['null', null],
    ['mismatched', generateKeyPair().publicKey],
    ['malformed', 'SYNTHETIC-INVALID-PUBLIC-KEY'],
  ])('refuses to send a request with a %s public key', async (_name, publicKey) => {
    seedAgent(keys.privateKey, publicKey);
    const r = await poll(completed());
    expect(r.error).toBe('EXIT_2');
    expect(r.at).toHaveLength(0);
    expect(r.text).toContain('signing key pair is missing, unusable, or mismatched');
    expect(r.text).not.toContain('SYNTHETIC-INVALID-PUBLIC-KEY');
  });

  it('refuses to send a request when the public key field is absent', async () => {
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      privateKey: keys.privateKey, linkId: 'link', name: 'Test', linked: true, agentId: 'agent_test',
    }));
    const r = await poll(completed());
    expect(r.error).toBe('EXIT_2');
    expect(r.at).toHaveLength(0);
  });

  it.each([
    ['empty body', send(200, '')],
    ['malformed JSON', send(200, '{"session_id":"ses_test","status":"comp')],
    ['null', send(200, 'null')],
    ['array', send(200, [])],
    ['object without a status', send(200, { session_id: 'ses_test' })],
    ['completed without a payload', session('completed')],
    ['completed with a partial payload', session('completed', { encrypted_payload: { iv: 'aXY=' } })],
  ])('keeps polling after an incomplete 200 (%s) until a valid completion', async (_name, incomplete) => {
    const r = await poll(incomplete, completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('stays within the deadline and never reports success if completions stay incomplete', async () => {
    const r = await poll(session('completed'));
    expect(r.error).toBe('EXIT_1');
    expect(r.elapsed).toBeLessThan(605_000);
    expect(r.text).toMatch(/timed out/i);
    expect(r.text).not.toContain('Card tokenized');
  });

  it('stops on a confirmed failed payment without suggesting a re-poll', async () => {
    const r = await poll(session('failed'), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.text).toContain('Tokenization failed.');
    expect(r.text).not.toMatch(/re-run|sessions create/i);
  });

  it.each([
    ['HTML 200', send(200, '<html>SENSITIVE-BODY</html>'), 'timed out'],
    ['JSON 200', send(200, { token: 'SENSITIVE-BODY' }), 'timed out'],
    ['other-session 200', send(200, { session_id: 'ses_other', token: 'SENSITIVE-BODY' }), 'Invalid session result response'],
    ['HTTP 400', send(400, { error: { message: 'SENSITIVE-BODY' } }), 'Session polling failed (HTTP 400)'],
  ])('does not echo an unexpected %s body', async (_name, handler, message) => {
    const r = await poll(handler);
    expect(r.error).toBe('EXIT_1');
    expect(r.text).toContain(message);
    expect(r.text).not.toContain('SENSITIVE-BODY');
  });

  it('accepts a completed response without session_id', async () => {
    const r = await poll(send(200, { status: 'completed', encrypted_payload: encrypt(JSON.stringify(SYNTHETIC)) }));
    expect(r.error).toBeUndefined();
    expect(r.text).toContain('Card tokenized');
  });

  it('rejects credentials belonging to a different session', async () => {
    const r = await poll(send(200, {
      session_id: 'ses_other', status: 'completed', encrypted_payload: encrypt(JSON.stringify(SYNTHETIC)),
    }));
    expect(r.error).toBe('EXIT_1');
    expect(r.text).not.toContain('4000');
  });

  it('keeps polling through an unknown status', async () => {
    const r = await poll(session('authorized'), completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
  });

  it('accepts numeric expiry values', async () => {
    const r = await poll(completed({ ...SYNTHETIC, expiry_month: 12, expiry_year: 2030 }));
    expect(r.error).toBeUndefined();
    expect(r.text).toContain('12/2030');
  });

  it('caps backoff at 20s for 429 without Retry-After', async () => {
    const r = await poll(send(429, {}));
    expect(r.text).toMatch(/timed out/i);
    const gaps = r.at.slice(1).map((t, i) => t - r.at[i]);
    expect(Math.max(...gaps)).toBeLessThan(25_000);
    expect(r.at.length).toBeGreaterThan(20);
  });

  it('honors an HTTP-date Retry-After', async () => {
    const r = await poll(
      (res) => send(429, {}, { 'retry-after': new Date(Date.now() + 60_000).toUTCString() })(res),
      completed(),
    );
    expect(r.error).toBeUndefined();
    const gap = r.at[1] - r.at[0];
    expect(gap).toBeGreaterThanOrEqual(58_000); // HTTP dates have 1s resolution
    expect(gap).toBeLessThan(65_000);
  });

  it('honors Retry-After on a real HTTP 503 response', async () => {
    const r = await poll(send(503, {}, { 'retry-after': '60' }), completed());
    expect(r.error).toBeUndefined();
    expect(r.at[1] - r.at[0]).toBeGreaterThanOrEqual(60_000);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('stops at the deadline when Retry-After is longer', async () => {
    const r = await poll(send(429, {}, { 'retry-after': '3600' }), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.elapsed).toBeLessThan(605_000);
    expect(r.text).toContain('Stop polling');
    expect(r.text).toContain('ask before creating a replacement');
  });
});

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

  async function saveRecord(record: { deadline: string; serverExpiresAt?: string }) {
    const { SessionPollStore } = await import('../../storage/session-poll-store.js');
    new SessionPollStore().createOrLoad('agent_test', 'ses_test', record);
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

  it('exits promptly when a real Retry-After exceeds the polling budget', async () => {
    const r = await poll(send(429, {}, { 'retry-after': '3600' }), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.elapsed).toBeLessThan(10_000);
    expect(r.text).toContain('Do not retry before');
    expect(r.text).toContain('Do not automatically poll again or create a replacement session');
  });

  it.each([
    ['delta-seconds on 429', 429, () => '700', 'Rate limited (HTTP 429'],
    ['an HTTP-date on 503', 503, () => new Date(Date.now() + 700_000).toUTCString(), 'Service temporarily unavailable (HTTP 503'],
  ])('reports the exact wait for %s and defers a later check to the user', async (_name, status, header, reason) => {
    const serverExpiresAt = new Date(Date.now() + 900_000).toISOString();
    await saveRecord({ deadline: serverExpiresAt, serverExpiresAt });
    let sentAt = 0;
    const r = await poll((res) => {
      sentAt = Date.now();
      send(status, {}, { 'retry-after': header() })(res);
    }, completed());
    expect(r.at).toHaveLength(1);
    expect(r.elapsed).toBeLessThan(10_000);
    expect(r.text).toContain(reason);
    const waitUntil = Date.parse(r.text.match(/Do not retry before (\S+)\. /)![1]);
    expect(Math.abs(waitUntil - (sentAt + 700_000))).toBeLessThanOrEqual(1_000); // HTTP dates have 1s resolution
    expect(r.text).toContain(`may still be payable until ${serverExpiresAt}; ask the user`);
  });

  it('does not suggest a later check when Retry-After outlasts the session', async () => {
    const serverExpiresAt = new Date(Date.now() + 300_000).toISOString();
    await saveRecord({ deadline: serverExpiresAt, serverExpiresAt });
    const r = await poll(send(503, {}, { 'retry-after': '700' }));
    expect(r.text).toContain('Do not retry before');
    expect(r.text).not.toContain('may still be payable');
    expect(r.text).toContain('an approved payment may already exist');
  });

  describe.each([['known', true], ['unknown', false]])('with %s server expiry', (_expiry, known) => {
    /** Starts a poll 20s before the deadline: requests go out at about 3s, 7.5s, 14.3s and 16s. */
    async function pollToDeadline(...sequence: Handler[]) {
      const deadline = new Date(Date.now() + 20_000).toISOString();
      await saveRecord({ deadline, ...(known ? { serverExpiresAt: deadline } : {}) });
      const r = await poll(...sequence);
      expect(r.error).toBe('EXIT_1');
      expect(r.elapsed).toBeLessThan(25_000);
      return r;
    }
    const pending = session('pending');
    const late: Handler = (res) => { setTimeout(() => completed()(res), 5_000); };

    it.each<[string, Handler[], string?]>([
      ['completed responses without credentials', [session('completed')]],
      ['repeated HTTP 503 responses', [send(503, {})]],
      ['repeated request timeouts', [hang], '1000'],
      ['a pending response, then a timed-out request', [pending, hang]],
      ['pending responses, then a completed response after the final timeout', [pending, pending, pending, late]],
      ['completed without credentials, then pending', [session('completed'), pending]],
      ['completed with a partial payload, then HTTP 503', [session('completed', { encrypted_payload: { iv: 'x' } }), send(503, {})]],
      ['awaiting_result, then pending', [session('awaiting_result'), pending]],
      ['an unrecognised status', [session('something_new')]],
      ['pending, then processing', [session('pending'), session('processing')]],
      ['HTTP 202 processing', [send(202, { status: 'processing' })]],
      ['a short Retry-After on the final check', [pending, pending, pending, send(429, {}, { 'retry-after': '1' })]],
    ])('does not report expiry or failure after %s', async (_name, handlers, timeout) => {
      vi.stubEnv('PRAVA_TIMEOUT_MS', timeout);
      const r = await pollToDeadline(...handlers);
      expect(r.at.length).toBeGreaterThanOrEqual(2);
      expect(r.text).toContain('an approved payment may already exist');
      expect(r.text.split('The server reported status').length - 1).toBeLessThanOrEqual(1);
      expect(r.text).not.toContain('was approved');
      expect(r.text).not.toMatch(/expiry has passed|session expired|Tokenization failed|Re-run|Card tokenized/);
    });

    it.each([['pending', session('pending')], ['HTTP 202 without a status', send(202, {})]])(
      'keeps the ordinary timeout for a session that stays %s', async (_name, handler) => {
      const r = await pollToDeadline(handler);
      expect(r.text).toContain(known ? 'Session expiry has passed' : 'session expiry is unconfirmed');
      expect(r.text).not.toMatch(/approv/);
    });

    it.each([
      ['completed', 'failed', 'Tokenization failed.'],
      ['completed', 'expired', 'Server confirmed the session expired'],
      ['awaiting_result', 'failed', 'Tokenization failed.'],
      ['awaiting_result', 'expired', 'Server confirmed the session expired'],
    ])('reports both statuses when %s is followed by %s', async (first, second, message) => {
      const r = await pollToDeadline(session(first), session('pending'), session(second));
      expect(r.at).toHaveLength(3);
      expect(r.text).toContain(message);
      const final = r.text.slice(r.text.indexOf(message));
      expect(final).toContain(`earlier reported status '${first}'`);
      expect(final).toContain('outcome is uncertain');
      expect(r.text).not.toContain('was approved');
    });

    it.each([['failed', 'Tokenization failed.'], ['expired', 'Server confirmed the session expired']])(
      'reports %s without an uncertainty note when nothing contradicts it', async (status, message) => {
        const r = await pollToDeadline(session('pending'), session(status));
        expect(r.text).toContain(message);
        expect(r.text).not.toMatch(/uncertain|earlier reported/);
      });
  });

  it.each([['awaiting_result', 'completed'], ['completed', 'awaiting_result']])(
    'keeps the completed status when %s is followed by %s and then failed', async (first, second) => {
      const r = await poll(session(first), session(second), session('failed'));
      expect(r.at).toHaveLength(3);
      expect(r.text).toMatch(/Tokenization failed\..*earlier reported status 'completed'/);
    });

  it('does not treat awaiting_result as approval, even with an encrypted payload', async () => {
    const payload = { encrypted_payload: encrypt(JSON.stringify(SYNTHETIC)) };
    const r = await poll(session('awaiting_result', payload), completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain("reported status 'awaiting_result'");
    expect(r.text).toContain('does not confirm an approval or a merchant payment');
    expect(r.text).not.toMatch(/was approved|not available yet/);
  });

  it.each(['completed', 'awaiting_result', 'pending', 'failed'])(
    'rejects an HTTP 202 %s response for a different session', async (status) => {
      const r = await poll(send(202, { session_id: 'ses_other', status }), completed());
      expect(r.error).toBe('EXIT_1');
      expect(r.at).toHaveLength(1);
      expect(r.text).toContain('Invalid session result response');
      expect(r.text).not.toMatch(/reported status|approval|Card tokenized/);
    });

  it.each([
    ['no session_id', { status: 'pending' }],
    ['a null session_id', { session_id: null, status: 'pending' }],
    ['the matching session_id', { session_id: 'ses_test', status: 'pending' }],
    ['an empty body', ''],
  ])('keeps polling after an HTTP 202 with %s', async (_name, body) => {
    const r = await poll(send(202, body), completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('requires HTTP 200 before accepting completed credentials', async () => {
    const payload = { encrypted_payload: encrypt(JSON.stringify(SYNTHETIC)) };
    const r = await poll(send(202, { session_id: 'ses_test', status: 'completed', ...payload }), session('failed'));
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('Tokenization failed.');
    expect(r.text).not.toMatch(/Card tokenized|4000/);
  });

  it('still prints credentials that arrive after a completed response without them', async () => {
    const r = await poll(session('completed'), completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('keeps an earlier completed status visible when a long Retry-After ends the poll', async () => {
    const r = await poll(session('completed'), send(429, {}, { 'retry-after': '3600' }));
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain("reported status 'completed'");
    expect(r.text).toContain('Do not retry before');
  });

  it('still allows re-polling the same session after a local timeout before server expiry', async () => {
    const serverExpiresAt = new Date(Date.now() + 900_000).toISOString();
    await saveRecord({ deadline: serverExpiresAt, serverExpiresAt });
    const r = await poll(session('completed'), send(503, {}));
    expect(r.text).toContain("reported status 'completed'");
    expect(r.text).toContain('Re-run `prava sessions poll --session-id ses_test` only before that expiry');
  });

  describe('post-deadline lookup', () => {
    const past = async () => {
      const deadline = new Date(Date.now() - 1_000).toISOString();
      await saveRecord({ deadline, serverExpiresAt: deadline });
    };

    it('keeps checking briefly while the result is processing', async () => {
      await past();
      const r = await poll(session('processing'), session('processing'), completed());
      expect(r.error).toBeUndefined();
      expect(r.at).toHaveLength(3);
      expect(r.at[2] - r.at[0]).toBeGreaterThanOrEqual(6_000);
      expect(r.text).toContain('4000SYNTHETIC0001');
    });

    it.each([
      ['answers', session('processing')],
      ['answers slowly', ((res) => { setTimeout(() => session('processing')(res), 8_000); }) as Handler],
    ])('stops after a fixed time when an endless processing result %s', async (_name, handler) => {
      await past();
      const r = await poll(handler);
      expect(r.error).toBe('EXIT_1');
      expect(r.at.length).toBeLessThanOrEqual(11);
      expect(r.elapsed).toBeLessThan(42_000);
      expect(r.text).toContain('an approved payment may already exist');
      expect(r.text).not.toContain('expiry has passed');
    });

    it('bounds a request that hangs while rechecking', async () => {
      await past();
      const r = await poll(session('processing'), hang);
      expect(r.at).toHaveLength(2);
      expect(r.elapsed).toBeLessThan(32_000);
      expect(r.text).toContain('an approved payment may already exist');
    });

    it.each([
      ['a long Retry-After', send(429, {}, { 'retry-after': '20' }), 'Do not retry before'],
      ['failed', session('failed'), 'Tokenization failed.'],
      ['another session', send(200, { session_id: 'ses_other', status: 'processing' }), 'Invalid session result'],
    ])('stops rechecking on %s', async (_name, handler, message) => {
      await past();
      const r = await poll(session('processing'), handler, completed());
      expect(r.error).toBe('EXIT_1');
      expect(r.at).toHaveLength(2);
      expect(r.text).toContain(message);
    });

    it('does not repeat the lookup or exit early for a short Retry-After', async () => {
      await past();
      const r = await poll(send(503, {}, { 'retry-after': '2' }), completed());
      expect(r.at).toHaveLength(1);
      expect(r.elapsed).toBeGreaterThanOrEqual(2_000);
      expect(r.text).toContain('an approved payment may already exist');
      expect(r.text).not.toContain('Do not retry before');
    });
  });

  it.each([
    ['1', undefined, true],
    ['3', '1000', true], // the wait outlasts the 1s final-check window
    ['4', undefined, false],
  ])('handles Retry-After: %s on the final check of a session that can continue', async (header, timeout, recoverable) => {
    vi.stubEnv('PRAVA_TIMEOUT_MS', timeout);
    const serverExpiresAt = new Date(Date.now() + 900_000).toISOString();
    await saveRecord({ deadline: serverExpiresAt, serverExpiresAt });
    // The first response moves the next request to the final check, about 4s (or 1s) before the deadline.
    const final = timeout ? '595' : '592.9';
    let limitedAt = 0;
    const start = Date.now();
    const r = await poll(send(429, {}, { 'retry-after': final }), (res) => {
      limitedAt = Date.now() - start;
      send(429, {}, { 'retry-after': header })(res);
    });
    expect(r.at).toHaveLength(2);
    if (recoverable) {
      expect(r.text).toContain('Re-run `prava sessions poll');
      expect(r.text).not.toContain('Do not retry before');
      expect(r.elapsed).toBeGreaterThanOrEqual(limitedAt + Number(header) * 1_000); // no early re-run
    } else {
      expect(r.text).toContain('Do not retry before');
      expect(r.text).not.toContain('Re-run');
    }
  });

  it('waits up to the configured request timeout for a slow post-deadline result', async () => {
    await saveRecord({ deadline: new Date(Date.now() - 1_000).toISOString() });
    const r = await poll((res) => { setTimeout(() => completed()(res), 10_000); });
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(1);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('never presents an unreadable completed payment as an expired session', async () => {
    const past = new Date(Date.now() - 1_000).toISOString();
    await saveRecord({ deadline: past, serverExpiresAt: past });
    const payload = { ...encrypt(JSON.stringify(SYNTHETIC)), auth_tag: randomBytes(16).toString('base64') };
    const r = await poll(session('completed', { encrypted_payload: payload }), completed());
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.text).toContain('Could not read the payment credentials');
    expect(r.text).not.toMatch(/expiry has passed|4000/);
  });

  it('retrieves credentials over real HTTP when the saved record is corrupt', async () => {
    await saveRecord({ deadline: 'not-a-date' });
    const r = await poll(session('pending'), completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(2);
    expect(r.text).toContain('storage is unavailable or unusable');
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('retrieves synthetic completed credentials in one real request after the saved deadline', async () => {
    await saveRecord({ deadline: new Date(Date.now() - 1_000).toISOString() });
    const r = await poll(completed());
    expect(r.error).toBeUndefined();
    expect(r.at).toHaveLength(1);
    expect(r.elapsed).toBeLessThan(4_000);
    expect(r.text).toContain('4000SYNTHETIC0001');
  });

  it('bounds a hung post-deadline lookup by the configured request timeout', async () => {
    vi.stubEnv('PRAVA_TIMEOUT_MS', '1000');
    await saveRecord({ deadline: new Date(Date.now() - 1_000).toISOString() });
    const r = await poll(hang);
    expect(r.error).toBe('EXIT_1');
    expect(r.at).toHaveLength(1);
    expect(r.elapsed).toBeGreaterThanOrEqual(1_000);
    expect(r.elapsed).toBeLessThan(3_000);
    expect(r.text).toContain('could not be confirmed');
    expect(r.text).toContain('Stop polling');
  });
});

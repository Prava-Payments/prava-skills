import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '../../crypto/keys.js';

const mock = vi.hoisted(() => ({ responses: [] as Array<unknown>, requests: 0, options: [] as Array<{ method?: string; path?: string; timeoutMs?: number }>, decrypts: 0, decryptError: false }));
vi.mock('../../http/client.js', () => ({
  PravaClient: class {
    async request(options: { method?: string; path?: string; timeoutMs?: number }) {
      mock.requests++;
      mock.options.push(options);
      const next = mock.responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }
  },
}));
vi.mock('../../crypto/decrypt.js', () => ({
  decryptTokenPayload: () => {
    mock.decrypts++;
    if (mock.decryptError) throw new Error('decrypt failed');
    return { token: 'synthetic-token', cryptogram: '123', expiry_month: '12', expiry_year: '2030' };
  },
}));

const result = (status: number, data: unknown, headers: Record<string, string> = {}) => ({ status, data, headers });
const completed = result(200, {
  session_id: 'ses_test', status: 'completed',
  encrypted_payload: { ephemeral_public_key: 'nonce', iv: 'iv', auth_tag: 'tag', data: 'ciphertext' },
});

const recordName = (agentId: string, sessionId: string) =>
  `${createHash('sha256').update(agentId).update('\0').update(sessionId).digest('hex')}.json`;

describe('sessionsPollCommand HTTP errors', () => {
  let dir: string;
  let logs: string[];
  let errors: string[];
  let exit: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  let write: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'prava-session-poll-'));
    process.env.PRAVA_STATE_DIR = dir;
    const keys = generateKeyPair();
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      privateKey: keys.privateKey, publicKey: keys.publicKey, linkId: 'link', name: 'Test',
      linked: true, agentId: 'agent_test',
    }));
    vi.useFakeTimers();
    mock.responses = [];
    mock.requests = 0;
    mock.options = [];
    mock.decrypts = 0;
    mock.decryptError = false;
    logs = [];
    errors = [];
    log = vi.spyOn(console, 'log').mockImplementation((message) => { logs.push(String(message)); });
    error = vi.spyOn(console, 'error').mockImplementation((message) => { errors.push(String(message)); });
    write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT_${code}`); }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    log.mockRestore();
    error.mockRestore();
    write.mockRestore();
    vi.useRealTimers();
    delete process.env.PRAVA_STATE_DIR;
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  function recordPath(sessionId = 'ses_test', agentId = 'agent_test') {
    return join(dir, 'session-polls', recordName(agentId, sessionId));
  }

  function seedRecord(record: { deadline: string; serverExpiresAt?: string }) {
    mkdirSync(join(dir, 'session-polls'), { mode: 0o700 });
    writeFileSync(recordPath(), JSON.stringify(record), { mode: 0o600 });
  }

  async function run(ticks: number) {
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    const outcome = expect(poll).rejects.toThrow('EXIT_1');
    await vi.advanceTimersByTimeAsync(ticks);
    await outcome;
  }

  it('stops on HTTP 404 without another request', async () => {
    mock.responses = [result(404, { error: { code: 'NOT_FOUND', message: 'Session not found' } }), completed];
    await run(3_000);
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toContain('Session not found');
  });

  it('prints the server expiry on create and records it without changing existing output', async () => {
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    mock.responses = [result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay', expires_at: expiresAt })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    await sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] });
    expect(logs.join(' ')).toContain(`Expires at: ${expiresAt}`);
    expect(logs.join(' ')).toContain('Session ID: ses_test');
    expect(logs.join(' ')).toContain('Payment URL: https://example.test/pay');
    const record = JSON.parse(readFileSync(recordPath(), 'utf8'));
    expect(record).toEqual({ deadline: expiresAt, serverExpiresAt: expiresAt });
    expect(JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')).sessionPolls).toBeUndefined();
    expect(statSync(join(dir, 'session-polls')).mode & 0o777).toBe(0o700);
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(recordPath(), 'utf8')).not.toContain(JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')).privateKey);
  });

  it('uses a finite creation-time recovery window for a malformed server expiry', async () => {
    mock.responses = [result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay', expires_at: '2026-02-30T12:00:00Z' })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    await sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] });
    const record = JSON.parse(readFileSync(recordPath(), 'utf8'));
    expect(record.serverExpiresAt).toBeUndefined();
    expect(record.deadline).toBe(new Date(Date.now() + 600_000).toISOString());
    expect(logs.join(' ')).toContain('Expires at: unavailable');
  });

  it('shows a created session even when local metadata storage is read-only', async () => {
    chmodSync(dir, 0o500);
    mock.responses = [result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay',
      expires_at: new Date(Date.now() + 900_000).toISOString() })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    await sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] });
    expect(logs.join(' ')).toContain('Session ID: ses_test');
    expect(logs.join(' ')).toContain('Payment URL: https://example.test/pay');
    expect(errors.join(' ')).toContain('could not save the polling deadline');
    expect(errors.join(' ')).toContain('do not automatically poll again or create a replacement');
  });

  it('shows a created session when agent.json itself is read-only', async () => {
    chmodSync(join(dir, 'agent.json'), 0o400);
    mock.responses = [result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay',
      expires_at: new Date(Date.now() + 900_000).toISOString() })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    await sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] });
    expect(logs.join(' ')).toContain('Session ID: ses_test');
    expect(logs.join(' ')).toContain('Payment URL: https://example.test/pay');
  });

  it('retains five independently created session records without rewriting agent credentials', async () => {
    const original = readFileSync(join(dir, 'agent.json'), 'utf8');
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    mock.responses = Array.from({ length: 5 }, (_, i) => result(201, {
      session_id: `ses_${i}`, payment_url: `https://example.test/${i}`, expires_at: expiresAt,
    }));
    const { sessionsCreateCommand } = await import('../sessions.js');
    const opts = { totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] };
    await Promise.all(Array.from({ length: 5 }, () => sessionsCreateCommand(opts)));
    expect(readdirSync(join(dir, 'session-polls'))).toHaveLength(5);
    expect(readFileSync(join(dir, 'agent.json'), 'utf8')).toBe(original);
  });

  it('never restores stale credentials after agent.json is replaced during creation', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => { finish = resolve; });
    mock.responses = [pending];
    const { sessionsCreateCommand } = await import('../sessions.js');
    const create = sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] });
    const replacementKeys = generateKeyPair();
    const replacement = { ...replacementKeys, linkId: 'new-link', name: 'Replacement', linked: true, agentId: 'new-agent' };
    writeFileSync(join(dir, 'agent.json'), JSON.stringify(replacement));
    finish(result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay',
      expires_at: new Date(Date.now() + 900_000).toISOString() }));
    await create;
    expect(JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8'))).toEqual(replacement);
    expect(JSON.parse(readFileSync(recordPath(), 'utf8')).serverExpiresAt).toBeDefined();
  });

  it('does not extend the first deadline when the same session is created twice', async () => {
    const firstExpiry = new Date(Date.now() + 300_000).toISOString();
    const laterExpiry = new Date(Date.now() + 900_000).toISOString();
    mock.responses = [result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay', expires_at: firstExpiry }),
      result(201, { session_id: 'ses_test', payment_url: 'https://example.test/pay', expires_at: laterExpiry })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    const opts = { totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] };
    await Promise.all([sessionsCreateCommand(opts), sessionsCreateCommand(opts)]);
    expect(JSON.parse(readFileSync(recordPath(), 'utf8')).deadline).toBe(firstExpiry);
  });

  it('scopes records by agent and hashes session IDs before using them as filenames', async () => {
    const unusualId = '../ses_test/../../outside';
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    mock.responses = [result(201, { session_id: unusualId, payment_url: 'https://example.test/pay', expires_at: expiresAt })];
    const { sessionsCreateCommand } = await import('../sessions.js');
    const opts = { totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] };
    await sessionsCreateCommand(opts);
    expect(readdirSync(join(dir, 'session-polls'))).toEqual([recordName('agent_test', unusualId)]);
    const agentPath = join(dir, 'agent.json');
    const agent = JSON.parse(readFileSync(agentPath, 'utf8'));
    agent.agentId = 'other-agent';
    writeFileSync(agentPath, JSON.stringify(agent));
    mock.responses = [result(201, { session_id: unusualId, payment_url: 'https://example.test/pay', expires_at: expiresAt })];
    await sessionsCreateCommand(opts);
    expect(readdirSync(join(dir, 'session-polls')).sort()).toEqual(
      [recordName('agent_test', unusualId), recordName('other-agent', unusualId)].sort(),
    );
  });

  it('rejects a mismatched key pair before creating a session', async () => {
    const statePath = join(dir, 'agent.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.publicKey = generateKeyPair().publicKey;
    writeFileSync(statePath, JSON.stringify(state));
    const { sessionsCreateCommand } = await import('../sessions.js');
    await expect(sessionsCreateCommand({ totalAmount: '1.00', currency: 'USD', merchantName: 'Test',
      merchantUrl: 'https://example.test', merchantCountry: 'US', product: ['{"description":"Test","unit_price":"1.00"}'] })).rejects.toThrow('EXIT_2');
    expect(mock.requests).toBe(0);
    expect(errors.join(' ')).toContain('signing key pair');
  });

  it('makes only one bounded lookup after recorded expiry, then stops on pending', async () => {
    const expiresAt = new Date(Date.now() + 5_000).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    mock.responses = [result(200, { status: 'pending' })];
    await run(5_000);
    const count = mock.requests;
    expect(errors.join(' ')).toContain('Session expiry has passed');
    mock.responses = [result(200, { status: 'pending' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    await expect(sessionsPollCommand({ sessionId: 'ses_test' })).rejects.toThrow('EXIT_1');
    expect(mock.requests).toBe(count + 1);
    expect(mock.options.at(-1)?.timeoutMs).toBe(30_000);
    expect(errors.join(' ')).toContain('Stop polling');
  });

  it('recovers an already completed result with one request after the saved deadline', async () => {
    const expiresAt = new Date(Date.now() - 1_000).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    mock.responses = [completed, result(200, { status: 'pending' })];
    const { sessionsPollCommand } = await import('../sessions.js');
    await sessionsPollCommand({ sessionId: 'ses_test' });
    expect(mock.requests).toBe(1);
    expect(mock.options[0].timeoutMs).toBe(30_000);
    expect(mock.options[0]).toMatchObject({ method: 'GET', path: '/v1/sessions/agent/ses_test/payment-result' });
    expect(logs.join(' ')).toContain('synthetic-token');
  });

  it('does not retry after a past-deadline lookup receives Retry-After', async () => {
    seedRecord({ deadline: new Date(Date.now() - 1_000).toISOString() });
    mock.responses = [result(429, {}, { 'retry-after': '60' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    await expect(sessionsPollCommand({ sessionId: 'ses_test' })).rejects.toThrow('EXIT_1');
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toContain('Do not retry before');
    expect(logs.join(' ')).not.toContain('Card tokenized');
  });

  it.each([
    ['failed', result(200, { status: 'failed' }), 'Tokenization failed'],
    ['expired', result(200, { status: 'expired' }), 'Server confirmed the session expired'],
    ['HTTP 401', result(401, {}), 'Not authorized'],
    ['HTTP 404', result(404, {}), 'Session not found'],
    ['HTTP 410', result(410, {}), 'HTTP 410'],
    ['another session', result(200, { ...(completed.data as object), session_id: 'other' }), 'Invalid session result'],
    ['HTTP 503', result(503, {}), 'could not be confirmed'],
    ['empty body', result(200, {}), 'could not be confirmed'],
    ['completed without a payload', result(200, { status: 'completed' }), 'could not be confirmed'],
    ['HTTP 202', result(202, {}), 'Session expiry has passed'],
  ])('reports the real outcome of a past-deadline lookup (%s) after one request', async (_name, response, message) => {
    const expiresAt = new Date(Date.now() - 1_000).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    mock.responses = [response, completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    await expect(sessionsPollCommand({ sessionId: 'ses_test' })).rejects.toThrow('EXIT_1');
    expect(mock.requests).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(message);
    expect(logs.join(' ')).not.toContain('Card tokenized');
  });

  it.each([1, 3_999, 4_000])('still checks once when only %i ms remain before the deadline', async (remaining) => {
    const expiresAt = new Date(Date.now() + remaining).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    mock.responses = [completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    await sessionsPollCommand({ sessionId: 'ses_test' });
    expect(mock.requests).toBe(1);
    expect(logs.join(' ')).toContain('synthetic-token');
  });

  it('permits recovery after the local timeout only before the server expiry', async () => {
    const expiresAt = new Date(Date.now() + 660_000).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    mock.responses = Array.from({ length: 100 }, () => result(200, { status: 'pending' }));
    await run(600_000);
    expect(errors.join(' ')).toContain('Re-run `prava sessions poll');
    mock.responses = [completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await poll;
    expect(logs.join(' ')).toContain('Card tokenized');
  });

  it('ends unknown-expiry recovery after one bounded lookup on a later invocation', async () => {
    mock.responses = Array.from({ length: 100 }, () => result(200, { status: 'pending' }));
    await run(600_000);
    const count = mock.requests;
    expect(errors.join(' ')).toContain('expiry is unconfirmed');
    mock.responses = [result(200, { status: 'pending' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    await expect(sessionsPollCommand({ sessionId: 'ses_test' })).rejects.toThrow('EXIT_1');
    expect(mock.requests).toBe(count + 1);
  });

  it('sanitizes failed metadata writes during polling and stops recovery guidance', async () => {
    writeFileSync(join(dir, 'session-polls'), 'blocks metadata directory');
    mock.responses = Array.from({ length: 100 }, () => result(200, { status: 'pending' }));
    await run(600_000);
    expect(errors.join(' ')).toContain('polling deadline storage is unavailable');
    expect(errors.join(' ')).toContain('Stop polling');
    expect(errors.join(' ')).not.toMatch(/EEXIST|stack|blocks metadata directory|Re-run/);
  });

  it('does not write agent.json or expose failed credential-file writes during polling', async () => {
    const { AgentStore } = await import('../../storage/agent-store.js');
    const save = vi.spyOn(AgentStore.prototype, 'save').mockImplementation(() => {
      throw new Error('SYNTHETIC-FILESYSTEM-SECRET');
    });
    try {
      mock.responses = [completed];
      const { sessionsPollCommand } = await import('../sessions.js');
      const poll = sessionsPollCommand({ sessionId: 'ses_test' });
      await vi.advanceTimersByTimeAsync(3_000);
      await poll;
      expect(logs.join(' ')).toContain('Card tokenized');
      expect(errors.join(' ')).not.toContain('SYNTHETIC-FILESYSTEM-SECRET');
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it('does not abandon Retry-After when a timer wakes 1ms early', async () => {
    const originalTimer = globalThis.setTimeout;
    let timers = 0;
    const early = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback, delay, ...args) =>
      originalTimer(callback, Math.max(0, Number(delay) - (++timers === 2 ? 1 : 0)), ...args)) as typeof setTimeout);
    try {
      mock.responses = [result(503, {}, { 'retry-after': '8' }), completed];
      const { sessionsPollCommand } = await import('../sessions.js');
      let settled = false;
      const poll = sessionsPollCommand({ sessionId: 'ses_test' }).then(
        () => { settled = true; }, () => { settled = true; },
      );
      await vi.advanceTimersByTimeAsync(10_999);
      expect(mock.requests).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const settledAtRetry = settled;
      if (!settled) await vi.advanceTimersByTimeAsync(600_000);
      await poll;
      expect(settledAtRetry).toBe(true);
      expect(mock.requests).toBe(2);
    } finally {
      early.mockRestore();
    }
  });

  it('waits through an early wake on the final deadline wait', async () => {
    const expiresAt = new Date(Date.now() + 5_000).toISOString();
    seedRecord({ deadline: expiresAt, serverExpiresAt: expiresAt });
    const originalTimer = globalThis.setTimeout;
    let timers = 0;
    const early = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback, delay, ...args) =>
      originalTimer(callback, Math.max(0, Number(delay) - (++timers === 2 ? 1 : 0)), ...args)) as typeof setTimeout);
    try {
      mock.responses = [result(200, { status: 'pending' })];
      const { sessionsPollCommand } = await import('../sessions.js');
      let settled = false;
      const poll = sessionsPollCommand({ sessionId: 'ses_test' }).catch((error: Error) => {
        settled = true;
        expect(error.message).toBe('EXIT_1');
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await poll;
      expect(settled).toBe(true);
      expect(errors.join(' ')).toContain('Session expiry has passed');
    } finally {
      early.mockRestore();
    }
  });

  it.each([
    ['both dates', 'not-a-date', 'also-bad'],
    ['only the deadline', 'not-a-date', '2020-01-01T00:00:00Z'],
    ['only the server expiry', '2020-01-01T00:00:00Z', 'also-bad'],
  ])('uses finite fallback polling when %s are malformed', async (_name, deadline, serverExpiresAt) => {
    seedRecord({ deadline, serverExpiresAt });
    mock.responses = [completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await poll;
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toContain('storage is unavailable or unusable');
    expect(logs.join(' ')).toContain('synthetic-token');
  });

  it('uses finite fallback polling for corrupt JSON or an unreadable metadata file', async () => {
    seedRecord({ deadline: new Date(Date.now() + 900_000).toISOString() });
    writeFileSync(recordPath(), '{corrupt');
    mock.responses = [completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const first = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await first;
    expect(errors.join(' ')).toContain('storage is unavailable or unusable');

    chmodSync(recordPath(), 0o000);
    mock.responses = [completed];
    const second = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await second;
    chmodSync(recordPath(), 0o777);
    mock.responses = [completed];
    const third = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await third;
    expect(mock.requests).toBe(3);
  });

  it('does not extend fallback recovery from malformed metadata', async () => {
    seedRecord({ deadline: 'not-a-date', serverExpiresAt: 'also-bad' });
    mock.responses = Array.from({ length: 100 }, () => result(200, { status: 'pending' }));
    await run(600_000);
    expect(errors.join(' ')).toContain('Stop polling');
    expect(errors.join(' ')).not.toContain('Re-run');
  });

  it('stops immediately on a server expired status', async () => {
    mock.responses = [result(200, { status: 'expired' }), completed];
    await run(3_000);
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toContain('Server confirmed the session expired');
  });

  it.each([400, 410, 422])('does not recommend re-polling permanent HTTP %i', async (status) => {
    mock.responses = [result(status, { error: { message: 'SECRET' } })];
    await run(3_000);
    expect(errors.join(' ')).toContain('Stop polling');
    expect(errors.join(' ')).not.toMatch(/Re-run|SECRET/);
  });

  it('does not recommend re-polling a mismatched ID or decryption failure', async () => {
    mock.responses = [result(200, { session_id: 'other', status: 'pending' })];
    await run(3_000);
    expect(errors.join(' ')).toContain('Stop polling');
    mock.responses = [completed];
    mock.decryptError = true;
    await run(3_000);
    expect(errors.join(' ')).not.toContain('Re-run');
  });

  it.each([429, 503])('honors Retry-After on HTTP %i without growing later backoff', async (status) => {
    mock.responses = [result(status, {}, { 'retry-after': '60' }), result(503, {}), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(62_999);
    expect(mock.requests).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.requests).toBe(2);
    await vi.advanceTimersByTimeAsync(6_750);
    await poll;
    expect(mock.requests).toBe(3);
  });

  it('treats HTTP 202 as pending without reading credentials', async () => {
    mock.responses = [result(202, { status: 'completed', encrypted_payload: completed.data.encrypted_payload }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(7_500);
    await poll;
    expect(mock.decrypts).toBe(1);
  });

  it('makes a bounded final check inside the deadline when no Retry-After blocks it', async () => {
    mock.responses = [result(429, {}, { 'retry-after': '590' }), result(200, { status: 'pending' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(596_000);
    await poll;
    expect(mock.requests).toBe(3);
    expect(logs.join(' ')).toContain('Card tokenized');
  });

  it.each([401, 403])('stops on HTTP %i authorization failure', async (status) => {
    mock.responses = [result(status, { error: { message: 'Unauthorized' } }), completed];
    await run(3_000);
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toMatch(/authoriz/i);
  });

  it.each([408, 503])('recovers from a transient HTTP %i', async (status) => {
    mock.responses = [result(status, { error: { message: 'Unavailable' } }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(7_500);
    await poll;
    expect(mock.requests).toBe(2);
    expect(logs.join(' ')).toContain('synthetic-token');
  });

  it('recovers from a network failure', async () => {
    mock.responses = [new TypeError('fetch failed'), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(7_500);
    await poll;
    expect(mock.requests).toBe(2);
    expect(logs.join(' ')).toContain('synthetic-token');
  });

  it('honors a bounded Retry-After delay on HTTP 429', async () => {
    mock.responses = [result(429, {}, { 'retry-after': '8' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(10_999);
    expect(mock.requests).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await poll;
    expect(mock.requests).toBe(2);
  });

  it('exits promptly when Retry-After exceeds the remaining budget', async () => {
    mock.responses = [result(429, {}, { 'retry-after': '3600' }), completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    let settled = false;
    const outcome = expect(sessionsPollCommand({ sessionId: 'ses_test' })).rejects.toThrow('EXIT_1')
      .then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    const settledAtFirstResponse = settled;
    if (!settled) await vi.advanceTimersByTimeAsync(600_000);
    await outcome;
    expect(settledAtFirstResponse).toBe(true);
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toContain('Retry-After');
    expect(errors.join(' ')).toContain('Do not retry before');
    expect(errors.join(' ')).not.toContain('Re-run');
  });

  it('reports a local polling deadline without claiming confirmed expiry', async () => {
    mock.responses = Array.from({ length: 100 }, () => result(200, { session_id: 'ses_test', status: 'pending' }));
    await run(600_000);
    expect(errors.join(' ')).toMatch(/timed out/i);
    expect(errors.join(' ')).not.toMatch(/session expired/i);
  });

  it('ignores a completed status in an HTTP error body', async () => {
    mock.responses = [result(404, { status: 'completed', encrypted_payload: completed.data.encrypted_payload })];
    await run(3_000);
    expect(mock.decrypts).toBe(0);
    expect(logs.join(' ')).not.toContain('Card tokenized');
  });

  it('never treats an incomplete completed response as success', async () => {
    mock.responses = Array.from({ length: 100 }, () => result(200, { session_id: 'ses_test', status: 'completed' }));
    await run(600_000);
    expect(mock.decrypts).toBe(0);
    expect(logs.join(' ')).not.toContain('Card tokenized');
    expect(errors.join(' ')).toMatch(/timed out/i);
  });

  it.each([null, undefined, {}, 'completed', { session_id: 'ses_test', status: 'completed', encrypted_payload: null }])(
    'recovers when an incomplete result (%j) is followed by a valid completion',
    async (incomplete) => {
      mock.responses = [result(200, incomplete), completed];
      const { sessionsPollCommand } = await import('../sessions.js');
      const poll = sessionsPollCommand({ sessionId: 'ses_test' });
      await vi.advanceTimersByTimeAsync(7_500);
      await poll;
      expect(mock.requests).toBe(2);
      expect(logs.join(' ')).toContain('synthetic-token');
    },
  );

  it('preserves completed output and terminal failure behavior', async () => {
    mock.responses = [completed];
    const { sessionsPollCommand } = await import('../sessions.js');
    const poll = sessionsPollCommand({ sessionId: 'ses_test' });
    await vi.advanceTimersByTimeAsync(3_000);
    await poll;
    expect(logs.join(' ')).toContain('Card tokenized');
    expect(logs.join(' ')).toContain('synthetic-token');

    mock.responses = [result(200, { session_id: 'ses_test', status: 'failed', error: { code: 'CARD_DECLINED' } })];
    await run(3_000);
    expect(errors.join(' ')).toContain('Tokenization failed');
  });

  it('does not interpret undocumented error codes on a failed session', async () => {
    mock.responses = [result(200, { session_id: 'ses_test', status: 'failed', error: { code: 'SESSION_EXPIRED' } })];
    await run(3_000);
    expect(errors.join(' ')).toContain('Tokenization failed');
    expect(errors.join(' ')).not.toMatch(/session expired/i);
  });

  it('stops on decryption errors and request-side terminal exceptions', async () => {
    mock.responses = [completed];
    mock.decryptError = true;
    const { sessionsPollCommand } = await import('../sessions.js');
    const decryptPoll = sessionsPollCommand({ sessionId: 'ses_test' });
    const decryptOutcome = expect(decryptPoll).rejects.toThrow('EXIT_1');
    await vi.advanceTimersByTimeAsync(3_000);
    await decryptOutcome;
    expect(logs.join(' ')).not.toContain('Card tokenized');
    expect(errors.join(' ')).not.toContain('decrypt failed');

    mock.responses = [new Error('EXIT_1'), completed];
    const terminalPoll = sessionsPollCommand({ sessionId: 'ses_test' });
    const terminalOutcome = expect(terminalPoll).rejects.toThrow('EXIT_1');
    await vi.advanceTimersByTimeAsync(3_000);
    await terminalOutcome;
    expect(mock.requests).toBe(2);
  });
});

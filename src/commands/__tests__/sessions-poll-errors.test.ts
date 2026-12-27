import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '../../crypto/keys.js';

const mock = vi.hoisted(() => ({ responses: [] as Array<unknown>, requests: 0, decrypts: 0, decryptError: false }));
vi.mock('../../http/client.js', () => ({
  PravaClient: class {
    async request() {
      mock.requests++;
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
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      privateKey: generateKeyPair().privateKey, publicKey: 'public', linkId: 'link', name: 'Test',
      linked: true, agentId: 'agent_test',
    }));
    vi.useFakeTimers();
    mock.responses = [];
    mock.requests = 0;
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
    rmSync(dir, { recursive: true, force: true });
  });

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

  it('does not extend the deadline for a long Retry-After', async () => {
    mock.responses = [result(429, {}, { 'retry-after': '3600' }), completed];
    await run(600_000);
    expect(mock.requests).toBe(1);
    expect(errors.join(' ')).toMatch(/timed out/i);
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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mock = vi.hoisted(() => ({ responses: [] as Array<unknown>, calls: 0 }));
vi.mock('../../http/client.js', () => ({
  PravaClient: class {
    async request() {
      const next = mock.responses[Math.min(mock.calls, mock.responses.length - 1)];
      mock.calls += 1;
      if (next instanceof Error) throw next;
      return next;
    }
  },
}));

import { sessionsPollCommand } from '../sessions';

function seedAgent(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({
    privateKey: 'priv', publicKey: 'pub', linkId: 'lk_1', name: 'Test', linked: true, agentId: 'aa_1',
  }), { mode: 0o600 });
}

describe('sessionsPollCommand', () => {
  let dir: string;
  let errs: string[];
  let origErr: typeof console.error;
  let origLog: typeof console.log;
  let origWrite: typeof process.stdout.write;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  async function run(): Promise<unknown> {
    const done = sessionsPollCommand({ sessionId: 'ses_test' }).catch((e: unknown) => e);
    for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(20_000);
    return done;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'prava-sessions-'));
    process.env.PRAVA_STATE_DIR = dir;
    seedAgent(dir);
    errs = [];
    origErr = console.error;
    origLog = console.log;
    origWrite = process.stdout.write;
    console.error = (m?: unknown) => { if (m !== undefined) errs.push(String(m)); };
    console.log = () => {};
    process.stdout.write = (() => true) as typeof process.stdout.write;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
      throw new Error(`EXIT_${c}`);
    }) as never);
    mock.responses = [];
    mock.calls = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    console.error = origErr;
    console.log = origLog;
    process.stdout.write = origWrite;
    exitSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PRAVA_STATE_DIR;
  });

  it('stops on the first 404 with "Session not found"', async () => {
    mock.responses = [{ status: 404, data: { error: { code: 'NOT_FOUND', message: 'Session not found' } } }];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(errs.join('\n')).toContain('Session not found: ses_test');
    expect(mock.calls).toBe(1);
  });

  it('stops on a 401 and prints the server code and message', async () => {
    mock.responses = [{ status: 401, data: { error: { code: 'AUTH_1001', message: 'Invalid signature' } } }];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(errs.join('\n')).toContain('Could not poll session ses_test: AUTH_1001: Invalid signature');
    expect(mock.calls).toBe(1);
  });

  it('prints the refusal reason after "Tokenization failed."', async () => {
    mock.responses = [{
      status: 200,
      data: {
        session_id: 'ses_test',
        status: 'failed',
        error: { code: 'BIN_COUNTRY_NOT_ALLOWED', message: 'Cards issued in this country are not supported' },
      },
    }];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(errs).toContain('\n\nTokenization failed.');
    expect(errs).toContain('Reason: BIN_COUNTRY_NOT_ALLOWED: Cards issued in this country are not supported');
  });

  it('prints only "Tokenization failed." when the server gives no reason', async () => {
    mock.responses = [{ status: 200, data: { session_id: 'ses_test', status: 'failed' } }];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(errs).toEqual(['\n\nTokenization failed.']);
  });

  it('keeps polling through a 5xx, a 429 and a network error', async () => {
    mock.responses = [
      { status: 503, data: {} },
      { status: 429, data: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } } },
      new Error('fetch failed'),
      { status: 200, data: { session_id: 'ses_test', status: 'pending' } },
      { status: 200, data: { session_id: 'ses_test', status: 'failed' } },
    ];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(mock.calls).toBe(5);
    expect(errs).toEqual(['\n\nTokenization failed.']);
  });

  it('stops with a clear message when the credentials cannot be decrypted', async () => {
    mock.responses = [{
      status: 200,
      data: {
        session_id: 'ses_test',
        status: 'completed',
        encrypted_payload: { ephemeral_public_key: 'x', iv: 'x', ciphertext: 'x', tag: 'x' },
      },
    }];
    const result = await run();
    expect((result as Error).message).toBe('EXIT_1');
    expect(errs.join('\n')).toContain('Could not read the payment credentials for session ses_test.');
  });
});

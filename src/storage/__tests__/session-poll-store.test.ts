import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../agent-store.js';
import { SessionPollStore } from '../session-poll-store.js';

const moduleUrl = pathToFileURL(join(process.cwd(), 'src/storage/session-poll-store.ts')).href;
const workerCode = `
  import { SessionPollStore } from ${JSON.stringify(moduleUrl)};
  const result = new SessionPollStore().createOrLoad('synthetic-agent', process.argv[1], {
    deadline: process.argv[2],
  });
  process.stdout.write(JSON.stringify(result));
`;

describe('SessionPollStore across processes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prava-session-records-'));
  const previousDir = process.env.PRAVA_STATE_DIR;
  process.env.PRAVA_STATE_DIR = dir;

  afterEach(() => {
    if (previousDir === undefined) delete process.env.PRAVA_STATE_DIR;
    else process.env.PRAVA_STATE_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function worker(sessionId: string, deadline: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', workerCode, sessionId, deadline], {
        cwd: process.cwd(), env: { ...process.env, PRAVA_STATE_DIR: dir },
      });
      let output = '';
      let error = '';
      child.stdout.setEncoding('utf8').on('data', (part: string) => { output += part; });
      child.stderr.setEncoding('utf8').on('data', (part: string) => { error += part; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(`worker exit ${code}: ${error}`)));
    });
  }

  it('retains independent records and never extends a stored deadline', async () => {
    const firstDeadline = '2030-01-01T00:00:00.000Z';
    const laterDeadline = '2031-01-01T00:00:00.000Z';
    const store = new SessionPollStore();
    expect(store.createOrLoad('synthetic-agent', 'same-session', { deadline: firstDeadline })).toEqual({
      kind: 'found', record: { deadline: firstDeadline },
    });
    const results = await Promise.all([
      ...Array.from({ length: 5 }, (_, index) => worker(`different-${index}`, laterDeadline)),
      ...Array.from({ length: 5 }, () => worker('same-session', laterDeadline)),
    ]);
    expect(results).toHaveLength(10);
    expect(results.every((result) => (result as { kind: string }).kind === 'found')).toBe(true);
    expect(store.load('synthetic-agent', 'same-session')).toEqual({ kind: 'found', record: { deadline: firstDeadline } });
    expect(readdirSync(join(dir, 'session-polls'))).toHaveLength(6);
  }, 15_000);
});

describe('SessionPollStore permission checks', () => {
  const realPlatform = process.platform;
  const record = { deadline: '2030-01-01T00:00:00.000Z' };
  let dir: string;
  let store: SessionPollStore;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'prava-session-modes-'));
    store = new SessionPollStore(new AgentStore(dir));
    store.createOrLoad('synthetic-agent', 'session', record);
    file = join(dir, 'session-polls', readdirSync(join(dir, 'session-polls'))[0]);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
    rmSync(dir, { recursive: true, force: true });
  });

  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });

  // Windows reports 0666 (0444 when read-only) for every file, whatever mode it was created with.
  it.each([0o666, 0o444])('accepts a valid record reported as mode %o on Windows', (mode) => {
    chmodSync(file, mode);
    expect(statSync(file).mode & 0o777).toBe(mode);
    setPlatform('win32');
    expect(store.load('synthetic-agent', 'session')).toEqual({ kind: 'found', record });
    expect(store.createOrLoad('synthetic-agent', 'session', { deadline: '2031-01-01T00:00:00.000Z' }))
      .toEqual({ kind: 'found', record });
  });

  it('still rejects corrupt content on Windows', () => {
    writeFileSync(file, '{"deadline":');
    chmodSync(file, 0o666);
    setPlatform('win32');
    expect(store.load('synthetic-agent', 'session')).toEqual({ kind: 'corrupt' });
  });

  it.each(['linux', 'darwin'])('still rejects group- or world-accessible records on %s', (platform) => {
    setPlatform(platform);
    for (const mode of [0o666, 0o644, 0o640, 0o604, 0o620]) {
      chmodSync(file, mode);
      expect(store.load('synthetic-agent', 'session')).toEqual({ kind: 'corrupt' });
    }
    chmodSync(file, 0o600);
    expect(store.load('synthetic-agent', 'session')).toEqual({ kind: 'found', record });
  });
});

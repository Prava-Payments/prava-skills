/** Atomic, independent polling deadlines. No agent keys or payment data are stored here. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentStore } from './agent-store.js';

export interface SessionPollRecord {
  deadline: string;
  serverExpiresAt?: string;
}

export type SessionPollLookup =
  | { kind: 'found'; record: SessionPollRecord }
  | { kind: 'missing' | 'corrupt' | 'unavailable' };

export class SessionPollStore {
  private readonly dir: string;

  constructor(agentStore = new AgentStore()) {
    this.dir = join(dirname(agentStore.getPath()), 'session-polls');
  }

  private path(agentId: string, sessionId: string): string {
    const name = createHash('sha256').update(agentId).update('\0').update(sessionId).digest('hex');
    return join(this.dir, `${name}.json`);
  }

  load(agentId: string, sessionId: string): SessionPollLookup {
    let fd: number | undefined;
    try {
      fd = openSync(this.path(agentId, sessionId), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      // Windows has no Unix permission bits: Node always reports 0666 or 0444 there.
      if (!stat.isFile() || stat.size > 1024 ||
          (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) return { kind: 'corrupt' };
      const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'corrupt' };
      const record = parsed as Record<string, unknown>;
      if (typeof record.deadline !== 'string' ||
          (record.serverExpiresAt !== undefined && typeof record.serverExpiresAt !== 'string')) {
        return { kind: 'corrupt' };
      }
      return { kind: 'found', record: record as unknown as SessionPollRecord };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      if (error instanceof SyntaxError) return { kind: 'corrupt' };
      return { kind: 'unavailable' };
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* Keep storage errors sanitized. */ }
      }
    }
  }

  /** The first writer wins, including when separate processes race on the same session. */
  createOrLoad(agentId: string, sessionId: string, record: SessionPollRecord): SessionPollLookup {
    const existing = this.load(agentId, sessionId);
    if (existing.kind !== 'missing') return existing;
    let temp: string | undefined;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      temp = join(this.dir, `.${randomUUID()}.tmp`);
      writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      linkSync(temp, this.path(agentId, sessionId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { kind: 'unavailable' };
    } finally {
      if (temp) {
        try { unlinkSync(temp); } catch { /* No raw filesystem errors escape. */ }
      }
    }
    return this.load(agentId, sessionId);
  }
}

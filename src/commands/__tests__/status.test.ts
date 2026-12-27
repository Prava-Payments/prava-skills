import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentStore } from '../../storage/agent-store';

describe('statusCommand', () => {
  let dir: string;
  let logs: string[];
  let errs: string[];
  let origLog: typeof console.log;
  let origErr: typeof console.error;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'prava-status-'));
    process.env.PRAVA_STATE_DIR = dir;
    logs = [];
    errs = [];
    origLog = console.log;
    origErr = console.error;
    console.log = (m?: unknown) => {
      if (m !== undefined) logs.push(String(m));
    };
    console.error = (m?: unknown) => {
      if (m !== undefined) errs.push(String(m));
    };
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT_${code}`);
    }) as never);
  });

  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    exitSpy.mockRestore();
    vi.resetModules();
    vi.doUnmock('../../http/client.js');
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PRAVA_STATE_DIR;
  });

  it('prints "Link expired" and exits 2 when linkCreatedAt is older than 15 minutes', async () => {
    new AgentStore(dir).save({
      privateKey: 'p',
      publicKey: 'pk',
      linkId: 'lk_old',
      name: 'Claude Code',
      linked: false,
      linkCreatedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
      linkUrl: 'https://pay.prava.space/link-agent?lid=lk_old',
    });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect([...logs, ...errs].join('\n')).toMatch(/Link expired\. Run `prava setup` again\./);
  });

  it('re-prints the linkUrl when pending and not yet expired', async () => {
    new AgentStore(dir).save({
      privateKey: 'p',
      publicKey: 'pk',
      linkId: 'lk_fresh',
      name: 'Claude Code',
      linked: false,
      linkCreatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
      linkUrl: 'https://pay.prava.space/link-agent?lid=lk_fresh&iat=1&sig=x',
    });
    // Mock the HTTP client so the network call returns pending.
    vi.doMock('../../http/client.js', () => ({
      PravaClient: class {
        async request() {
          return { status: 200, data: { status: 'pending' } };
        }
      },
    }));
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    const out = logs.join('\n');
    expect(out).toMatch(/Status:\s*pending/);
    expect(out).toMatch(/Link:\s*https:\/\/pay\.prava\.space\/link-agent\?lid=lk_fresh/);
  });

  it('exits 2 with Link expired when server returns expired status', async () => {
    new AgentStore(dir).save({
      privateKey: 'p',
      publicKey: 'pk',
      linkId: 'lk_skew',
      name: 'Claude Code',
      linked: false,
      // Locally still in window, but server disagrees due to clock skew
      linkCreatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
      linkUrl: 'https://pay.prava.space/link-agent?lid=lk_skew&iat=1&sig=x',
    });
    vi.doMock('../../http/client.js', () => ({
      PravaClient: class {
        async request() {
          return { status: 200, data: { status: 'expired' } };
        }
      },
    }));
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(errs.join('\n')).toMatch(/Link expired\. Run `prava setup` again\./);
    expect(logs.join('\n')).not.toContain('Status:  pending');
  });

  function saveLinked() {
    new AgentStore(dir).save({
      privateKey: 'private-test-key', publicKey: 'public-test-key', linkId: 'lk_test',
      name: 'Local Agent', linked: true, agentId: 'aa_local',
      linkedAt: '2026-05-02T12:00:00.000Z',
    });
  }

  function mockResponse(status: number, data: unknown) {
    vi.doMock('../../http/client.js', () => ({
      PravaClient: class {
        async request() { return { status, data, headers: {} }; }
      },
    }));
  }

  function savePending() {
    new AgentStore(dir).save({
      privateKey: 'p', publicKey: 'pk', linkId: 'lk_fresh', name: 'Claude Code',
      linked: false, linkCreatedAt: new Date().toISOString(),
      linkUrl: 'https://pay.prava.space/link-agent?lid=lk_fresh',
    });
  }

  it.each([
    ['null', null],
    ['missing', undefined],
    ['empty object', {}],
    ['string', 'pending'],
    ['array', ['pending']],
    ['malformed status', { status: 7 }],
    ['approval without agent ID', { status: 'approved' }],
  ])('keeps local pending output for a 200 %s body', async (_case, body) => {
    savePending();
    mockResponse(200, body);
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(logs).toEqual([
      'Agent:   Claude Code',
      'Status:  pending',
      'Link:    https://pay.prava.space/link-agent?lid=lk_fresh',
    ]);
    expect(errs).toEqual([]);
    expect(new AgentStore(dir).load()?.linked).toBe(false);
  });

  it('keeps local pending output when the 200 response omits data', async () => {
    savePending();
    vi.doMock('../../http/client.js', () => ({
      PravaClient: class {
        async request() { return { status: 200, headers: {} }; }
      },
    }));
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(logs).toContain('Status:  pending');
    expect(new AgentStore(dir).load()?.linked).toBe(false);
  });

  it('does not swallow a denied pending link exit', async () => {
    savePending();
    mockResponse(200, { status: 'denied' });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(errs).toContain('Setup denied by user.');
    expect(logs).not.toContain('Status:  pending');
  });

  it('exits 2 when no agent is configured', async () => {
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(logs.join('\n')).toContain('No agent configured. Run: prava setup --name "<name>"');
  });

  it('preserves confirmed active output and exit code 0', async () => {
    saveLinked();
    mockResponse(200, { status: 'active', label: 'Server Agent', agent_id: 'aa_server' });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).resolves.toBeUndefined();
    expect(logs).toEqual([
      'Agent:   Server Agent (aa_server)',
      'Status:  active',
      'Linked:  2026-05-02',
    ]);
    expect(errs).toEqual([]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'denied', 'expired', 'pending'])(
    'exits 2 for a confirmed %s linked agent', async (state) => {
      saveLinked();
      mockResponse(200, { status: state, label: 'Server Agent', agent_id: 'aa_server' });
      const { statusCommand } = await import('../status');
      await expect(statusCommand()).rejects.toThrow('EXIT_2');
      expect(logs).toContain(`Status:  ${state}`);
      expect(errs.join('\n')).toContain('Agent is not active.');
      expect(logs.join('\n')).not.toContain('Status:  active');
    },
  );

  it.each(['future_state', '', '<script>'])(
    'exits 1 for an unsupported 200 status without printing it: %s', async (state) => {
      saveLinked();
      mockResponse(200, { status: state, label: 'Server Agent', agent_id: 'aa_server' });
      const { statusCommand } = await import('../status');
      await expect(statusCommand()).rejects.toThrow('EXIT_1');
      expect(logs).toContain('Status:  unknown');
      expect([...logs, ...errs].join('\n')).not.toContain(state || 'Status:  active');
      expect(errs.join('\n')).toContain('unsupported agent status');
    },
  );

  it.each([401, 403])('exits 1 for HTTP %i without claiming revocation', async (status) => {
    saveLinked();
    mockResponse(status, { status: 'revoked', error: 'sensitive server detail' });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_1');
    expect(logs).toContain('Status:  unverified');
    expect(errs.join('\n')).toContain(`Authorization failed (HTTP ${status}).`);
    expect(errs.join('\n')).toContain('Prava dashboard');
    expect([...logs, ...errs].join('\n')).not.toMatch(/revoked|sensitive server detail|active \(offline\)/);
    expect(new AgentStore(dir).load()?.linked).toBe(true);
  });

  it.each([404, 429, 500])('exits 1 for HTTP %i verification failure', async (status) => {
    saveLinked();
    mockResponse(status, { status: 'active' });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_1');
    expect(logs).toContain('Status:  unverified');
    expect(errs.join('\n')).toContain(`Server verification failed (HTTP ${status}).`);
    expect([...logs, ...errs].join('\n')).not.toContain('Status:  active');
  });

  it.each(['getaddrinfo ENOTFOUND', 'ECONNREFUSED', 'AbortError: timeout'])(
    'exits 1 on transport failure (%s) while retaining local identity', async (message) => {
      saveLinked();
      vi.doMock('../../http/client.js', () => ({
        PravaClient: class {
          async request() { throw new Error(message); }
        },
      }));
      const { statusCommand } = await import('../status');
      await expect(statusCommand()).rejects.toThrow('EXIT_1');
      expect(logs).toEqual([
        'Agent:   Local Agent (aa_local)',
        'Status:  unverified',
        'Linked:  2026-05-02',
      ]);
      expect(errs.join('\n')).toContain('Server verification unavailable.');
      expect(errs.join('\n')).not.toContain(message);
    },
  );

  it('does not promote a pending link from an HTTP error body', async () => {
    new AgentStore(dir).save({
      privateKey: 'p', publicKey: 'pk', linkId: 'lk_fresh', name: 'Claude Code',
      linked: false, linkCreatedAt: new Date().toISOString(), linkUrl: 'https://pay.prava.space/link-agent?lid=lk_fresh',
    });
    mockResponse(500, { status: 'approved', agent_id: 'aa_fake' });
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).rejects.toThrow('EXIT_2');
    expect(logs.join('\n')).toContain('Status:  pending');
    expect(new AgentStore(dir).load()?.linked).toBe(false);
  });

  it('verifies an approved pending link before reporting active', async () => {
    new AgentStore(dir).save({
      privateKey: 'p', publicKey: 'pk', linkId: 'lk_fresh', name: 'Claude Code',
      linked: false, linkCreatedAt: new Date().toISOString(),
    });
    vi.doMock('../../http/client.js', () => ({
      PravaClient: class {
        async request(opts: { path: string }) {
          if (opts.path.startsWith('/v1/agents/link/status')) {
            return { status: 200, data: { status: 'approved', agent_id: 'aa_new' }, headers: {} };
          }
          return { status: 200, data: { status: 'active', agent_id: 'aa_new', label: 'Claude Code' }, headers: {} };
        }
      },
    }));
    const { statusCommand } = await import('../status');
    await expect(statusCommand()).resolves.toBeUndefined();
    expect(logs).toContain('Status:  active');
    expect(new AgentStore(dir).load()).toMatchObject({ linked: true, agentId: 'aa_new' });
  });
});

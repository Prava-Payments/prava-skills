# CLI Status — Check Agent State

## Command

```bash
prava status
```

If `prava` is not found, treat it as a PATH discovery issue before treating it as an install issue. Sandboxed/non-login agent shells may not load `nvm`, Homebrew, or user npm paths. Check common existing locations first:

```bash
find ~/.nvm/versions/node ~/.npm-global /opt/homebrew /usr/local -path '*/bin/prava' -type f 2>/dev/null
```

Use an absolute binary path or prepend its `bin` directory to `PATH` before concluding it's missing. If it genuinely isn't installed, ask the user to install `@prava-sdk/cli` — never install it yourself, and never use `sudo`.

## Output varies by state

### No agent configured

```
No agent configured. Run: prava setup --name "<name>"
```

Exit code: 2

### Pending — link still fresh, URL re-printed (CLI 1.1+)

```
Agent:   Claude Code
Status:  pending
Link:    https://pay.prava.space/link-agent?lid=lk_xxx
```

Exit code: 2

### Pending — legacy CLI / no persisted URL

```
Agent:   Claude Code
Status:  pending
Link:    Waiting for approval.
```

Exit code: 2

### Expired — previous setup is past TTL (CLI 1.1+)

```
Link expired. Run `prava setup` again.
```

Printed to stderr. Exit code: 2.

The CLI checks this locally (no network needed) so it works offline. The same string is also emitted by `prava setup poll` when the server returns `expired`.

### Active (linked)

```
Agent:   Claude Code (aa_7kMnP2)
Status:  active
Linked:  2026-05-02
```

Exit code: 0

### Linked locally, server verification unavailable

```
Agent:   Claude Code (aa_7kMnP2)
Status:  unverified
Linked:  2026-05-02
```

Prints local agent details and a retry instruction when the server can't be reached.
Exit code: 1. Authorization is not confirmed. This intentionally changes the
older CLI behavior, which printed `active (offline)` and exited 0. Older CLI
output does not confirm authorization even if its exit code is 0.

### Linked agent is inactive

For a confirmed `revoked`, `denied`, `expired`, or `pending` server status, the CLI
prints that status and exits 2. Check the agent's access in the Prava dashboard
before retrying. Do not rotate local keys just to troubleshoot.

### Verification or authorization failed

HTTP 401 and 403 print an authorization failure. Other HTTP errors print a
verification failure. An unsupported status in a successful response prints
`Status:  unknown`. All exit 1 without claiming the agent is active or revoked.

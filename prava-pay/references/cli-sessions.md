# CLI Sessions — Collect Card Payment

Create a payment session. The user enters their card on a secure
Prava page. The CLI returns tokenized card credentials for the agent
to complete checkout at the merchant.

## Prerequisites

1. Agent must be linked. Check with `prava status`.
2. You MUST have all purchase context before calling this command:
   - Merchant identified (name and URL)
   - Product(s) finalized with real, discovered prices
   - Total amount
   - Currency code
   - Clear description for each product

If any are missing, complete discovery first. Do NOT guess values.
The user sees the amount and description on the payment page —
wrong values cause the user to abandon and the session times out.

## Command

```bash
prava sessions create \
  --total-amount <amount> \
  --currency <CUR> \
  --merchant-name "<name>" \
  --merchant-url "<url>" \
  --merchant-country <XX> \
  --product '<json>' [--product '<json>' ...]
```

- `--total-amount` (required) — Total as string (e.g., "8.50").
- `--currency` (required) — ISO 4217 uppercase (USD, EUR, GBP).
- `--merchant-name` (required) — Merchant display name.
- `--merchant-url` (required) — Merchant website URL.
- `--merchant-country` (required) — 2-char country code (US, IN, GB).
- `--product` (required, repeatable) — JSON per product:
  `{"description":"...","unit_price":"...","quantity":1}`

## Examples

### Single product

```bash
prava sessions create \
  --total-amount "5.00" --currency USD \
  --merchant-name "Blue Bottle Coffee" \
  --merchant-url "https://bluebottlecoffee.com" \
  --merchant-country US \
  --product '{"description":"1x Latte","unit_price":"5.00"}'
```

### Multiple products

```bash
prava sessions create \
  --total-amount "8.50" --currency USD \
  --merchant-name "Blue Bottle Coffee" \
  --merchant-url "https://bluebottlecoffee.com" \
  --merchant-country US \
  --product '{"description":"1x Latte","unit_price":"5.00"}' \
  --product '{"description":"1x Croissant","unit_price":"3.50"}'
```

### Output (sessions create)

```
Session created.
Session ID: ses_abc123
Payment URL: https://collect.prava.space?session=eyJhbGciOiJI...
Expires at: 2026-12-27T16:30:00.000Z

Share this URL to complete card entry.
Run `prava sessions poll --session-id ses_abc123` to wait for card entry.
```

Show the payment URL to the user, then IMMEDIATELY run the poll command — do NOT wait for the user to respond:

```bash
prava sessions poll --session-id ses_abc123
```

The user opens the payment URL in their browser while the poll waits.

### Output (sessions poll)

```
Waiting for card entry on session ses_abc123...
............

Card tokenized.

Token:        4323126882557932
Cryptogram:   957
Expiry:       12/2028
```

**Output fields:**

| Field | Format | Description |
|-------|--------|-------------|
| Token | 16-digit number | Visa network token — use where card number is expected |
| Cryptogram | 3-digit number | One-time dynamic CVV — use where CVV is expected |
| Expiry | MM/YYYY | Token expiry date |

The payment URL contains a JWT session token. It will be a long URL — this is expected.

## Timeouts

- The CLI polls for up to **10 minutes** waiting for the user to complete card entry.
- Transient network errors and incomplete server responses are retried within that window.
- `sessions create` prints the server-provided `Expires at` and records an absolute local polling limit in a separate session metadata file. When that timestamp is missing or malformed, it prints that expiry is unavailable and limits recovery to 10 minutes from creation. Polling an older session with no local record gets one 10-minute recovery window, retained across invocations when metadata storage works.
- If metadata storage fails or the metadata is unreadable or malformed, the CLI still allows one bounded poll without trusting the stored timestamps. If it times out, stop and tell the user; do not automatically poll again or create a replacement session.
- A local 10-minute polling timeout does not confirm server expiry. Re-poll the same ID only while its recorded server expiry is still in the future and the CLI says recovery may continue. After a saved deadline has passed, an explicit poll makes one bounded lookup for an already completed result, then stops if none is available. If the server answers `processing`, the lookup is rechecked for up to 30 seconds. Credentials may no longer be available after expiry. Never create a replacement without explicit user confirmation.
- If the server's `Retry-After` is longer than 3 seconds and extends beyond the remaining polling budget, the CLI exits promptly and prints the wait-until time. The CLI does not remember that time between runs, so do not poll again before it, or automatically create a replacement session.
- A server `expired` status confirms expiry and ends polling immediately. The legacy CLI text "Session expired. Run `prava sessions create` again." is only a local timeout, not proof of server expiry; stop and ask the user before replacing it.
- The returned credentials (token + cryptogram) have a **30-minute TTL** after issuance.

## After tokenization

IMMEDIATELY use the token, cryptogram, and expiry to complete the
purchase at the merchant via browser automation.

Do NOT pause between receiving the credentials and completing checkout.

## Auto-link-check

If the agent hasn't been marked as linked locally but the user already
approved via the wallet URL, `sessions create` will automatically detect
the approval and proceed. You don't strictly need to run `prava status`
before `sessions create` — but it's good practice.

## Error Cases

| Scenario | Output | Exit Code |
|----------|--------|-----------|
| No agent configured | "No agent configured. Run: prava setup" | 2 |
| Agent not approved | "Agent not linked. Run: prava setup" | 2 |
| Invalid product JSON | "Invalid product JSON: ..." with expected format | 1 |
| No products provided | "At least one --product is required." | 1 |
| Session creation fails | "Failed to create session: ..." | 1 |
| Server reports that tokenization failed (HTTP 200, status `failed`) | "Tokenization failed." | 1 |
| Session ID not found (HTTP 404) | "Session not found. Check the session ID." | 1 |
| Authorization rejected (HTTP 401/403) | "Not authorized to poll this session. Check agent authorization." | 1 |
| Server reports `completed` or `awaiting_result` without credentials the CLI can use (polling continues) | "The server reported status ... without credentials the CLI can use..." | – |
| Local timeout (up to 10 min) | "Session polling timed out..." with bounded recovery guidance | 1 |
| Server confirms `expired` or recorded expiry passes | "Server confirmed the session expired..." or "Session expiry has passed..." | 1 |
| `Retry-After` is over 3 seconds and exceeds the polling budget | "Rate limited (HTTP 429, Retry-After)..." or "Service temporarily unavailable (HTTP 503, Retry-After)..." | 1 |
| Recovery window ends, or the single later lookup finishes, without a clear answer | "...The payment result could not be confirmed..." | 1 |
| Other non-retryable HTTP status | "Session polling failed..." | 1 |
| Response belongs to a different session | "Invalid session result response..." | 1 |
| Local signing key pair missing, unusable, or mismatched | "Invalid local agent configuration..." | 2 |
| Credentials cannot be decrypted or read | "Could not read the payment credentials..." | 1 |
| CLI version too old | "Critical update required..." | 1 |

### What to do after a failed poll

| Outcome | Next step |
|---------|-----------|
| Local timeout with a valid, future server expiry | Re-poll the SAME session ID only before that expiry |
| Polling metadata could not be saved or read, or is malformed | Keep the existing session details; allow one bounded poll, then stop if it times out. Do not automatically re-poll or replace |
| Saved deadline has passed; user reports approval | Make one bounded lookup for an already completed result, then stop if none is available. Credentials may no longer be available after expiry |
| "The server reported status ... without credentials the CLI can use..." | An approval may already exist, but neither it nor a merchant payment is confirmed. If the poll ends without credentials, tell the user this status and the final message; never replace the session automatically |
| "...The payment result could not be confirmed..." | An approved payment may already exist. Stop; tell the user; ask before checking again or replacing |
| Expiry missing, unavailable, passed, or server-confirmed | Stop polling; tell the user; ask before any replacement. If the user reports approval, make the one bounded lookup first |
| `Retry-After` is over 3 seconds and exceeds the polling budget | Stop promptly; tell the user the server's wait-until time. Do not retry before then or automatically replace the session |
| Legacy CLI says "Session expired. Run `prava sessions create` again." | Treat as local timeout with unverified expiry; stop and ask before replacement |
| "Tokenization failed." | Terminal. Do not re-poll and do not create another session automatically; tell the user |
| HTTP 404, 401/403, other permanent HTTP status, mismatched session ID, or unreadable credentials | Stop; tell the user. Do not automatically re-poll or replace the session |
| Local key pair invalid or linked-agent authorization rejected | Preserve `~/.prava/agent.json` and unresolved session details; seek Prava support or maintainer guidance. `prava setup` does not rotate keys for an already-linked agent. Do not automatically delete, reset, or rotate credentials |

Creating a replacement session ALWAYS requires the user's explicit confirmation.

## Anti-Patterns

- Creating sessions before completing purchase discovery.
- Creating a new session because polling timed out without explicit user confirmation.
- Repeated polling after confirmed expiry or after an unavailable-expiry recovery window has ended.
- Re-polling or replacing a session after "Tokenization failed." without asking the user.
- Guessing or hallucinating amount, currency, or purchase context.
- Creating sessions before agent is linked.
- Handling raw card numbers (Prava handles all card input).
- Pausing after receiving credentials.

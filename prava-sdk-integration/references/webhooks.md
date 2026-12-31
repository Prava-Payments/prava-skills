# Prava Webhooks

Webhooks tell an application server when a payment attempt, card, card enrollment, mandate or mandate setup changes, so it does not have to poll every session. Polling `GET /v1/sessions/{id}/payment-result` remains valid and is the fallback when webhooks are not enabled.

Webhooks must be enabled for the environment. While disabled, event and delivery history is readable, but endpoints cannot be changed, tested or replayed. Sandbox and production have separate endpoints, event history and signing secrets. Confirm enablement with Prava before relying on delivery.

## Credentials

| Credential | Purpose | Never use for |
|---|---|---|
| Endpoint signing secret `whsec_...` | Verify `Prava-Signature` | API calls |
| Application secret `sk_test_*` / `sk_live_*` | Call the Webhooks API | Verifying signatures |

Each endpoint has its own signing secret, shown once at creation. Store it in the server secret manager. The legacy account webhook secret is not used.

## Set up an endpoint

1. Create the endpoint in the developer dashboard (**Webhooks**) or with the Webhooks API. The URL must be public HTTPS on port 443, with no query string, credentials, IP host, private destination or redirect. Maximum five endpoints per application and environment.
2. Save the signing secret.
3. Verify the destination. Prava sends a signed `webhook.endpoint_verification` request. Verify the signature, then answer HTTP `200` with JSON containing the exact `challenge` value.
4. Send a test event, confirm the receiver accepts it, then activate delivery. Changing the URL later pauses delivery until it is verified again.

Subscriptions are explicit. Existing endpoints do not gain new event types automatically.

## Request headers

| Header | Use |
|---|---|
| `Prava-Signature` | `t=UNIX_SECONDS,v1=HEX`. During rotation it can carry several `v1` values |
| `Prava-Event-Id` | Event ID; deduplicate on the signed body's `id`, not this header |
| `Prava-Delivery-Id` | Delivery generation; changes on replay, never deduplicate on it |

## Verify every request

1. Read the raw request bytes. Verify before JSON parsing or reserialization.
2. Reject a missing or malformed signature, or one with duplicate timestamps.
3. Reject timestamps more than five minutes from now.
4. Compute HMAC-SHA256 over `timestamp + "." + raw_body`, keyed with the full `whsec_...` string as UTF-8. Compare against every `v1` value in constant time. During a 24-hour rotation overlap, either active secret is valid.
5. Only then parse the body. Check that `environment` and `account_id` are the ones expected.

```typescript
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyWebhook(
  rawBody: Buffer,
  signature: string,
  secrets: string[],
  now = Date.now(),
): boolean {
  const parts = signature.split(',').map((value) => value.trim());
  const timestamps = parts.filter((value) => value.startsWith('t='));
  if (timestamps.length !== 1 || !/^t=\d+$/.test(timestamps[0])) return false;
  const timestamp = timestamps[0].slice(2);
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const candidates = parts
    .filter((value) => /^v1=[0-9a-f]{64}$/.test(value))
    .map((value) => Buffer.from(value.slice(3), 'hex'));
  return secrets.some((secret) => {
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest();
    return candidates.some((candidate) => timingSafeEqual(candidate, expected));
  });
}
```

In Express, mount `express.raw({ type: 'application/json' })` on the webhook route so the handler receives the unchanged `Buffer`. In Next.js route handlers, read `await request.arrayBuffer()`. Do not use a JSON body parser on this route.

## Handle the verified request

| Request | Action |
|---|---|
| `webhook.endpoint_verification` | Echo `challenge` as JSON with HTTP `200` |
| Event with `test: true` | Return `2xx`; perform no financial or business side effects |
| Any other subscribed event | Atomically store the event `id` and enqueue work, then return `2xx` |
| Event already stored | Return `2xx` |

- Put a unique database constraint on the event `id`.
- Do slow work after responding. A receiver timeout is an unknown outcome and Prava may resend.
- Keep the highest applied `resource.version` per resource so a late older event cannot overwrite newer state.
- Ignore unknown fields. Event bytes and `schema_version` (`2026-10-08`) are identical across retries and replays.
- Never log raw payment or customer payloads on a verification failure.

## Event envelope

```json
{
  "id": "evt_example",
  "type": "payment.succeeded",
  "schema_version": "2026-10-08",
  "occurred_at": "2026-10-08T10:00:00Z",
  "environment": "sandbox",
  "account_id": "ma_example",
  "resource": { "type": "payment", "id": "txn_example", "version": 2 },
  "data": {}
}
```

Payloads exclude payment credentials, network tokens, dynamic CVV, card numbers, addresses, email and raw metadata.

## Event types

| Family | Events | `resource.type` / ID |
|---|---|---|
| Payment | `payment.credentials_ready`, `payment.succeeded`, `payment.failed` | `payment`, transaction ID |
| Card | `card.saved` (version 1), `card.deleted` (version 2) | `card`, `card_...` |
| Card enrollment | `card_enrollment.completed`, `.failed`, `.cancelled`, `.expired` | `card_enrollment`, `ses_...` standalone or `sa_...` for a card added at checkout |
| Mandate setup | `mandate.created`, `mandate.creation_failed`, `.creation_cancelled`, `.creation_expired` | `mandate_setup`, `ses_...` |
| Mandate lifecycle | `mandate.paused`, `.resumed`, `.cancelled`, `.expired` | `mandate`, `mdt_...` |
| Quote request | `quote.request_failed` | `quote_request`, `qreq_...` |

`GET /v1/webhook-event-types` returns the current schemas and examples. Fetch it rather than copying shapes from memory.

## Meaning of payment events

- `payment.credentials_ready` means credentials were issued. It is not a merchant charge. It maps to payment-result transaction status `awaiting_result`.
- `payment.succeeded` maps to `completed`; `payment.failed` maps to `failed`.
- A payment event describes the payment attempt, not order fulfillment. Do not fulfill from it alone.
- `data.card_id` is the card bound to that attempt. It can differ from the session's preselected card after a retry; it is `null` when no owned card can be resolved. Older retained events can omit it. Keep one attempt record per transaction ID.
- `data.outcome_source`: `prava_issued`, `merchant_observed`, `merchant_reported`, `prava_observed`, `sandbox_simulated`. `sandbox_simulated` never confirms a merchant charge and never appears in production.
- `data.failure_stage` is `payment` or `credential_issuance`. Match `data.error.code`, never message text.
- No `payment.failed` is sent for transport timeouts or uncertain issuance outcomes. Reconcile those with Get Payment Result before any new attempt.
- Use Get Payment Result for the full attempt list, including failures before credentials were issued.

## Card events

`card.saved` and `card.deleted` carry `card_id`, `customer_id`, `user_id` (your original `user_id`, `null` if none stored) and `session_id` (nullable). Associate the card with your user through `user_id`. A card saved after removal gets a new `card_id`. A historical card can first appear as a version 2 deletion; earlier saves are not backfilled.

`card_enrollment.completed` for a card added during checkout carries the new `card_id` and the checkout `session_id`, whether or not the payment succeeds. It is not sent when a saved card is reused.

## Unsupported or excluded

Agent-account sessions, display-metadata updates and failures before a durable payment attempt exists do not produce events. Enabling webhooks does not reconstruct past events.

## Sandbox testing

- Send a test event from the dashboard or the Send Test Event API; it has `test: true`.
- Explicit sandbox payment-success simulation emits `payment.credentials_ready` and a `payment.succeeded` event with `outcome_source: "sandbox_simulated"`. Strict validators and pinned schemas must accept this value. A simulated success must never trigger real fulfillment. Simulation lifecycle events are not marked `test: true`.
- Assert in tests: duplicate delivery is a no-op, out-of-order versions keep the newest state, a bad signature returns non-2xx, a stale timestamp is rejected.

## Delivery and recovery

If a receiver keeps failing, Prava pauses the endpoint and retains selected events within the original retry window. Fix the receiver, resume, and replay retained events. A replay reuses the original event bytes, so the receiver must be duplicate-safe.

## Rotate a signing secret

Rotate (administrator role), save the new secret when shown (it cannot be retrieved later), deploy verification that accepts both secrets during the 24-hour overlap, then retire the old one. Rotation cannot be repeated until the overlap ends.

## Canonical pages

- https://docs.prava.space/webhooks/overview
- https://docs.prava.space/webhooks/security
- https://docs.prava.space/webhooks/events
- https://docs.prava.space/webhooks/delivery
- https://docs.prava.space/webhooks/testing

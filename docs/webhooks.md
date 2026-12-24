Webhooks

LiquiFact backend emits webhooks to notify tenant systems about important escrow events.

## Invoice Lifecycle Events

The `/api/webhooks` subscription API supports these invoice events:

- `invoice.created` — an invoice was created.
- `invoice.funding_received` — an investor contribution was recorded.
- `invoice.funded` — an invoice became fully funded.
- `invoice.settled` — a funded invoice was successfully settled.
- `invoice.cancelled` — an open or funded invoice was successfully cancelled.
- `invoice.refund_recorded` — cancelling an invoice recorded an investor refund
  (one event per investor; the refund is in `data.invoice.refund`).
- `invoice.reconciliation_drift` — reconciliation detected an invoice drift.
- `invoice.overdue` — a funded invoice passed its due date unsettled (sent once per invoice, see [ops-reconcile.md](./ops-reconcile.md#maturity-sweep)).
- - `invoice.escrow_linked` — invoice successfully linked to an on-chain escrow contract.
- `invoice.document_uploaded` — invoice PDF uploaded (metadata only: hash, size, timestamps; no file bytes).
- `sme.verified` — SME passed review.
- `sme.rejected` — SME rejected in review.
- `sme.suspended` — verified SME suspended.

SME payloads never include `contactEmail` or `registrationNumber`.

Settlement and cancellation events are emitted only after the invoice state
transition succeeds. Rejected transitions do not emit an event. Deliveries use
the same signed envelope for every event:

```json
{
  "id": "evt_0123456789abcdef",
  "type": "invoice.settled",
  "createdAt": "2026-11-23T12:00:00.000Z",
  "data": {
    "invoice": {
      "id": "INV_0001",
      "status": "settled"
    }
  }
}
```

Subscribers receive this envelope as the request body; the invoice is its
presented API representation. API routes and chain-sync use the same presenter, so each invoice lifecycle event has identical invoice keys regardless of its source. The representation includes computed fields such as
`remainingCapacity`.

## Event Types

Currently, the following events are supported:
- `escrow_funded`: Emitted when an escrow account reaches its required funding balance.
- `escrow_settled`: Emitted when an escrow transaction is finalized and settled on the Stellar network.
- `config.updated`: Emitted when tenant administrative configuration settings are updated.

### Configuration Event (`config.updated`)

When a tenant admin updates runtime configuration settings (e.g. CORS origins, retention policies, KYC timeouts), LiquiFact emits an outbound signed `config.updated` webhook event.

#### Event Payload Schema

```json
{
  "event": "config.updated",
  "timestamp": "2026-07-26T12:00:00.000Z",
  "tenantId": "tenant_12345",
  "section": "cors",
  "config": {
    "origins": ["https://app.example.com"],
    "maxAge": 3600
  },
  "actor": "usr_admin",
  "truncated": false
}
```

#### Payload Bounding

To prevent memory and HTTP transfer degradation, configuration payloads are strictly bounded to a maximum of 32 KB (`MAX_CONFIG_WEBHOOK_PAYLOAD_BYTES = 32768`). If a configuration section exceeds 32 KB, the payload `config` object is truncated with summary metadata:

```json
{
  "event": "config.updated",
  "timestamp": "2026-07-26T12:00:00.000Z",
  "tenantId": "tenant_12345",
  "section": "largeSection",
  "config": {
    "_summary": "Config payload exceeded maximum size limit",
    "keys": ["key1", "key2"]
  },
  "actor": "usr_admin",
  "truncated": true
}
```

#### Delivery, Retry & Dead-Letter Queue (DLQ)

Outbound webhooks utilize exponential retry/backoff on transient errors (e.g., HTTP 5xx or network errors). If all retries are exhausted, the delivery record is persisted to the `webhook_dead_letters` table for audit logging and manual replay.


## Security & Signatures

All webhooks include an `X-Signature` header to verify authenticity and integrity. LiquiFact uses HMAC-SHA256 to generate the signature over the deterministic JSON payload string.

### Idempotency
Webhook delivery is at-least-once. Your receiving endpoint should gracefully handle duplicate webhook events by verifying the `invoiceId` or a database record state.

### Verifying Signatures

The signature is constructed using a timestamp to prevent replay attacks. The header looks like:
`t=<timestamp>,v1=<signature>` (or `X-Signature` in older documentation).

During a secret rotation grace window the header has **two** v1 values, new first:
`t=<timestamp>,v1=<new_signature>,v1=<previous_signature>`

**Steps to Verify**:
1. Split the `LiquiFact-Signature` header by `,` to extract `t` (timestamp) and **every** `v1` (signature) part.
2. Read the raw HTTP request body as a string. **Do not serialize an already parsed JSON object**, as serialization key orders or whitespace might differ from the exact bytes sent by LiquiFact.
3. Prevent replay attacks: compare the timestamp `t` to your current time and reject events outside of your tolerance window (e.g., 5 minutes).
4. Compute the expected signature:
   `expected_signature = HMAC_SHA256(secret, t + "." + raw_body)`
5. Use a constant-time comparison to check whether the expected signature matches **any** `v1` value. A match on the second value during rotation is valid.

### Secret Management
Webhook secrets are configured per tenant. Store this secret securely. The backend will not emit webhooks if the secret is not configured or is empty.

### Persistence & Secrets at Rest (`WEBHOOKS_FILE`)

By default, webhook subscriptions, signing secrets, circuit-breaker state, and delivery logs are stored in memory only and are lost when the process restarts.

To persist webhook state across restarts, set `WEBHOOKS_FILE` to a writable JSON file path (for example, `/var/lib/liquifact/webhooks.json`):

- **Atomic writes with mode `0600`**: Every mutation writes to a temporary file in the same directory with permissions `0600` (owner read/write only) and atomically renames it over `WEBHOOKS_FILE`.
- **Secrets at rest**: Because outbound webhook deliveries must compute HMAC-SHA256 signatures, `WEBHOOKS_FILE` stores the active signing `secret` (and any in-flight rotation `previousSecret`) in plaintext JSON. Protect the backing volume with disk encryption, restrict OS user/container access to the service account only, never commit `WEBHOOKS_FILE` to version control, and exclude it from unencrypted log or backup exports.
- **Circuit-breaker restoration**: Breaker fields (`status`, `consecutiveFailures`, `disabledAt`, `disabledReason`) are persisted and restored on startup so disabled endpoints remain tripped across restarts.
- **Bounded delivery history**: At most 50 deliveries per webhook are retained. Delivery `rawBody` payloads older than `WEBHOOK_RAW_BODY_MAX_AGE_MS` (default `86400000` ms / 24 hours; set `0` to omit `rawBody` from disk) are automatically dropped on save and load.
- **Corruption quarantine**: If `WEBHOOKS_FILE` is unreadable, contains malformed JSON, or fails schema validation on startup, it is never overwritten. The file is moved aside to `<WEBHOOKS_FILE>.corrupt.<timestamp>` for operator inspection and the store starts clean.

### Updating a subscription

`PATCH /api/webhooks/:id` (admin bearer token required) changes a subscription
without recreating it. Send `url` and/or `events`:

```bash
curl -X PATCH -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"events":["invoice.created","invoice.funded"]}' \
  https://api.example.com/api/webhooks/wh_a1b2c3d4e5f6a7b8
```

- The subscription id, signing secret and existing delivery records are kept.
- `events` must be a non-empty array of supported event names; duplicates are
  removed. Unknown values return `400`.
- A new `url` is re-validated with the same SSRF rules as registration. URLs
  resolving to private/reserved addresses return `400`, and the pinned IP and
  Host used for delivery are refreshed.
- An empty body (neither `url` nor `events`) returns `400`.

### Code Example (Node.js)

```javascript
const crypto = require('crypto');

function verifyWebhook(secret, rawBody, signatureHeader) {
  const parts = signatureHeader.split(',');
  const t = parts.find(p => p.startsWith('t=')).slice(2);
  // Rotation grace headers carry two v1 values; any matching value is valid.
  const signatures = parts.filter(p => p.startsWith('v1=')).map(p => p.slice(3));

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');

  const expected = Buffer.from(expectedSignature, 'hex');
  return signatures.some(v1 => {
    const actual = Buffer.from(v1, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
  });
}
```

### Secret rotation grace window

`POST /api/webhooks/:id/rotate-secret` rotates the signing secret and accepts an
optional `graceSeconds` body field (integer `0`–`86400`, default `3600`). The
new secret is returned exactly once, never by `GET /api/webhooks/:id`.

For the length of the grace window, deliveries are signed with **both** secrets
and the header contains two v1 values:

```
LiquiFact-Signature: t=1766400000,v1=<hmac_new>,v1=<hmac_previous>
```

This lets a receiver update its configured secret without dropping deliveries:
verify against either value, then switch. Once `previousSecretExpiresAt`
passes, only the new secret signs and the header returns to a single `v1`.
Set `graceSeconds` to `0` to make the change effective immediately. Both the
current and previous secrets are excluded from every public API view.

**Replay Protection:**
The timestamp in the signature allows receivers to detect and reject replayed webhooks. We recommend a tolerance window of 5 minutes (300,000 ms), which can be configured. Any webhook with a timestamp outside this window should be rejected.

**Idempotency Recommendation:**
While signatures prevent tampering and replay, consider implementing idempotency on the receiver side to handle duplicate legitimate webhook deliveries gracefully. The `invoiceId` in the payload can be used as an idempotency key.

## Delivery

- Webhooks are sent via HTTP POST using Node.js native `fetch`.
- Timeout: 5 seconds (implemented via `AbortController`).
- Non-2xx responses are treated as failures and logged.
- Failures are logged but not retried (retries to be implemented in follow-up).

## Testing

Use invoice IDs `funded_invoice` and `settled_invoice` to trigger webhooks when reading escrow state.

---

## Dead-letter replay

### Overview

When a webhook delivery exhausts all retries the delivery job writes the
failed event to the `webhook_dead_letters` table. Operators can re-attempt
("replay") those deliveries after a merchant endpoint recovers using the admin
API.

### Schema — `webhook_dead_letters`

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID PK | Row identifier used in all replay/resolve calls |
| `tenant_id` | TEXT | Owning tenant |
| `invoice_id` | TEXT | Related invoice |
| `event` | TEXT | Webhook event type |
| `payload` | JSONB | Original event payload |
| `webhook_url` | TEXT | Destination URL at time of failure |
| `attempts` | INTEGER | Number of delivery attempts before dead-lettering |
| `last_error` | TEXT | Last error message |
| `resolved` | BOOLEAN | `true` once successfully replayed or manually resolved |
| `resolved_at` | TIMESTAMPTZ | When the row was resolved |

Migration: `migrations/20260627000001_create_webhook_dead_letters.sql`

### Replay flow

```
Operator                Admin API              webhooks.js          Merchant
   │                       │                       │                    │
   │ POST /replay/:id       │                       │                    │
   │──────────────────────>│                       │                    │
   │                       │ replayWebhook(id)     │                    │
   │                       │──────────────────────>│                    │
   │                       │                       │ fetch tenant secret│
   │                       │                       │ createSignatureHeader()
   │                       │                       │ POST (fresh sig)──>│
   │                       │                       │<── 2xx ────────────│
   │                       │                       │ resolveDeadLetter()│
   │                       │<── { replayed: [id] } │                    │
   │<── 202 ───────────────│                       │                    │
```

Key properties:
- **Re-signs every replay** — a fresh `t=<timestamp>,v1=<hmac>` signature is
  computed at replay time using the tenant's current webhook secret.
- **Idempotency guard** — replaying an already-resolved row returns `409`.
- **Atomic resolution** — the row is only marked resolved after a `2xx`
  response; a delivery failure leaves it available for a subsequent replay.

### Admin endpoints

All endpoints require either `Authorization: Bearer <admin-jwt>` or
`X-API-Key: <key>`.

Every endpoint is tenant-scoped: results are filtered to the tenant resolved
from the `x-tenant-id` header or the `tenantId` JWT claim. No cross-tenant
data is ever returned.

#### List dead-letter rows (filterable, cursor-paginated)

```
GET /api/admin/webhooks/dead-letters
```

Discovers dead-letter row IDs without querying the database directly.
Results are ordered by `created_at` descending (newest first).

**Query parameters**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `limit` | integer | 20 | Page size. Range: 1–100. |
| `cursor` | string | – | Opaque cursor from a previous response's `nextCursor`. |
| `event` | string | – | Exact match on the `event` column (e.g. `invoice.approved`). |
| `targetUrl` | string | – | Exact match on the `webhook_url` column. |
| `resolved` | boolean | – | `true` to list resolved rows; `false` for unresolved only. |
| `createdAfter` | ISO 8601 | – | Lower bound on `created_at` (inclusive). |
| `createdBefore` | ISO 8601 | – | Upper bound on `created_at` (exclusive). |

**Example — first page, unresolved only:**

```bash
curl -H "Authorization: Bearer <admin-jwt>" \
     -H "x-tenant-id: t_123" \
     "http://localhost:3001/api/admin/webhooks/dead-letters?resolved=false&limit=20"
```

**Example response (200):**

```json
{
  "data": [
    {
      "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "tenant_id": "t_123",
      "invoice_id": "inv_abc",
      "event": "invoice.approved",
      "webhook_url": "https://merchant.example.com/webhook",
      "attempts": 4,
      "last_error": "connect ECONNREFUSED 93.184.216.34:443",
      "resolved": false,
      "resolved_at": null,
      "created_at": "2026-07-20T14:32:00.000Z",
      "payload": "{\"event\":\"invoice.approved\",\"invoiceId\":\"inv_abc\"}"
    }
  ],
  "meta": {
    "limit": 20,
    "hasMore": true,
    "nextCursor": "<opaque-cursor-string>",
    "timestamp": "2026-07-22T03:00:00.000Z",
    "version": "0.1.0"
  },
  "error": null,
  "message": "Dead-letter rows retrieved successfully."
}
```

**Example — next page using cursor:**

```bash
curl -H "Authorization: Bearer <admin-jwt>" \
     -H "x-tenant-id: t_123" \
     "http://localhost:3001/api/admin/webhooks/dead-letters?resolved=false&limit=20&cursor=<nextCursor>"
```

**Error responses**

| Status | Code | Cause |
|--------|------|-------|
| 400 | `INVALID_PAGINATION` | `limit` outside 1–100 range or non-numeric |
| 400 | `INVALID_FILTER` | `resolved` not `true`/`false`, or `createdAfter`/`createdBefore` not ISO 8601 |
| 400 | `INVALID_CURSOR` | Cursor is malformed or has an invalid HMAC signature |
| 401 | – | Missing or invalid credentials |
| 400 | – | Missing tenant context |

**Security notes**

- HMAC secrets and any field matching a sensitive-key pattern (`secret`,
  `token`, `password`, `apiKey`, `privateKey`, etc.) are stripped from every
  row before it is returned.
- Cursors are HMAC-signed with `CURSOR_SECRET` (or `JWT_SECRET`) and verified
  using constant-time comparison — tampering returns 400 immediately.
- Page size is hard-capped at 100 to limit per-request DB load.

#### Replay a single row

```
POST /api/admin/webhooks/replay/:id
```

Responses:

| Status | Meaning |
|--------|---------|
| 202 | Replayed successfully — `{ "replayed": ["<id>"] }` |
| 401/403 | Missing or invalid credentials |
| 404 | Dead-letter row not found |
| 409 | Row already resolved |
| 502 | Delivery failed — `{ "error": "Replay failed: <msg>" }` |

#### Replay a batch

```
POST /api/admin/webhooks/replay
Content-Type: application/json
```

Body (one of):

```json
{ "ids": ["uuid1", "uuid2"] }
```

```json
{ "tenantId": "t_123", "limit": 50 }
```

`limit` is capped at 200. Response is always `202`:

```json
{
  "replayed": ["uuid1"],
  "failed":   [{ "id": "uuid2", "error": "..." }]
}
```

#### Resolve without re-sending

```
POST /api/admin/webhooks/resolve/:id
```

Marks the row resolved without making a delivery attempt. Useful when the
event is stale and re-delivery is not desired.

| Status | Meaning |
|--------|---------|
| 200 | Resolved — `{ "resolved": "<id>" }` |
| 404 | Row not found |
| 409 | Row already resolved |

### `webhook_replay` job

The `webhookReplayHandler` in `src/jobs/webhookReplay.js` processes
`webhook_replay` jobs enqueued with `{ deadLetterId }` as the payload. It is
registered with the background worker and increments the `webhook_replay_total`
Prometheus counter with the outcome label:

| `outcome` | Meaning |
|-----------|---------|
| `success` | Delivery succeeded and row resolved |
| `failure` | Delivery returned non-2xx or network error |
| `not_found` | Dead-letter row missing |
| `already_resolved` | Row was already resolved before the job ran |

### Metrics

`webhook_replay_total{outcome="..."}` — exported by `GET /metrics`.

### Security

- Only admin-authenticated callers (JWT or API key) can trigger replays.
- The HMAC signature is always recomputed at replay time — stored payloads
  are never re-sent with a stale signature.
- Batch size is hard-capped at 200 to prevent request-amplification abuse.


## Send a test ping

Administrators can verify a webhook endpoint without waiting for an invoice
 event by calling:

```http
POST /api/webhooks/:id/ping
Authorization: Bearer <ADMIN_API_TOKEN>
```

The endpoint returns `202 Accepted` with a `deliveryId` and `eventId`. It queues
a normal signed delivery using the internal `webhook.ping` event and an envelope
whose `data` contains the target `webhookId`. The ping appears in
`GET /api/webhooks/:id/deliveries` and is not a subscribable event. Pings are
allowed for disabled webhooks and do not change circuit-breaker state or the
consecutive-failure count.

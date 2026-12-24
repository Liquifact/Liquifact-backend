# Invoice Lifecycle State Machine API

> **Status: planned** — the endpoints, modules, or storage described on this page are not present in the current `src/` tree.

## Overview

The Invoice Lifecycle API implements a tenant-scoped state machine for managing invoice transitions through the LiquiFact platform. The state machine enforces strict transition rules and maintains a complete, append-only audit trail of every state change.

**Persistence:** Invoice state is stored in the tenant-scoped `invoices` table via Knex. Every transition handler resolves the invoice with `invoiceService.resolveInvoiceForTenant(invoiceId, tenantId)` and, after a successful `executeTransition()` call from the state machine (`src/services/invoiceStateMachine.js`), persists the resulting `status` via `invoiceService.updateInvoice()`. **Status is never accepted from the client request body** — the only client-controlled input is `targetState` (or an implicit target on the convenience endpoints), which must pass state-machine validation before anything is written.

**Tenant isolation:** Every route in this router mounts the `extractTenant` middleware. Tenant context is resolved from the `x-tenant-id` header or a `tenantId` claim on the authenticated JWT. Requests without a resolvable tenant are rejected with `400`. Invoices belonging to another tenant are indistinguishable from invoices that don't exist — both return `404 INVOICE_NOT_FOUND`.

**Response envelope:** Success and error responses use the standardized envelope from `src/utils/responseHelper.js` (`data`, `meta`, `error` fields), with a human-readable `message` field attached at the top level.

## State Machine

Implemented in [`src/services/invoiceStateMachine.js`](../src/services/invoiceStateMachine.js).

### States

- **pending**: Initial state when an invoice is created
- **approved**: Invoice has been verified and approved
- **linked_escrow**: Invoice is linked to an escrow contract (terminal state)
- **rejected**: Invoice was rejected during verification (terminal state)
- **cancelled**: Invoice was cancelled (terminal state)

### Valid Transitions

```
pending → approved
pending → rejected
pending → cancelled

approved → linked_escrow
approved → cancelled

linked_escrow → (none — terminal)
rejected → (none — terminal)
cancelled → (none — terminal)
```

### Transition Rules

1. **No silent jumps** — e.g. `pending → linked_escrow` is rejected with `INVALID_TRANSITION`.
2. **Terminal states** — once an invoice reaches `linked_escrow`, `rejected`, or `cancelled`, no further transitions are allowed (`TERMINAL_STATE`).
3. **Reason required for terminal targets** — transitions into `rejected` or `cancelled` require a non-empty reason (after control-character stripping and trimming), capped at 1024 characters.
4. **Audit trail** — every successful transition creates an immutable `STATE_TRANSITION` audit log entry (actor, before/after state, reason, IP, user agent).
5. **Tenant scoping** — the invoice is always re-resolved for the caller's tenant before any transition is attempted.

## API Endpoints

All endpoints are mounted under `/api/invoices` (see [`src/routes/invoiceStateRoutes.js`](../src/routes/invoiceStateRoutes.js)) and require an `x-tenant-id` header (or a JWT `tenantId` claim).

### Funding suspended or rejected SMEs

`POST /api/invoices/:id/fund` and `GET /api/invoices/:id/quote` return `409 SME_SUSPENDED` when the invoice has a linked `smeId` whose SME status is `suspended` or `rejected`. The funding rejection is recorded in the `invoice.fund` audit trail (quote rejections are recorded as `invoice.quote`). Invoices without a linked `smeId` are unaffected.

```json
{
  "type": "https://liquifact-backend.vercel.app/errors/SME_SUSPENDED",
  "title": "SME Suspended",
  "status": 409,
  "code": "SME_SUSPENDED"
}
```

### 1. Get Invoice State

**`GET /api/invoices/:id/state`**

Returns the current state and allowed transitions for an invoice.

```json
{
  "data": {
    "invoiceId": "inv-001",
    "currentState": "pending",
    "allowedTransitions": ["approved", "rejected", "cancelled"],
    "isTerminal": false
  },
  "meta": { "timestamp": "2026-07-24T10:30:00.000Z", "version": "0.1.0" },
  "error": null,
  "message": "Invoice state retrieved successfully"
}
```

### 2. Execute State Transition

**`POST /api/invoices/:id/transition`**

Generic transition endpoint driven entirely by the state machine.

Request body:
```json
{ "targetState": "approved", "reason": "Invoice verified and approved by finance team" }
```

Success response:
```json
{
  "data": {
    "invoiceId": "inv-001",
    "previousState": "pending",
    "currentState": "approved",
    "transitionedAt": "2026-07-24T10:30:00.000Z",
    "transitionedBy": "user-123",
    "reason": "Invoice verified and approved by finance team",
    "auditLogId": "AUDIT-1714132200000-abc123def"
  },
  "message": "Invoice transitioned from pending to approved"
}
```

Invalid-transition error response:
```json
{
  "data": null,
  "error": {
    "message": "Invalid state transition from pending to linked_escrow. Allowed transitions: approved, rejected, cancelled",
    "code": "INVALID_TRANSITION",
    "details": { "allowedTransitions": ["approved", "rejected", "cancelled"] }
  }
}
```

### 3. Approve Invoice

**`POST /api/invoices/:id/approve`** — convenience wrapper for `pending → approved`.

Request body: `{ "reason": "All verification checks passed" }` (optional; defaults to `"Invoice approved"`).

### 4. Link Invoice to Escrow

**`POST /api/invoices/:id/link-escrow`** — convenience wrapper for `approved → linked_escrow`.

This is a **capital-movement endpoint** and is gated by `requireKycForFunding` followed by `auditKycAccess` (see [`src/middleware/kycGating.js`](../src/middleware/kycGating.js)): the caller's authenticated SME must hold a `verified` or `exempted` KYC status, or the request is rejected with `403 KYC_GATE_FAILED` before the invoice is even looked up. A successful access is logged via `auditKycAccess` for compliance review.

Request body: `{ "escrowId": "escrow-123", "reason": "Escrow contract created on Stellar" }` (`escrowId` is optional; when provided it is persisted into the invoice's `metadata.escrowId`).

Business rule beyond the core state machine: `canLinkToEscrow()` additionally requires the invoice to currently be `approved` — attempting to link a `pending` or already-`linked_escrow` invoice returns `400 CANNOT_LINK_TO_ESCROW`.

### 5. Reject Invoice

**`POST /api/invoices/:id/reject`** — convenience wrapper for `* → rejected`.

Request body: `{ "reason": "Invalid documentation provided" }`. `reason` is **required** — a missing or blank reason returns `400 MISSING_TRANSITION_REASON` before the state machine is even consulted.

### 6. Get Transition History

**`GET /api/invoices/:id/history`**

Returns the full, tenant-scoped audit trail for an invoice, most recent first.

```json
{
  "data": {
    "invoiceId": "inv-001",
    "currentState": "linked_escrow",
    "transitions": [
      {
        "id": "AUDIT-1714134000000-def456",
        "timestamp": "2026-07-24T11:00:00.000Z",
        "actor": "user-123",
        "fromState": "approved",
        "toState": "linked_escrow",
        "reason": "Escrow contract created on Stellar",
        "ipAddress": "192.168.1.100"
      }
    ],
    "totalTransitions": 1
  },
  "message": "Invoice transition history retrieved successfully"
}
```

## Investor Refunds

Cancelling an `open` or `funded` invoice records what each investor is owed back. Implemented in [`src/routes/invoices.js`](../src/routes/invoices.js) and stored by the invoice storage adapter, so refunds survive restarts when `DATA_FILE` is set. These endpoints use API keys, not the tenant headers described above.

- One refund is created per investor, adding up all of their contributions. The refunds of an invoice sum to its `fundedAmount`. An invoice with no contributions gets no refunds.
- `source` is `api` when `POST /api/invoices/:id/cancel` cancelled the invoice, or `chain` when a `refunded` or `funding_cancelled` escrow event did. Whichever arrives first records the refunds; later events for the same invoice add nothing.
- Refunds start as `pending`, whatever the source. Only an admin can move them to `completed`.
- Each new refund emits an `invoice.refund_recorded` webhook event with the refund in `data.invoice.refund`.

### List refunds

**`GET /api/invoices/:id/refunds`** (public)

```json
{
  "data": [
    {
      "id": "RFD_0001",
      "invoiceId": "INV_0002",
      "investor": "GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE",
      "amount": "18000",
      "status": "pending",
      "source": "api",
      "createdAt": "2026-12-21T10:00:00.000Z",
      "completedAt": null
    }
  ],
  "decimals": 7
}
```

### Complete a refund

**`POST /api/invoices/:id/refunds/:refundId/complete`** (API key with the `admin` role)

Takes no body and returns the updated refund in `data`. This records that the investor has been paid back; it does not move funds.

| Code | Description | HTTP Status |
|------|-------------|-------------|
| `INVOICE_NOT_FOUND` | Invoice does not exist | 404 |
| `REFUND_NOT_FOUND` | The invoice has no refund with this id | 404 |
| `REFUND_ALREADY_COMPLETED` | The refund was already completed | 409 |

### Portfolio

In `GET /api/investors/:address/portfolio`, positions in cancelled invoices carry `refundStatus`: `refundPending` or `refunded`. They stay in `positions` but are excluded from `totalsByCurrency`.

### Audit actions

| Action | Recorded when |
|--------|---------------|
| `invoice.refund.record` | A refund is created (actor is the API key id, or `indexer` for chain events) |
| `invoice.refund.complete` | A completion is accepted or rejected |

## Escrow State Verification on Settle and Cancel

When an invoice is linked to an escrow contract (`escrowContractId` is set), `POST /api/invoices/:id/settle` and `POST /api/invoices/:id/cancel` verify the on-chain escrow state before transitioning:

- **Settle** requires the escrow to be `settled` on-chain. A funded invoice whose escrow is still `funded` (or any other non-settled state) returns `409 ESCROW_STATE_MISMATCH` with the on-chain status in the response.
- **Cancel** requires the escrow to be `cancelled` on-chain, or `open` with a zero funded amount. Otherwise it returns `409 ESCROW_STATE_MISMATCH` with the on-chain status.
- Invoices that are **not linked** to an escrow contract keep their current behaviour and are not subject to the on-chain check.
- If the Soroban RPC read fails, the endpoint returns `503 ESCROW_READ_FAILED`; raw RPC details are never returned to the client.

### Admin override

An admin (and, for cancel, the invoice's SME owner) may bypass the on-chain check by sending:

```json
{ "force": true, "reason": "..." }
```

The `reason` is required when `force` is true. Every override is audited as `invoice.settle` or `invoice.cancel` with `force: true`, the reason, and the observed on-chain escrow status, so the bypass is fully traceable.

## PATCH Field Validation

`PATCH /v1/invoices/:id` enforces **strict field-level validation** via the
`validatePatchFields` middleware (`src/middleware/patchInvoice.js`). Unknown or
non-mutable fields are **rejected with 422** rather than silently stripped.

### Mutable fields

| Field | Type | Always editable? |
|---|---|---|
| `amount` | number | Only when status is not locked (`verified`, `funded`, `settled`, `cancelled`) |
| `customer` | string | Only when status is not locked |
| `notes` | string | Yes — editable at any status |

### Rejection behaviour

| Condition | HTTP Status | Response format |
|---|---|---|
| Body contains fields not in `{amount, customer, notes}` | `422` | RFC 7807 problem detail with `fieldErrors` map |
| Body is empty (no fields at all) | `422` | RFC 7807 problem detail with `fieldErrors._root` |
| Body contains `__proto__`, `constructor`, or `prototype` | `400` | `{ error: "Request body must be a JSON object." }` |
| Body is not a plain object (string, number, array, null) | `400` | `{ error: "Request body must be a JSON object." }` |

### Example: unknown field rejection

**Request:**

```bash
curl -X PATCH http://localhost:3001/v1/invoices/inv-001 \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-a" \
  -d '{"amount": 500, "status": "funded", "yieldBps": 250}'
```

**Response:**

```http
HTTP/1.1 422 Unprocessable Entity
Content-Type: application/json

{
  "type": "https://liquifact.com/probs/validation-error",
  "title": "Validation Error",
  "status": 422,
  "detail": "Request body contains unrecognized or forbidden fields.",
  "code": "VALIDATION_ERROR",
  "fieldErrors": {
    "status": "Field is not mutable",
    "yieldBps": "Field is not mutable"
  }
}
```

### Example: empty payload rejection

**Request:**

```bash
curl -X PATCH http://localhost:3001/v1/invoices/inv-001 \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-a" \
  -d '{}'
```

**Response:**

```http
HTTP/1.1 422 Unprocessable Entity
Content-Type: application/json

{
  "type": "https://liquifact.com/probs/validation-error",
  "title": "Validation Error",
  "status": 422,
  "detail": "No valid fields provided. Allowed fields: amount, customer, notes.",
  "code": "VALIDATION_ERROR",
  "fieldErrors": {
    "_root": "No valid fields provided. Allowed fields: amount, customer, notes."
  }
}
```

## Error Codes

| Code | Description | HTTP Status |
|------|-------------|-------------|
| `VALIDATION_ERROR` | PATCH body contains unrecognized or non-mutable fields | 422 |
| `VALIDATION_ERROR` | PATCH body is empty (no valid fields after filtering) | 422 |
| `LOCKED_FIELD` | Attempted to modify a field locked by the invoice's current status | 422 |
| `INVOICE_NOT_FOUND` | Invoice does not exist, is soft-deleted, or belongs to another tenant | 404 |
| `MISSING_TARGET_STATE` | `targetState` not provided on `/transition` | 400 |
| `MISSING_TRANSITION_REASON` | Reason required (terminal target, or `/reject`) but absent/blank | 400 |
| `TRANSITION_REASON_TOO_LONG` | Reason exceeds 1024 characters | 400 |
| `ALREADY_IN_TARGET_STATE` | Invoice is already in the requested state | 400 |
| `TERMINAL_STATE` | Invoice's current state does not permit further transitions | 400 |
| `INVALID_TRANSITION` | Requested transition is not in the allowed-transition table | 400 |
| `CANNOT_LINK_TO_ESCROW` | Invoice is not in `approved` state | 400 |
| `KYC_GATE_FAILED` | SME's KYC status does not permit the capital-moving `link-escrow` operation | 403 |
| `MISSING_SME_ID` | Authenticated principal has no `smeId` claim (required for the KYC gate) | 400 |

## Audit Trail

Every successful transition creates an immutable entry via `createAuditLog()` (`src/services/auditLog.js`), persisted to the append-only `audit_log_events` table:

```json
{
  "id": "AUDIT-1714132200000-abc123",
  "timestamp": "2026-07-24T10:30:00.000Z",
  "actor": "user-123",
  "action": "STATE_TRANSITION",
  "resourceType": "invoice",
  "resourceId": "inv-001",
  "changes": { "before": { "state": "pending" }, "after": { "state": "approved" } },
  "statusCode": 200,
  "ipAddress": "192.168.1.100",
  "userAgent": "Mozilla/5.0...",
  "metadata": {
    "reason": "Invoice verified",
    "transitionType": "pending_to_approved",
    "method": "POST",
    "path": "/api/invoices/inv-001/approve"
  }
}
```

## Capital Moving States Gating

Beyond the `pending`/`approved`/`linked_escrow`/`rejected`/`cancelled` lifecycle covered by this router, `CAPITAL_MOVING_STATES` (`src/services/invoiceStateMachine.js`) identifies funding-progress statuses that involve the reallocation of funds and therefore require KYC verification wherever they are reached:

* `funded`
* `settled`

`kycGatingMiddleware` (`src/middleware/kycGating.js`) blocks any request whose target state is in this set unless the caller is KYC-verified. This is used by the investor funding flow (`src/routes/invest.js`); it is distinct from the `requireKycForFunding` gate on `POST /api/invoices/:id/link-escrow` described above.

## Security Considerations

- **Tenant scoping**: all reads/writes are scoped by `invoice_id` **and** `tenant_id`; cross-tenant IDs return `404` rather than `403`, so tenant existence is never leaked.
- **Status is never client-overridable**: the request body's only meaningful input is `targetState` (or is implicit on the convenience endpoints); the persisted `status` always comes from the state machine's `executeTransition()` result.
- **KYC gate on capital movement**: `POST /:id/link-escrow` requires `requireKycForFunding` to pass before the invoice is resolved or any transition is attempted.
- **Actor resolution**: the acting principal is taken from `req.user.id`/`req.user.sub` (JWT), falling back to the request IP only when no authenticated user is present.
- **Reason sanitization**: control characters are stripped and the string is trimmed before being persisted to the audit log, mitigating log-injection via the `reason` field.

## Funded Invoice Overdue Signals (current in-memory API)

The marketplace endpoints in `src/routes/invoices.js` derive an overdue signal
from the invoice status and its UTC due date. The current date comes from
`todayAsIso()` in `src/utils/clock.js`.

- `overdue` (boolean) is `true` only when `status` is `funded` and `dueDate` is
  before today UTC. Settled and cancelled invoices are never overdue, and an
  invoice due today is not overdue.
- `daysOverdue` (number) is the number of whole UTC days past `dueDate` for an
  overdue invoice, and `0` otherwise.
- `GET /api/invoices?overdue=true|false` filters on that derived boolean.
  Invalid values return `400 VALIDATION_FAILED` with a parameter-specific
  `details.overdue` error.

Example invoice response fields on 2026-12-01 UTC:

```json
{
  "id": "INV_0003",
  "status": "funded",
  "dueDate": "2026-11-28",
  "fundedAmount": "42000",
  "overdue": true,
  "daysOverdue": 3
}
```

`GET /api/stats` reports `overdue` at the top level and per currency. Each
currency group also reports `overdueOutstanding`, the funded principal of its
overdue invoices as a decimal string. Currencies are never combined.

Example `GET /api/stats?currency=USDC` response fields on 2026-12-01 UTC:

```json
{
  "invoices": 3,
  "open": 1,
  "overdue": 1,
  "byStatus": { "open": 1, "funded": 1, "settled": 1, "cancelled": 0 },
  "byCurrency": {
    "USDC": {
      "invoices": 3,
      "faceValue": "79500",
      "funded": "72500",
      "outstanding": "42000",
      "overdue": 1,
      "overdueOutstanding": "42000",
      "weightedYieldBps": 726
    }
  }
}
```

## Testing

```bash
npm test tests/invoice.state.test.js
npm run test:coverage -- tests/invoice.state.test.js
npm run lint:new
```

`tests/invoice.state.test.js` exercises the full transition matrix (valid and invalid pairs), terminal-state rejection, reason validation/sanitization, audit-log emission, and the route layer (tenant isolation, cross-tenant 404s, KYC-gated `link-escrow`, and unexpected-error propagation).

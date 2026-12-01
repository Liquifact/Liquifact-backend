# Invoice State Machine

> **Source of truth:** `src/domain/invoice-state.js`
> **Enforcement points:** `src/data/store.js`, `src/data/memory-adapter.js`, `src/routes/invoices.js`, `src/routes/invoiceDocument.js`, and `src/routes/investors.js`

This document describes the central lifecycle state machine that governs every invoice in the LiquiFact backend. All legal transitions are defined in `TRANSITIONS` inside `src/domain/invoice-state.js`, and every store mutator enforces them via `assertTransition()`.

---

## Table of Contents

1. [States](#1-states)
2. [Transition Table](#2-transition-table)
3. [State Diagram](#3-state-diagram)
4. [Error Mapping](#4-error-mapping)
5. [Enforcement Points](#5-enforcement-points)

---

## 1. States

Four lifecycle states are defined in `STATUS` / `STATUSES` (`src/domain/invoice-state.js`):

| State | Value | Terminal (`isTerminal`) | Description |
|-------|-------|-------------------------|-------------|
| Open | `open` | No | Newly created or partially funded invoice accepting investor contributions and PDF uploads. |
| Funded | `funded` | No | Fully funded invoice (`fundedAmount >= amount`) awaiting settlement or cancellation. |
| Settled | `settled` | **Yes** | Repaid and settled invoice. No further transitions permitted. |
| Cancelled | `cancelled` | **Yes** | Cancelled invoice (zero expected coupon in investor portfolios). No further transitions permitted. |

Terminal states (`settled`, `cancelled`) have no outgoing transitions (`isTerminal(status) === true`).

---

## 2. Transition Table

Source: `TRANSITIONS` in `src/domain/invoice-state.js`.

| From ↓ \ Action → | `fund` | `upload_document` | `settle` | `cancel` |
|-------------------|--------|-------------------|----------|----------|
| `open` | `funded` *(or stays `open` if partial)* | `open` | — | `cancelled` |
| `funded` | — | — | `settled` | `cancelled` |
| `settled` | — | — | — | — |
| `cancelled` | — | — | — | — |

### Allowed transitions

```text
open   --[fund]-->            open (partial) | funded (full)
open   --[upload_document]--> open
open   --[cancel]-->          cancelled
funded --[settle]-->          settled
funded --[cancel]-->          cancelled

settled   --> (terminal — no outgoing transitions)
cancelled --> (terminal — no outgoing transitions)
```

### Rules

1. **Single source of truth:** All transitions are declared in `TRANSITIONS` (`src/domain/invoice-state.js`).
2. **No reversals:** Once an invoice leaves `open` it never returns to `open`.
3. **No skipping funding:** `open --[settle]--> settled` is rejected; an invoice must reach `funded` before it can be settled.
4. **Terminal states are sinks:** `settled` and `cancelled` reject all actions (`fund`, `upload_document`, `settle`, `cancel`).
5. **Partial funding stays open:** Calling `fund` on an `open` invoice records the contribution and keeps status `open` until `fundedAmountMinor >= amountMinor`, at which point status moves to `funded`.

---

## 3. State Diagram

```mermaid
stateDiagram-v2
    [*] --> open

    open --> open            : fund (partial)
    open --> open            : upload_document
    open --> funded          : fund (full)
    open --> cancelled       : cancel

    funded --> settled       : settle
    funded --> cancelled     : cancel

    settled --> [*]
    cancelled --> [*]
```

---

## 4. Error Mapping

`assertTransition(from, action)` throws `InvalidStateTransitionError` (a subclass of `ApiError`) whenever `canTransition(from, action)` is `false`.

| Property | Value |
|----------|-------|
| Class | `InvalidStateTransitionError` (extends `ApiError`) |
| HTTP Status | `409` |
| Error Code | `INVALID_STATE_TRANSITION` |
| `from` | Current invoice status |
| `action` | Attempted action |

Because `InvalidStateTransitionError` extends `ApiError`, any uncaught transition error automatically serializes to an RFC 7807 `application/problem+json` `409` response with `code: "INVALID_STATE_TRANSITION"`.

---

## 5. Enforcement Points

| Layer | File | Usage |
|-------|------|-------|
| Domain state machine | `src/domain/invoice-state.js` | Defines `STATUS`, `STATUSES`, `ACTION`, `ACTIONS`, `TRANSITIONS`, `InvalidStateTransitionError`, `isValidStatus`, `canTransition`, `assertTransition`, `isTerminal`, `allowedActions` |
| Store facade | `src/data/store.js` | `fund()`, `settle()`, and `cancel()` call `assertTransition()` before delegating to the active adapter |
| Storage adapters | `src/data/memory-adapter.js` (inherited by `src/data/json-file-adapter.js`) | `fundInvoice()`, `settleInvoice()`, and `cancelInvoice()` call `assertTransition()` and assign the table's target status |
| Invoice routes | `src/routes/invoices.js` | Uses `canTransition()` for `/quote`, `/fund`, `/settle`, `/cancel` while preserving existing HTTP responses and error codes |
| Document routes | `src/routes/invoiceDocument.js` | Uses `canTransition(invoice.status, ACTION.UPLOAD_DOCUMENT)` for `POST /api/invoices/:id/document` |
| Investor portfolio | `src/routes/investors.js` | Imports `STATUSES` and `STATUS.CANCELLED` for status filtering and cancelled-invoice coupon handling |

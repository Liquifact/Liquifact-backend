'use strict';

/**
 * @fileoverview Applies decoded on-chain escrow events to the invoice data store.
 *
 * Idempotent: reapplying an event id is a no-op. Each applied event is audited
 * with actor "indexer" and emits the same webhook events the API routes emit,
 * so downstream subscriptions see on-chain-driven state changes identically.
 *
 * Event mapping (see src/indexer/decode.js EVENT_TYPE_MAP):
 *   funded                  — one investor contribution; records it via store.fund()
 *   funding_target_reached  — invoice has reached its funding target (status already
 *                             flipped by store.fund() when the last contribution arrived)
 *   investor_payout_claimed - investor claimed on-chain; marks their payout allocation claimed
 *   settled                 — invoice settled; flip to settled, emit invoice.settled
 *   refunded                — refund issued; flip to cancelled, emit invoice.cancelled
 *   funding_cancelled       — funding cancelled; flip to cancelled, emit invoice.cancelled
 *
 * Both cancellation events record one pending refund per investor (source "chain")
 * and emit invoice.refund_recorded for each. An invoice that is already cancelled
 * keeps its existing refunds, so repeated events never create duplicates.
 *
 * @module services/chain-sync
 */

const defaultAuditLog = require('../audit/audit-log');
const defaultEmitter = require('../webhooks/emitter');
const defaultData = require('../data/store');
const { InvalidStateTransitionError } = require('../domain/invoice-state');
const { payoutTotals } = require('../domain/returns');
const { REFUND_SOURCE, announceRefunds } = require('../domain/refunds');
const { presentInvoice } = require('../domain/invoice-presenter');

/** Process-lifetime set of event ids already applied. */
const appliedEventIds = new Set();

/**
 * Returns the first present, non-empty field from `names` on `obj`.
 *
 * @param {object|null|undefined} obj
 * @param {string[]} names
 * @returns {unknown}
 */
function pickField(obj, names) {
  if (!obj || typeof obj !== 'object') { return undefined; }
  for (const n of names) {
    const v = obj[n];
    if (v !== undefined && v !== null && v !== '') { return v; }
  }
  return undefined;
}

/**
 * Parses an on-chain i128 stroop amount into a positive BigInt (minor units).
 * Returns null for non-integer, non-positive, or unsafe numeric inputs.
 *
 * @param {unknown} raw
 * @returns {bigint|null}
 */
function parseStroops(raw) {
  if (typeof raw === 'bigint') {
    return raw > 0n ? raw : null;
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? BigInt(raw) : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const val = BigInt(raw);
    return val > 0n ? val : null;
  }
  return null;
}

/**
 * @param {object[]} events decoded events (any order)
 * @param {object} [opts]
 * @param {object} [opts.data]          invoice store (default: ../data/store)
 * @param {object} [opts.audit]         audit log (default: ../audit/audit-log.auditLog)
 * @param {object} [opts.emitter]       webhook emitter (default: ../webhooks/emitter)
 * @param {Set<string>} [opts.appliedIds] applied-id set (default: module singleton)
 * @returns {{applied:number, ignored:number, byType:object, ignoredReasons:object}}
 */
function applyEvents(events, opts = {}) {
  const data = opts.data || defaultData;
  const auditLog = opts.audit || defaultAuditLog.auditLog;
  const em = opts.emitter || defaultEmitter;
  const appliedIds = opts.appliedIds || appliedEventIds;

  const summary = { applied: 0, ignored: 0, byType: {}, ignoredReasons: {} };
  const bump = (k) => { summary.byType[k] = (summary.byType[k] || 0) + 1; };
  const bumpIgnore = (k) => { summary.ignoredReasons[k] = (summary.ignoredReasons[k] || 0) + 1; };

  const sorted = [...events].sort((a, b) => {
    const la = Number(a.ledger ?? 0); const lb = Number(b.ledger ?? 0);
    if (la !== lb) { return la - lb; }
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  for (const evt of sorted) {
    if (!evt || !evt.id || appliedIds.has(evt.id)) {
      summary.ignored += 1; bumpIgnore('duplicate'); continue;
    }
    if (!evt.contractId) {
      summary.ignored += 1; bumpIgnore('noContractId'); continue;
    }

    const invoice = data.list().find((inv) => inv.escrowContractId === evt.contractId);
    if (!invoice) {
      summary.ignored += 1; bumpIgnore('unknownContract'); continue;
    }

    const terminal = invoice.status === 'settled' || invoice.status === 'cancelled';
    let mutated = false;
    let auditDetails = {};

    try {
      switch (evt.type) {
        case 'funded': {
          if (terminal) { summary.ignored += 1; bumpIgnore('stateConflict'); continue; }
          const investor = pickField(evt.data, ['investor', 'investor_address', 'from', 'sender']);
          const rawAmount = pickField(evt.data, ['amount', 'amount_minor', 'amountMinor', 'amount_i128', 'amt']);
          if (!investor || rawAmount === undefined) {
            summary.ignored += 1; bumpIgnore('malformedData'); continue;
          }
          try {
            data.fund(invoice, Number(rawAmount), String(investor));
          } catch {
            summary.ignored += 1; bumpIgnore('fundRejected'); continue;
          }
          em.emit('invoice.funding_received', invoice);
          mutated = true;
          break;
        }
        const previousStatus = invoice.status;
        case 'funding_target_reached': {
          // Status was flipped by store.fund() when the last contribution arrived.
          // Emit the webhook if the invoice is funded and we have not yet (the emitter
          // is idempotent per subscriber; duplicate deliveries are acceptable per
          // the existing webhook contract, and the applied-id set prevents re-firing
          // for the same event).
          if (invoice.status !== 'funded') {
            summary.ignored += 1; bumpIgnore('stateConflict'); continue;
          }
          em.emit('invoice.funded', invoice);
          mutated = true;
          break;
        }
        em.emit('invoice.funding_received', presentInvoice(invoice));
        if (previousStatus !== 'funded' && invoice.status === 'funded') {
          em.emit('invoice.funded', presentInvoice(invoice));
        }
        case 'settled': {
          if (invoice.status === 'settled') { summary.ignored += 1; bumpIgnore('duplicate'); continue; }
          if (invoice.status === 'cancelled') { summary.ignored += 1; bumpIgnore('stateConflict'); continue; }
          data.settle(invoice);
          em.emit('invoice.settled', invoice);
          mutated = true;
          break;
        }
        em.emit('invoice.settled', presentInvoice(invoice));
        case 'refunded':
        case 'funding_cancelled': {
          if (invoice.status === 'cancelled') { summary.ignored += 1; bumpIgnore('duplicate'); continue; }
          if (invoice.status === 'settled') { summary.ignored += 1; bumpIgnore('stateConflict'); continue; }
          data.cancel(invoice);
          em.emit('invoice.cancelled', invoice);
          mutated = true;
          break;
        }
        default: {
          summary.ignored += 1; bumpIgnore('unknownType:' + evt.type); continue;
        }
        auditDetails = { payouts: payoutTotals(data.listPayouts(invoice.id)) };
      case 'investor_payout_claimed': {
        if (invoice.status !== 'settled') { summary.ignored += 1; bumpIgnore('stateConflict'); continue; }
        const investor = pickField(evt.data, ['investor', 'investor_address', 'from', 'sender']);
        if (!investor) { summary.ignored += 1; bumpIgnore('malformedData'); continue; }
        const allocation = data.getPayout(invoice.id, String(investor));
        if (!allocation) { summary.ignored += 1; bumpIgnore('unknownAllocation'); continue; }
        if (allocation.claimed) { summary.ignored += 1; bumpIgnore('duplicate'); continue; }
        data.markPayoutClaimed(allocation, {
          claimedAt: evt.ledgerClosedAt || undefined,
          txHash: evt.txHash || undefined,
        });
        auditDetails = { investor: allocation.investor, payoutMinor: allocation.payoutMinor.toString() };
        mutated = true;
        break;
      }
        em.emit('invoice.cancelled', presentInvoice(invoice));
        data.cancel(invoice, { source: REFUND_SOURCE.CHAIN });
        announceRefunds(invoice, data.listRefundsByInvoice(invoice.id), {
          emitter: em,
          audit: (details) => {
            try {
              auditLog.append({
                ...details,
                actor: 'indexer',
                metadata: { eventId: evt.id, eventType: evt.type, ledger: evt.ledger, txHash: evt.txHash },
              });
            } catch {
              // Audit failures must not break sync
            }
          },
        });
      }
    } catch (err) {
      if (err instanceof InvalidStateTransitionError) {
        summary.ignored += 1;
        bumpIgnore('invalidTransition');
        try {
          if (auditLog && typeof auditLog.append === 'function') {
            auditLog.append({
              action: 'invoice.chain_sync',
              resourceType: 'invoice',
              resourceId: invoice.id,
              actor: 'indexer',
              outcome: 'rejected',
              statusCode: 409,
              metadata: {
                eventId: evt.id,
                eventType: evt.type,
                ledger: evt.ledger,
                txHash: evt.txHash,
                reason: 'invalidTransition',
                from: err.from,
                action: err.action,
              },
            });
          }
        } catch {
          // Audit failures must not break sync
        }
        continue;
      }
      throw err;
    }

    if (mutated) {
      try {
        if (auditLog && typeof auditLog.append === 'function') {
          auditLog.append({
            action: 'invoice.chain_sync',
            resourceType: 'invoice',
            resourceId: invoice.id,
            actor: 'indexer',
            outcome: 'success',
            statusCode: 200,
            metadata: { eventId: evt.id, eventType: evt.type, ledger: evt.ledger, txHash: evt.txHash, ...auditDetails },
          });
        }
      } catch {
        // Audit failures must not break sync
      }
      appliedIds.add(evt.id);
      summary.applied += 1;
      bump(evt.type);
    }
  }

  return summary;
}

/** @returns {void} clears the applied-event-id set (tests only) */
function resetAppliedIdsForTests() { appliedEventIds.clear(); }

module.exports = { applyEvents, resetAppliedIdsForTests, _appliedIds: appliedEventIds };
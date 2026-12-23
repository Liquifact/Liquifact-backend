'use strict';

/**
 * Investor refund vocabulary and helpers shared by the API routes and the
 * on-chain event sync, so both paths announce refunds identically.
 *
 * @module domain/refunds
 */

const REFUND_STATUS = Object.freeze({
  PENDING: 'pending',
  COMPLETED: 'completed',
});

const REFUND_SOURCE = Object.freeze({
  API: 'api',
  CHAIN: 'chain',
});

const REFUND_RECORDED_EVENT = 'invoice.refund_recorded';

/**
 * Public, JSON-safe representation of a refund record.
 *
 * @param {object} refund stored refund record
 * @returns {object} refund as returned by the API, webhooks and audit log
 */
function presentRefund(refund) {
  return {
    id: refund.id,
    invoiceId: refund.invoiceId,
    investor: refund.investor,
    amount: refund.amount,
    status: refund.status,
    source: refund.source,
    createdAt: refund.createdAt,
    completedAt: refund.completedAt,
  };
}

/**
 * Audits and emits `invoice.refund_recorded` once per newly recorded refund.
 *
 * The event payload is the invoice with the refund attached, so webhook
 * subscribers keep receiving the usual `data.invoice` envelope.
 *
 * @param {object} invoice invoice representation to publish
 * @param {object[]} refunds refund records created by the cancellation
 * @param {object} deps
 * @param {{ emit: Function }} deps.emitter webhook emitter
 * @param {(details: object) => void} deps.audit records one audit entry
 * @returns {void}
 */
function announceRefunds(invoice, refunds, { emitter, audit }) {
  for (const record of refunds) {
    const refund = presentRefund(record);
    audit({
      action: 'invoice.refund.record',
      resourceType: 'invoice',
      resourceId: refund.invoiceId,
      outcome: 'success',
      statusCode: 200,
      before: null,
      after: refund,
    });
    emitter.emit(REFUND_RECORDED_EVENT, { ...invoice, refund });
  }
}

module.exports = {
  REFUND_STATUS,
  REFUND_SOURCE,
  REFUND_RECORDED_EVENT,
  presentRefund,
  announceRefunds,
};

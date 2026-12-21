'use strict';

/**
 * Data store facade.
 * Delegates storage operations to the active repository adapter (MemoryAdapter or JsonFileAdapter).
 */

const { getAdapter, setAdapter, resetAdapter } = require('./adapter-registry');
const {
  ACTION,
  assertTransition,
  InvalidStateTransitionError,
} = require('../domain/invoice-state');
const {
  STATUSES,
  DuplicateInvoiceError,
  normalizeIdentity,
  compositeKey,
  exactKey,
  fuzzyKey,
  isValidInvoiceId,
  generateInvoiceId,
  minorOf,
  remaining,
} = require('./memory-adapter');

function list() {
  return getAdapter().listInvoices();
}

function get(id) {
  return getAdapter().getInvoice(id);
}

function create(invoice) {
  return getAdapter().createInvoice(invoice);
}

function fund(invoice, amount, investor) {
  assertTransition(invoice?.status, ACTION.FUND);
  return getAdapter().fundInvoice(invoice, amount, investor);
}

function settle(invoice) {
  assertTransition(invoice?.status, ACTION.SETTLE);
  return getAdapter().settleInvoice(invoice);
}

function cancel(invoice, options) {
  assertTransition(invoice?.status, ACTION.CANCEL);
  return getAdapter().cancelInvoice(invoice, options);
}

function listRefundsByInvoice(invoiceId) {
  return getAdapter().listRefundsByInvoice(invoiceId);
}

function getRefund(invoiceId, refundId) {
  return getAdapter().getRefund(invoiceId, refundId);
}

function completeRefund(invoiceId, refundId) {
  return getAdapter().completeRefund(invoiceId, refundId);
}

function linkEscrow(invoice, contractId) {
  return getAdapter().linkEscrow(invoice, contractId);
}

function findExactDuplicate(invoice) {
  return getAdapter().findExactDuplicate(invoice);
}

function findPossibleDuplicate(invoice) {
  return getAdapter().findPossibleDuplicate(invoice);
}

function reset() {
  getAdapter().reset();
}

function flush() {
  return getAdapter().flush();
}

module.exports = {
  STATUSES,
  normalizeIdentity,
  compositeKey,
  exactKey,
  fuzzyKey,
  isValidInvoiceId,
  generateInvoiceId,
  DuplicateInvoiceError,
  InvalidStateTransitionError,
  list,
  get,
  findExactDuplicate,
  findPossibleDuplicate,
  create,
  fund,
  remaining,
  minorOf,
  settle,
  cancel,
  listRefundsByInvoice,
  getRefund,
  completeRefund,
  linkEscrow,
  reset,
  flush,
  getAdapter,
  setAdapter,
  resetAdapter,
};

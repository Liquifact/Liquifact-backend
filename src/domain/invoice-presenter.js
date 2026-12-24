'use strict';

const store = require('../data/store');
const { formatAmount } = require('../lib/money');

/**
 * Builds the public invoice representation used in API responses and webhooks.
 *
 * @param {object|null|undefined} invoice invoice record
 * @returns {object|null|undefined} presented invoice
 */
function presentInvoice(invoice) {
  if (!invoice) {
    return invoice;
  }
  return {
    ...invoice,
    version: invoice.version || 0,
    remainingCapacity: formatAmount(store.remaining(invoice)),
    decimals: 7,
  };
}

module.exports = { presentInvoice };

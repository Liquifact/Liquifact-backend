'use strict';

/**
 * Overdue helpers for the invoice marketplace.
 *
 * Only funded invoices can be overdue: settled and cancelled invoices are
 * terminal states, and open invoices are not yet carrying outstanding investor
 * principal. Dates are compared as UTC calendar days.
 */

const { STATUS } = require('./invoice-state');
const { daysBetween } = require('./returns');
const { todayAsIso } = require('../utils/clock');

/**
 * Returns the number of whole UTC days a funded invoice is past its due date.
 *
 * @param {object} invoice invoice record
 * @param {string} [today] current UTC date in YYYY-MM-DD format
 * @returns {number} days overdue, or 0 when not overdue
 */
function daysOverdue(invoice, today = todayAsIso()) {
  if (!invoice || invoice.status !== STATUS.FUNDED || typeof invoice.dueDate !== 'string') {
    return 0;
  }
  const days = daysBetween(invoice.dueDate, today);
  return Number.isFinite(days) && days > 0 ? days : 0;
}

module.exports = { daysOverdue };

'use strict';

/**
 * @fileoverview Maturity sweep: flags funded invoices that passed their due
 * date without being settled and notifies webhook subscribers once per invoice.
 *
 * @module services/maturity
 */

const config = require('../config');
const store = require('../data/store');
const { STATUS } = require('../domain/invoice-state');
const { daysToMaturity } = require('../domain/returns');
const { auditLog } = require('../audit/audit-log');
const { maturityOverdueAlertsTotal } = require('../metrics/registry');
const emitter = require('../webhooks/emitter');
const logger = require('../logger');

const OVERDUE_EVENT = 'invoice.overdue';

let inFlight = false;

/** Thrown when a sweep is requested while another one is still running. */
class MaturityBusyError extends Error {
  constructor() {
    super('A maturity sweep is already in progress');
    this.name = 'MaturityBusyError';
    this.code = 'MATURITY_BUSY';
  }
}

/**
 * Selects funded, not yet notified invoices more than `graceDays` past due.
 *
 * @param {object[]} invoices invoices to inspect
 * @param {number} graceDays whole days tolerated after the due date
 * @returns {Array<{ invoice: object, daysOverdue: number }>} overdue invoices
 */
function findOverdue(invoices, graceDays) {
  return invoices
    .filter((invoice) => invoice.status === STATUS.FUNDED && !invoice.overdueNotifiedAt)
    .map((invoice) => ({ invoice, daysOverdue: -daysToMaturity(invoice.dueDate) }))
    .filter(({ daysOverdue }) => daysOverdue > graceDays);
}

/**
 * Appends the audit entry for one alert. The alert is already recorded at this
 * point, so an audit failure is logged instead of aborting the sweep.
 *
 * @param {object} invoice alerted invoice
 * @param {number} daysOverdue whole days past the due date
 * @returns {void}
 */
function auditAlert(invoice, daysOverdue) {
  try {
    auditLog.append({
      action: OVERDUE_EVENT,
      resourceType: 'invoice',
      resourceId: invoice.id,
      actor: 'maturity-sweep',
      outcome: 'success',
      statusCode: 200,
      metadata: { dueDate: invoice.dueDate, daysOverdue, overdueNotifiedAt: invoice.overdueNotifiedAt },
    });
  } catch (err) {
    logger.error('Failed to audit overdue alert', { err: err?.message ?? String(err), invoiceId: invoice.id });
  }
}

/**
 * Runs one maturity sweep. `overdueNotifiedAt` is flushed to storage before any
 * event is emitted, so a restart cannot repeat an alert; if the flush fails the
 * marks are rolled back and nothing is emitted, so the next run retries.
 *
 * @param {{ graceDays?: number }} [options] overrides `config.graceDays`
 * @returns {Promise<{ checkedAt: string, graceDays: number, scanned: number, alerts: number, alertedInvoiceIds: string[] }>} summary
 * @throws {MaturityBusyError} when a sweep is already in progress
 */
async function runMaturitySweep({ graceDays = config.graceDays } = {}) {
  if (inFlight) {
    throw new MaturityBusyError();
  }
  inFlight = true;
  try {
    const checkedAt = new Date().toISOString();
    const invoices = store.list();
    const scanned = invoices.length;
    const overdue = findOverdue(invoices, graceDays);

    if (overdue.length > 0) {
      try {
        overdue.forEach(({ invoice }) => store.setOverdueNotifiedAt(invoice, checkedAt));
        await store.flush();
      } catch (err) {
        // Storage still holds the unmarked invoices, so only memory needs undoing.
        overdue.forEach(({ invoice }) => { invoice.overdueNotifiedAt = null; });
        throw err;
      }
    }

    for (const { invoice, daysOverdue } of overdue) {
      emitter.emit(OVERDUE_EVENT, { ...invoice, daysOverdue });
      maturityOverdueAlertsTotal.inc();
      auditAlert(invoice, daysOverdue);
    }

    return {
      checkedAt,
      graceDays,
      scanned,
      alerts: overdue.length,
      alertedInvoiceIds: overdue.map(({ invoice }) => invoice.id),
    };
  } finally {
    inFlight = false;
  }
}

module.exports = { runMaturitySweep, MaturityBusyError, OVERDUE_EVENT };

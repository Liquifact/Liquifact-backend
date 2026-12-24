'use strict';

/**
 * SME store module.
 * Delegates to the active storage repository adapter.
 */

const { getAdapter } = require('./adapter-registry');

/**
 * Creates an SME record and atomically enforces its natural-key uniqueness.
 *
 * @param {object} input Validated SME fields.
 * @returns {object} Detached copy of the created SME record.
 * @throws {Error} When a country/registration number or Stellar address exists.
 */
function createSme(input) {
  return getAdapter().createSme(input);
}

/**
 * Looks up an SME by its identifier.
 *
 * @param {string} id SME identifier.
 * @returns {object|null} Detached SME record, or null when absent.
 */
function getSme(id) {
  return getAdapter().getSme(id);
}

/**
 * Records an allowed review decision on an SME.
 *
 * @param {string} id SME identifier.
 * @param {string} status New SME status.
 * @param {{decision: string, note: string, reviewedAt: string}} reviewEntry Review event.
 * @returns {object|null} Detached updated SME record, or null when absent.
 */
function updateSmeReview(id, status, reviewEntry) {
  return getAdapter().updateSmeReview(id, status, reviewEntry);
}

/**
 * Lists stored SMEs with optional status filtering and cursor-based pagination.
 *
 * @param {object} [params]
 * @param {string} [params.status] Status filter.
 * @param {number} [params.limit=50] Maximum records to return (1-100).
 * @param {string} [params.after] Cursor SME id to start after.
 * @param {string} [params.cursor] Alias for after.
 * @returns {{ data: object[], nextCursor: string|null }} Detached copies of SME records.
 */
function listSmes(params) {
  return getAdapter().listSmes(params);
}

/**
 * Clears all SME records in the active adapter.
 *
 * @returns {void}
 */
function resetSmes() {
  getAdapter().resetSmes();
}

module.exports = { createSme, getSme, listSmes, updateSmeReview, resetSmes };

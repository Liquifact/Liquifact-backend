'use strict';

/**
 * Central invoice lifecycle state machine.
 *
 * Single source of truth for invoice statuses, allowed transitions,
 * terminal-state detection, and typed transition errors.
 *
 * @module domain/invoice-state
 */

const { ApiError, ERROR_CATALOG } = require('../errors');

const STATUS = Object.freeze({
  OPEN: 'open',
  FUNDED: 'funded',
  SETTLED: 'settled',
  CANCELLED: 'cancelled',
});

const STATUSES = Object.freeze(Object.values(STATUS));

const ACTION = Object.freeze({
  FUND: 'fund',
  SETTLE: 'settle',
  CANCEL: 'cancel',
  UPLOAD_DOCUMENT: 'upload_document',
});

const ACTIONS = Object.freeze(Object.values(ACTION));

/**
 * Authoritative transition table mapping `status -> { action -> targetStatus }`.
 *
 * Notes:
 * - `open -> fund`: partial contributions keep the invoice `open`; reaching face
 *   value transitions the invoice to `funded`.
 * - `open -> upload_document`: attaches or replaces the invoice PDF while staying `open`.
 * - `settled` and `cancelled` are terminal states with no outgoing transitions.
 */
const TRANSITIONS = Object.freeze({
  [STATUS.OPEN]: Object.freeze({
    [ACTION.FUND]: STATUS.FUNDED,
    [ACTION.UPLOAD_DOCUMENT]: STATUS.OPEN,
    [ACTION.CANCEL]: STATUS.CANCELLED,
  }),
  [STATUS.FUNDED]: Object.freeze({
    [ACTION.SETTLE]: STATUS.SETTLED,
    [ACTION.CANCEL]: STATUS.CANCELLED,
  }),
  [STATUS.SETTLED]: Object.freeze({}),
  [STATUS.CANCELLED]: Object.freeze({}),
});

/**
 * Typed error thrown when an illegal invoice state transition is attempted.
 * Extends ApiError so it maps directly to HTTP 409 INVALID_STATE_TRANSITION.
 */
class InvalidStateTransitionError extends ApiError {
  /**
   * @param {string} from current invoice status
   * @param {string} action attempted transition action
   * @param {string} [detail] optional human-readable detail message
   */
  constructor(from, action, detail) {
    const entry = ERROR_CATALOG.INVALID_STATE_TRANSITION;
    const message = detail || `Cannot perform '${action}' on an invoice with status '${from}'`;
    super(entry.status, 'INVALID_STATE_TRANSITION', entry.title, { detail: message });
    this.name = 'InvalidStateTransitionError';
    this.message = message;
    this.from = from;
    this.action = action;
  }
}

/**
 * Returns whether `status` is a recognized invoice status.
 *
 * @param {unknown} status candidate status
 * @returns {boolean}
 */
function isValidStatus(status) {
  return typeof status === 'string' && Object.prototype.hasOwnProperty.call(TRANSITIONS, status);
}

/**
 * Returns whether `action` is allowed from status `from`.
 *
 * @param {string} from current invoice status
 * @param {string} action transition action
 * @returns {boolean}
 */
function canTransition(from, action) {
  if (!isValidStatus(from) || typeof action !== 'string') {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(TRANSITIONS[from], action);
}

/**
 * Asserts that `action` is allowed from status `from` and returns the target status.
 * Throws InvalidStateTransitionError (HTTP 409, code INVALID_STATE_TRANSITION) otherwise.
 *
 * @param {string} from current invoice status
 * @param {string} action transition action
 * @param {string} [detail] optional custom detail message
 * @returns {string} target status defined by the transition table
 */
function assertTransition(from, action, detail) {
  if (!canTransition(from, action)) {
    throw new InvalidStateTransitionError(from, action, detail);
  }
  return TRANSITIONS[from][action];
}

/**
 * Returns true if `status` is a known terminal status (no outgoing transitions).
 *
 * @param {string} status invoice status
 * @returns {boolean}
 */
function isTerminal(status) {
  if (!isValidStatus(status)) {
    return false;
  }
  return Object.keys(TRANSITIONS[status]).length === 0;
}

/**
 * Returns the list of allowed actions from a given status.
 *
 * @param {string} status invoice status
 * @returns {readonly string[]}
 */
function allowedActions(status) {
  if (!isValidStatus(status)) {
    return Object.freeze([]);
  }
  return Object.freeze(Object.keys(TRANSITIONS[status]));
}

module.exports = {
  STATUS,
  STATUSES,
  ACTION,
  ACTIONS,
  TRANSITIONS,
  InvalidStateTransitionError,
  isValidStatus,
  canTransition,
  assertTransition,
  isTerminal,
  allowedActions,
};

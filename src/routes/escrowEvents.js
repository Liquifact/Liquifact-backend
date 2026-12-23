'use strict';

/**
 * @fileoverview GET /api/escrow/events — query decoded escrow contract events.
 *
 * Supports filtering by type, investor address, originating contract id,
 * invoiceId, and fromLedger; cursor-based pagination via `limit` and `after`
 * parameters.
 *
 * @module routes/escrowEvents
 */

const { Router } = require('express');
const { StrKey } = require('@stellar/stellar-sdk');
const { defaultStore } = require('../indexer/defaultEventStore');
const { decodeEvent, EVENT_TYPES } = require('../indexer/decode');
const { defaultQuarantine, toRawEvent } = require('../indexer/quarantine');
const chainSync = require('../services/chain-sync');
const { requireAdminToken } = require('../middleware/require-admin-token');
const { badRequest, notFound } = require('../errors');

const router = Router();
const STRICT_UINT = /^\d+$/;
const INVOICE_ID_RE = /^[A-Za-z0-9_]{1,32}$/;

/**
 * Parses a single query parameter as a strict non-negative safe integer.
 * Rejects repeated params (arrays), empty strings, signs, decimals, scientific
 * notation, and trailing characters.
 *
 * @param {unknown} raw raw query value from `req.query`
 * @returns {number | null} parsed integer, or `null` when invalid
 */
function parseStrictNonNegativeInt(raw) {
  if (typeof raw !== 'string' || !STRICT_UINT.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * @swagger
 * /api/escrow/events:
 *   get:
 *     summary: List decoded escrow contract events
 *     description: >
 *       Returns decoded Soroban escrow contract events stored by the indexer.
 *       Supports filtering by type, investor address, contractId, invoiceId,
 *       and fromLedger. Uses cursor-based pagination.
 *     tags:
 *       - Escrow
 *     parameters:
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *         description: Filter events by decoded event type; allowed values are listed in the OpenAPI document.
 *       - in: query
 *         name: investor
 *         schema:
 *           type: string
 *         description: Filter events by investor Stellar address (G...).
 *       - in: query
 *         name: contractId
 *         schema:
 *           type: string
 *         description: Filter events by originating escrow contract id (C...).
 *       - in: query
 *         name: invoiceId
 *         schema:
 *           type: string
 *           pattern: '^[A-Za-z0-9_]{1,32}$'
 *         description: Filter events by invoice id (1–32 alphanumeric/underscore characters).
 *       - in: query
 *         name: fromLedger
 *         schema:
 *           type: integer
 *           minimum: 0
 *         description: Include only events at or after this ledger sequence.
 *       - in: query
 *         name: toLedger
 *         schema:
 *           type: integer
 *           minimum: 0
 *         description: Include only events at or before this ledger sequence.
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 200
 *           default: 50
 *         description: Maximum number of events to return (1–200).
 *       - in: query
 *         name: after
 *         schema:
 *           type: string
 *         description: Return events after this event id (cursor-based pagination).
 *     responses:
 *       200:
 *         description: Paginated list of decoded escrow events.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EscrowEventListResponse'
 *       400:
 *         description: Invalid query parameter.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Problem'
 */
router.get('/', (req, res) => {
  const { type, investor, after } = req.query;

  if (req.query.contractId !== undefined && typeof req.query.contractId !== 'string') {
    throw badRequest('VALIDATION_FAILED', '`contractId` must be a single string.');
  }
  const contractId =
    typeof req.query.contractId === 'string' && req.query.contractId.trim()
      ? req.query.contractId.trim()
      : undefined;

  if (contractId !== undefined && !StrKey.isValidContract(contractId)) {
    throw badRequest('VALIDATION_FAILED', '`contractId` must be a valid Stellar contract address (C...).');
  }

  if (after !== undefined && typeof after !== 'string') {
    throw badRequest('VALIDATION_FAILED', '`after` must be a single string.');
  }

  if (type !== undefined && (typeof type !== 'string' || !EVENT_TYPES.includes(type))) {
    throw badRequest('VALIDATION_FAILED', `\`type\` must be one of: ${EVENT_TYPES.join(', ')}.`);
  }

  if (investor !== undefined && (typeof investor !== 'string' || !StrKey.isValidEd25519PublicKey(investor))) {
    throw badRequest('INVALID_INVESTOR_ADDRESS');
  }

  // Validate invoiceId
  if (req.query.invoiceId !== undefined && typeof req.query.invoiceId !== 'string') {
    throw badRequest('VALIDATION_FAILED', '`invoiceId` must be a single string.');
  }
  const invoiceId =
    typeof req.query.invoiceId === 'string' && req.query.invoiceId.trim()
      ? req.query.invoiceId.trim()
      : undefined;
  if (invoiceId !== undefined && !INVOICE_ID_RE.test(invoiceId)) {
    throw badRequest('VALIDATION_FAILED', '`invoiceId` must match ^[A-Za-z0-9_]{1,32}$.');
  }

  // Validate limit (strict integer 1-200)
  const rawLimit = req.query.limit;
  let limit = 50;
  if (rawLimit !== undefined) {
    const parsed = parseStrictNonNegativeInt(rawLimit);
    if (parsed === null || parsed < 1 || parsed > 200) {
      throw badRequest('INVALID_LIMIT', '`limit` must be an integer between 1 and 200.');
    }
    limit = parsed;
  }

  // Validate fromLedger (strict non-negative integer)
  let fromLedger;
  if (req.query.fromLedger !== undefined) {
    const parsed = parseStrictNonNegativeInt(req.query.fromLedger);
    if (parsed === null) {
      throw badRequest('VALIDATION_FAILED', '`fromLedger` must be a non-negative integer.');
    }
    fromLedger = parsed;
  }

  // Validate toLedger (strict non-negative integer)
  let toLedger;
  if (req.query.toLedger !== undefined) {
    const parsed = parseStrictNonNegativeInt(req.query.toLedger);
    if (parsed === null) {
      throw badRequest('VALIDATION_FAILED', '`toLedger` must be a non-negative integer.');
    }
    toLedger = parsed;
  }

  // Reject inverted range (toLedger < fromLedger)
  if (fromLedger !== undefined && toLedger !== undefined && toLedger < fromLedger) {
    throw badRequest('VALIDATION_FAILED', '`toLedger` must be greater than or equal to `fromLedger`.');
  }

  const result = defaultStore.query({
    type,
    investor,
    contractId,
    invoiceId,
    fromLedger,
    toLedger,
    limit,
    after,
  });

  if (result.error) {
    throw badRequest('INVALID_CURSOR', result.error);
  }

  return res.json(result);
});

router.get('/quarantine', requireAdminToken, (req, res) => {
  const { after } = req.query;

  if (after !== undefined && typeof after !== 'string') {
    throw badRequest('VALIDATION_FAILED', '`after` must be a single string.');
  }

  const rawLimit = req.query.limit;
  let limit = 50;
  if (rawLimit !== undefined) {
    const parsed = parseStrictNonNegativeInt(rawLimit);
    if (parsed === null || parsed < 1 || parsed > 200) {
      return res.status(400).json({
        type: 'https://liquifact.io/problems/validation-error',
        title: 'Validation Error',
        status: 400,
        detail: '`limit` must be an integer between 1 and 200.',
      });
    }
    limit = parsed;
  }

  const result = defaultQuarantine.list({ limit, after });
  if (result.error) {
    return res.status(400).json({
      type: 'https://liquifact.io/problems/invalid-cursor',
      title: 'Invalid Cursor',
      status: 400,
      code: 'INVALID_CURSOR',
      detail: result.error,
    });
  }

  return res.json(result);
});

router.post('/quarantine/:id/retry', requireAdminToken, (req, res) => {
  const { id } = req.params;
  const entry = defaultQuarantine.get(id);
  if (!entry) {
    throw notFound('NOT_FOUND', `Quarantined event "${id}" not found`);
  }

  let decoded;
  try {
    const rawEvent = toRawEvent(entry);
    decoded = decodeEvent(rawEvent, entry.contractId || undefined);
  } catch (err) {
    return res.status(422).type('application/problem+json').json({
      type: 'https://liquifact.io/problems/decode-failed',
      title: 'Event Decode Failed',
      status: 422,
      code: 'DECODE_FAILED',
      detail: err?.message ?? String(err),
    });
  }

  const appended = defaultStore.append([decoded]);
  if (appended > 0) {
    chainSync.applyEvents([decoded]);
  }
  defaultQuarantine.remove(entry.id);

  return res.json({
    retried: true,
    appended: appended > 0,
    event: decoded,
  });
});

module.exports = router;

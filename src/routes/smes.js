'use strict';

/**
 * SME onboarding (KYB review lifecycle).
 *
 *   POST /api/smes              register an SME (status: pending)
 *   GET  /api/smes/:id          read an SME; PII (contactEmail, registrationNumber) only for admins
 *   POST /api/smes/:id/review   admin: verify | reject | suspend
 *
 * Allowed transitions: pending -> verified | rejected, verified -> suspended.
 */

const express = require('express');
const { createSme, getSme, listSmes, updateSmeReview } = require('../data/smes');
const { requireAdminToken, hasValidAdminToken } = require('../middleware/require-admin-token');
const { validate } = require('../middleware/validate');
const { requireRole } = require('../middleware/auth');
const idempotency = require('../middleware/idempotency');
const { mutatingLimiter } = require('../middleware/rate-limit');
const { CreateSmeRequest, ReviewSmeRequest } = require('../schemas');

const router = express.Router();

const TRANSITIONS = {
  pending: { verify: 'verified', reject: 'rejected' },
  verified: { suspend: 'suspended' },
};

/**
 * Removes SME PII unless the caller is an admin.
 *
 * @param {object} record SME record
 * @param {boolean} includePii whether to include admin-only fields
 * @returns {object} public or admin-visible SME record
 */
function publicSme(record, includePii) {
  if (includePii) {
    return record;
  }
  const publicRecord = { ...record };
  delete publicRecord.contactEmail;
  delete publicRecord.registrationNumber;
  return publicRecord;
}

router.get('/', requireAdminToken, (req, res) => {
  const { status } = req.query;
  const cursor = req.query.cursor || req.query.after;
  const rawLimit = req.query.limit;

  if (status !== undefined && !['pending', 'verified', 'rejected', 'suspended'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status filter', code: 'INVALID_STATUS' });
  }

  let limit = 50;
  if (rawLimit !== undefined) {
    const parsed = parseInt(rawLimit, 10);
    if (!/^\d+$/.test(String(rawLimit).trim()) || parsed < 1 || parsed > 100) {
      return res.status(400).json({ error: 'limit must be an integer between 1 and 100', code: 'INVALID_LIMIT' });
    }
    limit = parsed;
  }

  try {
    const result = listSmes({ status, limit, cursor });
    return res.json({
      data: result.data.map((r) => publicSme(r, true)),
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error.code === 'INVALID_CURSOR') {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    throw error;
  }
});

router.post('/', mutatingLimiter, requireRole('sme', 'admin'), idempotency, validate({ body: CreateSmeRequest }), (req, res) => {
  const body = req.validatedBody;
  try {
    const record = createSme({ ...body, country: body.country.toUpperCase() });
    return res.status(201).json({ data: publicSme(record, hasValidAdminToken(req)) });
  } catch (error) {
    if (error.code === 'SME_DUPLICATE') {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    throw error;
  }
});

router.get('/:id', (req, res) => {
  const record = getSme(req.params.id);
  if (!record) {
    return res.status(404).json({ error: 'SME not found', code: 'SME_NOT_FOUND' });
  }
  return res.json({ data: publicSme(record, hasValidAdminToken(req)) });
});

router.post('/:id/review', requireAdminToken, mutatingLimiter, validate({ body: ReviewSmeRequest }), (req, res) => {
  const record = getSme(req.params.id);
  if (!record) {
    return res.status(404).json({ error: 'SME not found', code: 'SME_NOT_FOUND' });
  }
  const { decision, note } = req.validatedBody;
  const nextStatus = (TRANSITIONS[record.status] || {})[decision];
  if (!nextStatus) {
    return res.status(409).json({
      error: `Decision "${decision}" is not allowed for an SME that is ${record.status}`,
      code: 'INVALID_TRANSITION',
    });
  }
  const emitter = require('../webhooks/emitter');
  const updated = updateSmeReview(req.params.id, nextStatus, {
    decision,
    const eventByStatus = {
    verified: 'sme.verified',
    rejected: 'sme.rejected',
    suspended: 'sme.suspended',
  };
  const eventType = eventByStatus[updated.status];
  if (eventType) {
    // No contactEmail / registrationNumber in webhook payloads
    emitter.emit(eventType, publicSme(updated, false));
  }
    note: note || '',
    reviewedAt: new Date().toISOString(),
  });
  return res.json({ data: updated });
});

module.exports = router;

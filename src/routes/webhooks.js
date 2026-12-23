'use strict';

/**
 * Admin routes for webhook management.
 *
 * All routes require Authorization: Bearer <ADMIN_API_TOKEN>.
 * Uses the shared admin-token middleware (constant-time digest comparison).
 *
 * Routes:
 *   POST   /api/webhooks                                 Register a new subscription
 *   GET    /api/webhooks                                 List all subscriptions
 *   POST   /api/webhooks/:id/enable                      Re-enable a subscription
 *   POST   /api/webhooks/:id/rotate-secret               Rotate signing secret with grace window
 *   PATCH  /api/webhooks/:id                             Update URL and/or events
 *   DELETE /api/webhooks/:id                             Remove a subscription
 *   GET    /api/webhooks/:id/deliveries                  Last 50 delivery records
 *   POST   /api/webhooks/:id/deliveries/:deliveryId/replay  Replay a delivery
 */

const express = require('express');
const config = require('../config');
const { validateWebhookUrl } = require('../webhooks/ssrf');
const webhookStore = require('../webhooks/store');
const { replayDelivery, pingDelivery } = require('../webhooks/deliver');
const { requireAdminToken } = require('../middleware/require-admin-token');
const { mutatingLimiter } = require('../middleware/rate-limit');
const { auditContext } = require('../audit/middleware');

const router = express.Router();
router.use(auditContext());

function auditWebhook(req, action, resourceId, outcome, statusCode, metadata) {
  req.audit({
    action,
    resourceType: 'webhook',
    ...(resourceId ? { resourceId } : {}),
    outcome,
    statusCode,
    ...(metadata ? { metadata } : {}),
  });
}

// Every route below is admin-only (guard declared per route so the route table shows it).
router.use(requireAdminToken);

// ---------------------------------------------------------------------------
// POST /api/webhooks
// ---------------------------------------------------------------------------

router.post('/', requireAdminToken, mutatingLimiter, async (req, res) => {
  const { url, events } = req.body || {};

  if (typeof url !== 'string' || !url.trim()) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 400, { code: 'INVALID_URL' });
    return res.status(400).json({ error: 'url is required and must be a non-empty string' });
  }

  if (!Array.isArray(events) || events.length === 0) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 400, { code: 'INVALID_EVENTS' });
    return res.status(400).json({ error: 'events must be a non-empty array' });
  }

  const uniqueEvents = [...new Set(events)];
  const invalid = uniqueEvents.filter((e) => !webhookStore.VALID_EVENTS.includes(e));
  if (invalid.length > 0) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 400, { code: 'INVALID_EVENTS' });
    return res
      .status(400)
      .json({ error: `unknown event types: ${invalid.join(', ')}. Valid: ${webhookStore.VALID_EVENTS.join(', ')}` });
  }

  let maxWebhooks = config.webhooksMax;
  if (process.env.WEBHOOKS_MAX !== undefined && process.env.WEBHOOKS_MAX !== '') {
    maxWebhooks = config.loadConfig({ WEBHOOKS_MAX: process.env.WEBHOOKS_MAX }).webhooksMax;
  }
  if (webhookStore.countWebhooks() >= maxWebhooks) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 409, { code: 'WEBHOOKS_MAX_REACHED' });
    return res.status(409).json({
      error: `webhook subscription limit (${maxWebhooks}) reached`,
      code: 'WEBHOOKS_MAX_REACHED',
    });
  }

  // SSRF guard + URL validation
  let urlMeta;
  try {
    urlMeta = await validateWebhookUrl(url.trim());
  } catch (err) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 400, { code: 'INVALID_WEBHOOK_URL' });
    return res.status(400).json({ error: `invalid webhook URL: ${err.message}` });
  }

  // Re-check cap after async URL validation to guard against concurrent registrations
  if (webhookStore.countWebhooks() >= maxWebhooks) {
    auditWebhook(req, 'webhook.create', undefined, 'rejected', 409, { code: 'WEBHOOKS_MAX_REACHED' });
    return res.status(409).json({
      error: `webhook subscription limit (${maxWebhooks}) reached`,
      code: 'WEBHOOKS_MAX_REACHED',
    });
  }

  const result = webhookStore.createWebhook({
    url: urlMeta.url,
    pinnedUrl: urlMeta.pinnedUrl,
    host: urlMeta.host,
    events: uniqueEvents,
  });

  // Record only the validated host; never persist the URL, pinned address, or secret.
  auditWebhook(req, 'webhook.create', result.id, 'success', 201, { host: urlMeta.host });
  // result.secret is the only place the plaintext secret is ever returned
  return res.status(201).json({ data: result });
});

// ---------------------------------------------------------------------------
// GET /api/webhooks
// ---------------------------------------------------------------------------

router.get('/', (req, res) => {
  return res.json({ data: webhookStore.listWebhooks() });
});

// ---------------------------------------------------------------------------
// POST /api/webhooks/:id/enable
// ---------------------------------------------------------------------------

router.post('/:id/enable', requireAdminToken, mutatingLimiter, (req, res) => {
  const wh = webhookStore.enableWebhook(req.params.id);
  if (!wh) {
    auditWebhook(req, 'webhook.enable', req.params.id, 'rejected', 404);
    return res.status(404).json({ error: 'Webhook not found' });
  }
  auditWebhook(req, 'webhook.enable', req.params.id, 'success', 200);
  return res.json({ data: webhookStore.getWebhook(req.params.id) });
});

// ---------------------------------------------------------------------------
// POST /api/webhooks/:id/ping
// Send a signed test delivery without requiring an enabled subscription.
// ---------------------------------------------------------------------------

router.post('/:id/ping', requireAdminToken, mutatingLimiter, (req, res) => {
  const wh = webhookStore.getWebhookInternal(req.params.id);
  if (!wh) {
    return res.status(404).json({ error: 'Webhook not found' });
  }
  const delivery = pingDelivery(wh);
  return res.status(202).json({ data: delivery });
});

// ---------------------------------------------------------------------------
// GET /api/webhooks/:id - Show public webhook details, including breaker state
// ---------------------------------------------------------------------------

router.get('/:id', requireAdminToken, (req, res) => {
  const wh = webhookStore.getWebhook(req.params.id);
  if (!wh) {
    return res.status(404).json({ error: 'Webhook not found' });
  }
  return res.json({ data: wh });
});

// ---------------------------------------------------------------------------
// PATCH /api/webhooks/:id
// Updates url and/or events in place. Keeps id, secret and delivery history;
// a new URL is re-validated against the SSRF rules before it is stored.
// ---------------------------------------------------------------------------

router.patch('/:id', requireAdminToken, mutatingLimiter, async (req, res) => {
  const body = req.body || {};
  const hasUrl = Object.prototype.hasOwnProperty.call(body, 'url');
  const hasEvents = Object.prototype.hasOwnProperty.call(body, 'events');
  if (!hasUrl && !hasEvents) {
    return res.status(400).json({ error: 'url and/or events must be provided' });
  }

  const updates = {};

  if (hasEvents) {
    if (!Array.isArray(body.events) || body.events.length === 0) {
      return res.status(400).json({ error: 'events must be a non-empty array' });
    }
    const uniqueEvents = [...new Set(body.events)];
    const invalid = uniqueEvents.filter((event) => !webhookStore.VALID_EVENTS.includes(event));
    if (invalid.length > 0) {
      return res.status(400).json({
        error: `unknown event types: ${invalid.join(', ')}. Valid: ${webhookStore.VALID_EVENTS.join(', ')}`,
        code: 'VALIDATION_FAILED',
      });
    }
    updates.events = uniqueEvents;
  }

  if (hasUrl) {
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return res.status(400).json({ error: 'url must be a non-empty string' });
    }
    let urlMeta;
    try {
      urlMeta = await validateWebhookUrl(body.url.trim());
    } catch (err) {
      return res.status(400).json({ error: `invalid webhook URL: ${err.message}` });
    }
    updates.url = urlMeta.url;
    updates.pinnedUrl = urlMeta.pinnedUrl;
    updates.host = urlMeta.host;
  }

  const updated = webhookStore.updateWebhook(req.params.id, updates);
  if (!updated) {
    return res.status(404).json({ error: 'Webhook not found', code: 'WEBHOOK_NOT_FOUND' });
  }

  if (typeof req.audit === 'function') {
    req.audit({
      action: 'webhook.update',
      resourceType: 'webhook',
      resourceId: req.params.id,
      outcome: 'success',
      statusCode: 200,
    });
  }
  return res.json({ data: updated });
});

// ---------------------------------------------------------------------------
// DELETE /api/webhooks/:id
// ---------------------------------------------------------------------------

router.delete('/:id', requireAdminToken, mutatingLimiter, (req, res) => {
  const deleted = webhookStore.deleteWebhook(req.params.id);
  if (!deleted) {
    auditWebhook(req, 'webhook.delete', req.params.id, 'rejected', 404);
    return res.status(404).json({ error: 'Webhook not found' });
  }
  auditWebhook(req, 'webhook.delete', req.params.id, 'success', 204);
  return res.status(204).end();
});
// ---------------------------------------------------------------------------
// POST /api/webhooks/:id/rotate-secret
// Returns the new secret exactly once. The previous secret keeps signing for
// `graceSeconds` (0-86400, default 3600) so receivers can rotate without
// downtime; after the window only the new secret signs.
// ---------------------------------------------------------------------------

router.post('/:id/rotate-secret', requireAdminToken, mutatingLimiter, (req, res) => {
  const wh = webhookStore.getWebhookInternal(req.params.id);
  if (!wh) {
    auditWebhook(req, 'webhook.rotate_secret', req.params.id, 'rejected', 404, { code: 'WEBHOOK_NOT_FOUND' });
    return res.status(404).json({ error: 'Webhook not found', code: 'WEBHOOK_NOT_FOUND' });
  }

  let graceSeconds = 3600;
  if (req.body && req.body.graceSeconds !== undefined) {
    if (!Number.isInteger(req.body.graceSeconds) ||
        req.body.graceSeconds < 0 || req.body.graceSeconds > 86400) {
      return res.status(400).json({
        error: 'graceSeconds must be an integer between 0 and 86400',
        code: 'VALIDATION_FAILED',
      });
    }
    graceSeconds = req.body.graceSeconds;
  }

  const rotated = webhookStore.rotateSecret(req.params.id, graceSeconds);
  if (!rotated) {
    auditWebhook(req, 'webhook.rotate_secret', req.params.id, 'rejected', 404, { code: 'WEBHOOK_NOT_FOUND' });
    return res.status(404).json({ error: 'Webhook not found', code: 'WEBHOOK_NOT_FOUND' });
  }
  // The returned secret is intentionally excluded from the audit record.
  auditWebhook(req, 'webhook.rotate_secret', req.params.id, 'success', 200);
  return res.json({ data: rotated });
});


// ---------------------------------------------------------------------------
// GET /api/webhooks/:id/deliveries
// ---------------------------------------------------------------------------

router.get('/:id/deliveries', (req, res) => {
  const { status, limit: rawLimit } = req.query;
  const validStatuses = ['pending', 'delivered', 'failed'];
  if (status !== undefined && (typeof status !== 'string' || !validStatuses.includes(status))) {
    return res.status(400).json({ error: 'status must be one of: pending, delivered, failed' });
  }

  let limit = 50;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) {
      return res.status(400).json({ error: 'limit must be an integer from 1 to 50' });
    }
    limit = Number(rawLimit);
    if (limit < 1 || limit > 50) {
      return res.status(400).json({ error: 'limit must be an integer from 1 to 50' });
    }
  }

  const wh = webhookStore.getWebhook(req.params.id);
  if (!wh) {
    return res.status(404).json({ error: 'Webhook not found' });
  }
  let log = webhookStore.getDeliveries(req.params.id) || [];
  if (status !== undefined) {
    log = log.filter((delivery) => delivery.status === status);
  }
  log = log.slice(0, limit).map(({ rawBody: _rawBody, ...pub }) => pub);
  return res.json({ data: log });
});

// ---------------------------------------------------------------------------
// POST /api/webhooks/:id/deliveries/:deliveryId/replay
// ---------------------------------------------------------------------------

router.post('/:id/deliveries/:deliveryId/replay', requireAdminToken, (req, res) => {
  const wh = webhookStore.getWebhookInternal(req.params.id);
  if (!wh) {
    auditWebhook(req, 'webhook.replay', req.params.id, 'rejected', 404, { code: 'WEBHOOK_NOT_FOUND' });
    return res.status(404).json({ error: 'Webhook not found' });
  }

  const original = webhookStore.getDelivery(req.params.id, req.params.deliveryId);
  if (!original) {
    auditWebhook(req, 'webhook.replay', req.params.id, 'rejected', 404, { code: 'DELIVERY_NOT_FOUND' });
    return res.status(404).json({ error: 'Delivery not found' });
  }

  if (original.status === 'pending') {
    auditWebhook(req, 'webhook.replay', req.params.id, 'rejected', 409, { code: 'DELIVERY_PENDING' });
    return res.status(409).json({ error: 'Delivery is still pending' });
  }

  if (typeof original.rawBody !== 'string' || !original.rawBody) {
    auditWebhook(req, 'webhook.replay', req.params.id, 'rejected', 409, { code: 'DELIVERY_PAYLOAD_UNAVAILABLE' });
    return res.status(409).json({ error: 'Delivery payload is not available for replay' });
  }

  const replayed = replayDelivery(wh, original);
  auditWebhook(req, 'webhook.replay', req.params.id, 'success', 202, { deliveryId: req.params.deliveryId });
  return res.status(202).json({ data: replayed });
});

module.exports = router;
module.exports.requireAdminToken = requireAdminToken;

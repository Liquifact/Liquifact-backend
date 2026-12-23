'use strict';

/**
 * In-memory store for webhook subscriptions and delivery logs.
 *
 * Limitation: state is per-instance. In a multi-instance or serverless
 * deployment, each instance maintains its own webhook registry and delivery
 * log. A durable queue or shared database would be needed for production-grade
 * reliability across instances.
 *
 * Security note: the plaintext secret (32 random bytes, base64url) is kept in
 * memory in the internal record so the delivery engine can sign outgoing
 * requests. It is NEVER returned by any API response after the initial POST
 * /api/webhooks (where it is shown exactly once). Public-facing accessors
 * (listWebhooks, getWebhook) strip the secret field.
 */

const crypto = require('crypto');

const INTERNAL_EVENTS = ['webhook.ping'];

const VALID_EVENTS = [
  'invoice.created',
  'invoice.funding_received',
  'invoice.funded',
  'invoice.settled',
  'invoice.cancelled',
  'invoice.refund_recorded',
  'invoice.reconciliation_drift',
  'invoice.overdue',
  'invoice.escrow_linked',
  'invoice.document_uploaded',
  'sme.verified',
  'sme.rejected',
  'sme.suspended',
];
const MAX_DELIVERIES_PER_WEBHOOK = 50;
const MAX_RAW_BODY_BYTES = 64 * 1024;

/**
 * Internal shape:
 * { id, url, pinnedUrl, host, events, secret (base64url), createdAt, updatedAt? }
 * { id, url, pinnedUrl, host, events, secret (base64url), createdAt,
 *   previousSecret?, previousSecretExpiresAt? }
 * `previousSecret` is retained only during a rotation grace window so
 * deliveries signed just before/after rotation can still be verified. It is
 * stripped from every public view, just like the current secret.
 *
 * @type {Map<string, object>}
 */
let webhooks = new Map();

/**
 * Delivery log: webhookId → array of delivery records (most-recent-first).
 * Each delivery record is mutated in place as attempts are appended.
 *
 * @type {Map<string, object[]>}
 */
let deliveries = new Map();

/**
 * Creates a new webhook subscription.
 *
 * @param {{ url: string, pinnedUrl: string, host: string, events: string[] }} opts
 * @returns {{ id: string, secret: string, url: string, events: string[], createdAt: string }}
 *   `secret` is present only in this return value — it is never retrievable again.
 */
function createWebhook({ url, pinnedUrl, host, events }) {
  const id = `wh_${crypto.randomBytes(8).toString('hex')}`;
  const secret = crypto.randomBytes(32).toString('base64url');

  const record = {
    id,
    url,
    pinnedUrl,
    host,
    events: [...new Set(events)],
    secret, // retained in-memory for signing; never exposed via GET
    createdAt: new Date().toISOString(),
    status: 'enabled',
    consecutiveFailures: 0,
    disabledAt: null,
    disabledReason: null,
  };

  webhooks.set(id, record);
  deliveries.set(id, []);

  // Return the secret here — this is the only time it is visible
  return { id, secret, url, events: record.events, createdAt: record.createdAt };
}

/**
 * Returns the number of registered webhook subscriptions.
 * @returns {number}
 */
function countWebhooks() {
  return webhooks.size;
}

/**
 * Returns all webhook subscriptions (without secrets).
 * @returns {object[]}
 */
function listWebhooks() {
  return [...webhooks.values()].map(publicView);
}

/**
 * Returns one webhook subscription (without secret).
 * @param {string} id
 * @returns {object|undefined}
 */
function getWebhook(id) {
  const wh = webhooks.get(id);
  return wh ? publicView(wh) : undefined;
}

/**
 * Returns the full internal record (including secret, pinnedUrl, host).
 * Used ONLY by the delivery engine — never sent in any HTTP response.
 *
 * @param {string} id
 * @returns {object|undefined}
 */
function getWebhookInternal(id) {
  return webhooks.get(id);
}

/**
 * Deletes a webhook subscription and its delivery log.
 * @param {string} id
 * @returns {boolean} true if deleted, false if not found
 */
function deleteWebhook(id) {
  if (!webhooks.has(id)) { return false; }
  webhooks.delete(id);
  deliveries.delete(id);
  return true;
}

/**
 * Rotates a webhook's HMAC signing secret.
 *
 * The previous secret is retained for a bounded grace window (default 3600 s,
 * 0 disables the window) so receivers can update their configuration without
 * failed verifications. During the window, deliveries carry both the new and
 * the previous signature; after it expires only the new secret signs.
 * Returns the plaintext new secret exactly once; neither secret is ever
 * exposed by a public view.
 *
 * @param {string} id
 * @param {number} [graceSeconds=3600] 0–86400, 0 means no grace window
 * @returns {{ id: string, secret: string, rotatedAt: string, graceSeconds: number, previousSecretExpiresAt: string }|null}
 */
function rotateSecret(id, graceSeconds = 3600) {
  const record = webhooks.get(id);
  if (!record) { return null; }
  const newSecret = crypto.randomBytes(32).toString('base64url');
  const rotatedAt = new Date().toISOString();
  record.previousSecret = record.secret;
  record.previousSecretExpiresAt = new Date(Date.now() + graceSeconds * 1000).toISOString();
  record.secret = newSecret;
  record.secretRotatedAt = rotatedAt;
  return {
    id,
    secret: newSecret,
    rotatedAt,
    graceSeconds,
    previousSecretExpiresAt: record.previousSecretExpiresAt,
  };
}


/**
 * Updates a subscription's URL and/or event list in place.
 *
 * The id, signing secret (including any rotation state) and delivery log are
 * deliberately left untouched so operators can change a destination without
 * issuing a new secret or losing history. A new URL must already have been
 * validated by `validateWebhookUrl()` before calling this function.
 *
 * @param {string} id
 * @param {{ url?: string, pinnedUrl?: string, host?: string, events?: string[] }} updates
 * @returns {object|undefined} public view of the updated record, or undefined if missing
 */
function updateWebhook(id, { url, pinnedUrl, host, events } = {}) {
  const record = webhooks.get(id);
  if (!record) { return undefined; }
  if (url !== undefined) { record.url = url; }
  if (pinnedUrl !== undefined) { record.pinnedUrl = pinnedUrl; }
  if (host !== undefined) { record.host = host; }
  if (events !== undefined) { record.events = [...new Set(events)]; }
  record.updatedAt = new Date().toISOString();
  return publicView(record);
}

/**
 * Returns all webhooks subscribed to a given event type (internal records).
 * @param {string} eventType
 * @returns {object[]}
 */
function getWebhooksForEvent(eventType, cooldownMs = 300000, now = Date.now()) {
  return [...webhooks.values()].filter((wh) => {
    if (!wh.events.includes(eventType)) { return false; }
    if (wh.status === 'enabled') { return true; }
    if (wh.status !== 'disabled' || !wh.disabledAt) { return false; }

    if (now - Date.parse(wh.disabledAt) < cooldownMs) { return false; }
    wh.status = 'half-open';
    return true;
  });
}

/**
 * Records the outcome of a complete delivery (including all its retries).
 *
 * @param {string} webhookId
 * @param {boolean} success
 * @param {number} failureThreshold
 * @param {boolean} isProbe
 */
function recordDeliveryResult(webhookId, success, failureThreshold, isProbe = false) {
  const wh = webhooks.get(webhookId);
  if (!wh) { return; }

  if (success) {
    wh.status = 'enabled';
    wh.consecutiveFailures = 0;
    wh.disabledAt = null;
    wh.disabledReason = null;
    return;
  }

  if (isProbe && wh.status === 'half-open') {
    wh.status = 'disabled';
    wh.disabledAt = new Date().toISOString();
    wh.disabledReason = 'half_open_probe_failed';
    return;
  }

  if (wh.status !== 'enabled') { return; }
  wh.consecutiveFailures += 1;
  if (wh.consecutiveFailures >= failureThreshold) {
    wh.status = 'disabled';
    wh.disabledAt = new Date().toISOString();
    wh.disabledReason = 'consecutive_failures';
  }
}

/**
 * Re-enables a webhook and clears its breaker state.
 * @param {string} id
 * @returns {object|undefined} Updated internal record
 */
function enableWebhook(id) {
  const wh = webhooks.get(id);
  if (!wh) { return undefined; }
  wh.status = 'enabled';
  wh.consecutiveFailures = 0;
  wh.disabledAt = null;
  wh.disabledReason = null;
  return wh;
}

/**
 * Releases an unexecuted half-open probe, e.g. if it was dropped from the queue.
 * @param {string} webhookId
 */
function releaseProbe(webhookId) {
  const wh = webhooks.get(webhookId);
  if (wh && wh.status === 'half-open') {
    wh.status = 'disabled';
  }
}

/**
 * Appends a delivery record to the log for a webhook (capped at MAX_DELIVERIES_PER_WEBHOOK).
 *
 * @param {string} webhookId
 * @param {object} delivery
 */
function appendDelivery(webhookId, delivery) {
  const log = deliveries.get(webhookId);
  if (!log) { return; }
  log.unshift(delivery); // most recent first
  if (log.length > MAX_DELIVERIES_PER_WEBHOOK) {
    log.length = MAX_DELIVERIES_PER_WEBHOOK;
  }
}

/**
 * Returns the last 50 delivery records for a webhook.
 * @param {string} webhookId
 * @returns {object[]|undefined}
 */
function getDeliveries(webhookId) {
  return deliveries.get(webhookId);
}

/**
 * Returns a single delivery record for a webhook by deliveryId.
 * @param {string} webhookId
 * @param {string} deliveryId
 * @returns {object|undefined}
 */
function getDelivery(webhookId, deliveryId) {
  const log = deliveries.get(webhookId);
  if (!log) { return undefined; }
  return log.find((d) => d.deliveryId === deliveryId);
}

/** Strips fields that must not be in API responses (including the previous rotation secret). */
function publicView({ secret: _s, previousSecret: _ps, pinnedUrl: _p, host: _h, ...pub }) {
  return pub;
}

/** Resets all state (used by tests). */
function reset() {
  webhooks = new Map();
  deliveries = new Map();
}

module.exports = {
  VALID_EVENTS,
  INTERNAL_EVENTS,
  MAX_RAW_BODY_BYTES,
  createWebhook,
  countWebhooks,
  listWebhooks,
  getWebhook,
  getWebhookInternal,
  deleteWebhook,
  rotateSecret,
  updateWebhook,
  getWebhooksForEvent,
  recordDeliveryResult,
  enableWebhook,
  releaseProbe,
  appendDelivery,
  getDeliveries,
  getDelivery,
  reset,
};

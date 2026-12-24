'use strict';

/**
 * Store interface for webhook subscriptions, circuit-breaker state, and
 * delivery logs.
 *
 * Implementations:
 *  - In-memory store (`createMemoryStore`): default when `WEBHOOKS_FILE` is unset.
 *  - File-backed store (`createFileStore` in `./file-store`): selected when
 *    `WEBHOOKS_FILE` is configured in `src/config.js`.
 *
 * Security note: the plaintext secret (32 random bytes, base64url) is kept in
 * the internal record so the delivery engine can sign outgoing requests. It is
 * NEVER returned by any API response after the initial POST /api/webhooks
 * (where it is shown exactly once). Public-facing accessors (listWebhooks,
 * getWebhook) strip the secret and previousSecret fields.
 */

const crypto = require('crypto');
const config = require('../config');
const { createFileStore } = require('./file-store');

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

/** Strips fields that must not be in API responses (including the previous rotation secret). */
function publicView({ secret: _s, previousSecret: _ps, pinnedUrl: _p, host: _h, ...pub }) {
  return pub;
}

/**
 * Creates an in-memory webhook store implementing the webhook store interface.
 *
 * @returns {object} store instance
 */
function createMemoryStore() {
  /**
   * Internal shape:
   * { id, url, pinnedUrl, host, events, secret (base64url), createdAt, updatedAt?,
   *   previousSecret?, previousSecretExpiresAt?, secretRotatedAt?,
   *   status, consecutiveFailures, disabledAt, disabledReason }
   *
   * @type {Map<string, object>}
   */
  let webhooks = new Map();

  /**
   * Delivery log: webhookId -> array of delivery records (most-recent-first).
   * Each delivery record is mutated in place as attempts are appended.
   *
   * @type {Map<string, object[]>}
   */
  let deliveries = new Map();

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

  function countWebhooks() {
    return webhooks.size;
  }

  function listWebhooks() {
    return [...webhooks.values()].map(publicView);
  }

  function getWebhook(id) {
    const wh = webhooks.get(id);
    return wh ? publicView(wh) : undefined;
  }

  function getWebhookInternal(id) {
    return webhooks.get(id);
  }

  function deleteWebhook(id) {
    if (!webhooks.has(id)) { return false; }
    webhooks.delete(id);
    deliveries.delete(id);
    return true;
  }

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

  function enableWebhook(id) {
    const wh = webhooks.get(id);
    if (!wh) { return undefined; }
    wh.status = 'enabled';
    wh.consecutiveFailures = 0;
    wh.disabledAt = null;
    wh.disabledReason = null;
    return wh;
  }

  function releaseProbe(webhookId) {
    const wh = webhooks.get(webhookId);
    if (wh && wh.status === 'half-open') {
      wh.status = 'disabled';
    }
  }

  function appendDelivery(webhookId, delivery) {
    const log = deliveries.get(webhookId);
    if (!log) { return; }
    log.unshift(delivery); // most recent first
    if (log.length > MAX_DELIVERIES_PER_WEBHOOK) {
      log.length = MAX_DELIVERIES_PER_WEBHOOK;
    }
  }

  function getDeliveries(webhookId) {
    return deliveries.get(webhookId);
  }

  function getDelivery(webhookId, deliveryId) {
    const log = deliveries.get(webhookId);
    if (!log) { return undefined; }
    return log.find((d) => d.deliveryId === deliveryId);
  }

  function reset() {
    webhooks = new Map();
    deliveries = new Map();
  }

  return {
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
    flush() {},
    reset,
  };
}

/**
 * Creates either a file-backed store (when `filePath` is provided) or an
 * in-memory store.
 *
 * @param {object} [options]
 * @param {string|null} [options.filePath]
 * @param {number} [options.rawBodyMaxAgeMs]
 * @param {() => number} [options.now]
 * @returns {object} store instance
 */
function createStore(options = {}) {
  const filePath = options.filePath !== undefined ? options.filePath : config.webhooksFile;
  if (filePath) {
    return createFileStore({
      filePath,
      rawBodyMaxAgeMs:
        options.rawBodyMaxAgeMs !== undefined
          ? options.rawBodyMaxAgeMs
          : config.webhookRawBodyMaxAgeMs,
      now: options.now,
    });
  }
  return createMemoryStore();
}

let activeStore = createStore();

/**
 * Replaces the active store instance (useful for runtime reconfiguration and tests).
 *
 * @param {object} store
 * @returns {object}
 */
function setStore(store) {
  activeStore = store;
  return activeStore;
}

/**
 * Returns the currently active store instance.
 *
 * @returns {object}
 */
function getStore() {
  return activeStore;
}

module.exports = {
  VALID_EVENTS,
  INTERNAL_EVENTS,
  MAX_DELIVERIES_PER_WEBHOOK,
  MAX_RAW_BODY_BYTES,
  createMemoryStore,
  createFileStore,
  createStore,
  getStore,
  setStore,
  createWebhook: (...args) => activeStore.createWebhook(...args),
  countWebhooks: (...args) => activeStore.countWebhooks(...args),
  listWebhooks: (...args) => activeStore.listWebhooks(...args),
  getWebhook: (...args) => activeStore.getWebhook(...args),
  getWebhookInternal: (...args) => activeStore.getWebhookInternal(...args),
  deleteWebhook: (...args) => activeStore.deleteWebhook(...args),
  rotateSecret: (...args) => activeStore.rotateSecret(...args),
  updateWebhook: (...args) => activeStore.updateWebhook(...args),
  getWebhooksForEvent: (...args) => activeStore.getWebhooksForEvent(...args),
  recordDeliveryResult: (...args) => activeStore.recordDeliveryResult(...args),
  enableWebhook: (...args) => activeStore.enableWebhook(...args),
  releaseProbe: (...args) => activeStore.releaseProbe(...args),
  appendDelivery: (...args) => activeStore.appendDelivery(...args),
  getDeliveries: (...args) => activeStore.getDeliveries(...args),
  getDelivery: (...args) => activeStore.getDelivery(...args),
  flush: (...args) => activeStore.flush(...args),
  reset: (...args) => activeStore.reset(...args),
};

'use strict';

/**
 * File-backed store for webhook subscriptions, signing secrets, circuit-breaker
 * state, and bounded delivery logs.
 *
 * Durability and safety guarantees:
 *  - Atomic writes via temporary file in the same directory + rename.
 *  - Mode 0600 enforced on every write (the file contains plaintext HMAC
 *    signing secrets needed for outbound delivery).
 *  - Keeps at most 50 deliveries per webhook.
 *  - Drops `rawBody` from deliveries older than `rawBodyMaxAgeMs` (default 24h)
 *    on both save and load so disk usage stays bounded.
 *  - Restores circuit-breaker fields (`status`, `consecutiveFailures`,
 *    `disabledAt`, `disabledReason`) on load.
 *  - Corrupt or unreadable files are quarantined (`<path>.corrupt.<timestamp>`)
 *    rather than overwritten, and the store starts clean.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../logger');

const SCHEMA_VERSION = 1;
const MAX_DELIVERIES_PER_WEBHOOK = 50;
const DEFAULT_RAW_BODY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const VALID_STATUSES = new Set(['enabled', 'disabled', 'half-open']);

/** Strips fields that must not be in API responses (including the previous rotation secret). */
function publicView({ secret: _s, previousSecret: _ps, pinnedUrl: _p, host: _h, ...pub }) {
  return pub;
}

/**
 * Returns a copy of a delivery record with `rawBody` removed when it is older
 * than `rawBodyMaxAgeMs` (or when `rawBodyMaxAgeMs <= 0`).
 *
 * @param {object} delivery
 * @param {number} rawBodyMaxAgeMs
 * @param {number} currentNow
 * @returns {object}
 */
function pruneDeliveryRawBody(delivery, rawBodyMaxAgeMs, currentNow) {
  if (!delivery || typeof delivery !== 'object') {
    return delivery;
  }
  const copy = { ...delivery };
  if (copy.rawBody === undefined) {
    return copy;
  }
  if (rawBodyMaxAgeMs <= 0) {
    delete copy.rawBody;
    return copy;
  }
  const createdMs = Date.parse(copy.createdAt);
  if (!Number.isFinite(createdMs) || currentNow - createdMs > rawBodyMaxAgeMs) {
    delete copy.rawBody;
  }
  return copy;
}

/**
 * Validates and normalizes a persisted webhook record on load.
 *
 * @param {object} raw
 * @returns {object|null} normalized record or null if invalid
 */
function normalizeLoadedWebhook(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  if (typeof raw.id !== 'string' || !raw.id) { return null; }
  if (typeof raw.url !== 'string' || !raw.url) { return null; }
  if (typeof raw.secret !== 'string' || !raw.secret) { return null; }
  if (!Array.isArray(raw.events)) { return null; }

  const record = {
    id: raw.id,
    url: raw.url,
    pinnedUrl: typeof raw.pinnedUrl === 'string' ? raw.pinnedUrl : raw.url,
    host: typeof raw.host === 'string' ? raw.host : '',
    events: [...new Set(raw.events.filter((e) => typeof e === 'string'))],
    secret: raw.secret,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    status: VALID_STATUSES.has(raw.status) ? raw.status : 'enabled',
    consecutiveFailures:
      Number.isInteger(raw.consecutiveFailures) && raw.consecutiveFailures >= 0
        ? raw.consecutiveFailures
        : 0,
    disabledAt: typeof raw.disabledAt === 'string' ? raw.disabledAt : null,
    disabledReason: typeof raw.disabledReason === 'string' ? raw.disabledReason : null,
  };

  if (typeof raw.updatedAt === 'string') {
    record.updatedAt = raw.updatedAt;
  }
  if (typeof raw.previousSecret === 'string') {
    record.previousSecret = raw.previousSecret;
  }
  if (typeof raw.previousSecretExpiresAt === 'string') {
    record.previousSecretExpiresAt = raw.previousSecretExpiresAt;
  }
  if (typeof raw.secretRotatedAt === 'string') {
    record.secretRotatedAt = raw.secretRotatedAt;
  }

  return record;
}

/**
 * Creates a file-backed webhook store implementing the webhook store interface.
 *
 * @param {object} options
 * @param {string} options.filePath path to the JSON persistence file
 * @param {number} [options.rawBodyMaxAgeMs=86400000] max age in ms to keep delivery rawBody
 * @param {() => number} [options.now] clock function (defaults to Date.now)
 * @returns {object} store instance
 */
function createFileStore(options = {}) {
  const targetPath = options.filePath || options.path;
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new TypeError('createFileStore requires a non-empty filePath');
  }
  const resolvedPath = path.resolve(targetPath.trim());
  const rawBodyMaxAgeMs =
    Number.isInteger(options.rawBodyMaxAgeMs) && options.rawBodyMaxAgeMs >= 0
      ? options.rawBodyMaxAgeMs
      : DEFAULT_RAW_BODY_MAX_AGE_MS;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  let webhooks = new Map();
  let deliveries = new Map();
  let lastQuarantinedPath = null;

  /**
   * Moves a corrupt backing file aside to `<path>.corrupt.<timestamp>` so it is
   * never silently overwritten and operators can inspect it.
   *
   * @param {string} reason
   * @returns {string|null} quarantine file path if moved
   */
  function quarantineFile(reason) {
    if (!fs.existsSync(resolvedPath)) {
      return null;
    }
    let quarantinePath = `${resolvedPath}.corrupt.${nowFn()}`;
    if (fs.existsSync(quarantinePath)) {
      quarantinePath = `${quarantinePath}.${crypto.randomBytes(4).toString('hex')}`;
    }
    fs.renameSync(resolvedPath, quarantinePath);
    lastQuarantinedPath = quarantinePath;
    logger.warn('[webhook-file-store] quarantined corrupt webhooks file', {
      filePath: resolvedPath,
      quarantinePath,
      reason,
    });
    return quarantinePath;
  }

  /**
   * Loads subscriptions, secrets, breaker state, and deliveries from disk.
   * Corrupt files are quarantined and the store initializes empty.
   *
   * @returns {{ loaded: boolean, quarantined: string|null }}
   */
  function load() {
    webhooks = new Map();
    deliveries = new Map();

    if (!fs.existsSync(resolvedPath)) {
      return { loaded: false, quarantined: null };
    }

    let parsed;
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch (err) {
      const quarantined = quarantineFile(`parse_error: ${err.message}`);
      return { loaded: false, quarantined };
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray(parsed.webhooks) ||
      (parsed.deliveries !== undefined &&
        (typeof parsed.deliveries !== 'object' ||
          parsed.deliveries === null ||
          Array.isArray(parsed.deliveries)))
    ) {
      const quarantined = quarantineFile('invalid_schema');
      return { loaded: false, quarantined };
    }

    const loadedWebhooks = new Map();
    for (const entry of parsed.webhooks) {
      const normalized = normalizeLoadedWebhook(entry);
      if (!normalized) {
        const quarantined = quarantineFile('invalid_webhook_record');
        return { loaded: false, quarantined };
      }
      loadedWebhooks.set(normalized.id, normalized);
    }

    const currentNow = nowFn();
    const rawDeliveries = parsed.deliveries || {};
    const loadedDeliveries = new Map();
    for (const id of loadedWebhooks.keys()) {
      const list = Array.isArray(rawDeliveries[id]) ? rawDeliveries[id] : [];
      const bounded = list
        .slice(0, MAX_DELIVERIES_PER_WEBHOOK)
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => pruneDeliveryRawBody(item, rawBodyMaxAgeMs, currentNow));
      loadedDeliveries.set(id, bounded);
    }

    webhooks = loadedWebhooks;
    deliveries = loadedDeliveries;
    return { loaded: true, quarantined: null };
  }

  /**
   * Atomically persists current state to disk (temp file + chmod 0600 + rename).
   */
  function save() {
    const currentNow = nowFn();
    const serializedDeliveries = {};
    for (const [id, list] of deliveries.entries()) {
      serializedDeliveries[id] = list
        .slice(0, MAX_DELIVERIES_PER_WEBHOOK)
        .map((item) => pruneDeliveryRawBody(item, rawBodyMaxAgeMs, currentNow));
    }

    const payload = JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        webhooks: [...webhooks.values()],
        deliveries: serializedDeliveries,
      },
      null,
      2,
    );

    const dir = path.dirname(resolvedPath);
    fs.mkdirSync(dir, { recursive: true });

    const tempPath = `${resolvedPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tempPath, 0o600);
      fs.renameSync(tempPath, resolvedPath);
    } catch (err) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup failures
      }
      throw err;
    }
  }

  // Initial load on construction
  load();

  function createWebhook({ url, pinnedUrl, host, events }) {
    const id = `wh_${crypto.randomBytes(8).toString('hex')}`;
    const secret = crypto.randomBytes(32).toString('base64url');

    const record = {
      id,
      url,
      pinnedUrl,
      host,
      events: [...new Set(events)],
      secret,
      createdAt: new Date(nowFn()).toISOString(),
      status: 'enabled',
      consecutiveFailures: 0,
      disabledAt: null,
      disabledReason: null,
    };

    webhooks.set(id, record);
    deliveries.set(id, []);
    save();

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
    save();
    return true;
  }

  function rotateSecret(id, graceSeconds = 3600) {
    const record = webhooks.get(id);
    if (!record) { return null; }
    const newSecret = crypto.randomBytes(32).toString('base64url');
    const nowMs = nowFn();
    const rotatedAt = new Date(nowMs).toISOString();
    record.previousSecret = record.secret;
    record.previousSecretExpiresAt = new Date(nowMs + graceSeconds * 1000).toISOString();
    record.secret = newSecret;
    record.secretRotatedAt = rotatedAt;
    save();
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
    record.updatedAt = new Date(nowFn()).toISOString();
    save();
    return publicView(record);
  }

  function getWebhooksForEvent(eventType, cooldownMs = 300000, now = nowFn()) {
    let transitioned = false;
    const matches = [...webhooks.values()].filter((wh) => {
      if (!wh.events.includes(eventType)) { return false; }
      if (wh.status === 'enabled') { return true; }
      if (wh.status !== 'disabled' || !wh.disabledAt) { return false; }

      if (now - Date.parse(wh.disabledAt) < cooldownMs) { return false; }
      wh.status = 'half-open';
      transitioned = true;
      return true;
    });
    if (transitioned) {
      save();
    }
    return matches;
  }

  function recordDeliveryResult(webhookId, success, failureThreshold, isProbe = false) {
    const wh = webhooks.get(webhookId);
    if (!wh) { return; }

    if (success) {
      wh.status = 'enabled';
      wh.consecutiveFailures = 0;
      wh.disabledAt = null;
      wh.disabledReason = null;
      save();
      return;
    }

    if (isProbe && wh.status === 'half-open') {
      wh.status = 'disabled';
      wh.disabledAt = new Date(nowFn()).toISOString();
      wh.disabledReason = 'half_open_probe_failed';
      save();
      return;
    }

    if (wh.status !== 'enabled') {
      save();
      return;
    }
    wh.consecutiveFailures += 1;
    if (wh.consecutiveFailures >= failureThreshold) {
      wh.status = 'disabled';
      wh.disabledAt = new Date(nowFn()).toISOString();
      wh.disabledReason = 'consecutive_failures';
    }
    save();
  }

  function enableWebhook(id) {
    const wh = webhooks.get(id);
    if (!wh) { return undefined; }
    wh.status = 'enabled';
    wh.consecutiveFailures = 0;
    wh.disabledAt = null;
    wh.disabledReason = null;
    save();
    return wh;
  }

  function releaseProbe(webhookId) {
    const wh = webhooks.get(webhookId);
    if (wh && wh.status === 'half-open') {
      wh.status = 'disabled';
      save();
    }
  }

  function appendDelivery(webhookId, delivery) {
    const log = deliveries.get(webhookId);
    if (!log) { return; }
    log.unshift(delivery);
    if (log.length > MAX_DELIVERIES_PER_WEBHOOK) {
      log.length = MAX_DELIVERIES_PER_WEBHOOK;
    }
    save();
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
    if (fs.existsSync(resolvedPath)) {
      fs.rmSync(resolvedPath, { force: true });
    }
  }

  return {
    filePath: resolvedPath,
    get lastQuarantinedPath() {
      return lastQuarantinedPath;
    },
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
    reload: load,
    flush: save,
    reset,
  };
}

module.exports = {
  createFileStore,
  MAX_DELIVERIES_PER_WEBHOOK,
  DEFAULT_RAW_BODY_MAX_AGE_MS,
};

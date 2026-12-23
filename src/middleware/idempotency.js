'use strict';

const crypto = require('crypto');
const { sendProblem } = require('../errors');
const { idempotencyReplaysTotal } = require('../metrics/registry');

const MAX_ENTRIES = parseInt(process.env.IDEMPOTENCY_MAX_ENTRIES, 10) || 10000;
const TTL_SECONDS = parseInt(process.env.IDEMPOTENCY_TTL_SECONDS, 10) || 86400; // 24 hours

/**
 * Simple LRU cache implementation for idempotency store.
 */
class LRUCache {
  constructor(maxSize) {
    this.maxSize = maxSize;
    this.cache = new Map();
  }

  get(key) {
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }

    // Check if expired
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    // Move to end (most recently used)
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(key, value, ttl) {
    // Evict oldest if at capacity
    if (this.cache.size >= this.maxSize && !this.cache.has(key)) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }

    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttl * 1000,
    });
  }

  has(key) {
    return this.get(key) !== null;
  }

  delete(key) {
    this.cache.delete(key);
  }

  /**
   * Deletes `key` only while it still holds `value`, so a newer entry that
   * replaced the original one is never removed by stale cleanup.
   *
   * @param {string} key cache key
   * @param {unknown} value expected current value
   * @returns {boolean} whether the entry was removed
   */
  deleteIf(key, value) {
    const entry = this.cache.get(key);
    if (entry && entry.value === value) {
      this.cache.delete(key);
      return true;
    }
    return false;
  }

  clear() {
    this.cache.clear();
  }

  get size() {
    return this.cache.size;
  }
}

const idempotencyStore = new LRUCache(MAX_ENTRIES);

/**
 * Canonical JSON: object keys sorted recursively, so key order never changes
 * the fingerprint.
 *
 * @param {unknown} value JSON value
 * @returns {string} canonical JSON text
 */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Computes SHA256 hash of the canonical JSON request body.
 *
 * @param {unknown} body request body (may be undefined for non-JSON requests)
 * @returns {string} hex hash
 */
function fingerprint(body) {
  return crypto.createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/**
 * Validates idempotency key format.
 *
 * @param {string} key the idempotency key
 * @returns {boolean} valid
 */
function isValidKey(key) {
  if (typeof key !== 'string') {
    return false;
  }
  if (key.length < 8 || key.length > 128) {
    return false;
  }
  return /^[A-Za-z0-9_-]+$/.test(key);
}

/**
 * Scopes the idempotency key by method + route + principal/IP.
 *
 * @param {import('express').Request} req
 * @param {string} key the idempotency key
 * @returns {string} scoped key
 */
function scopeKey(req, key) {
  const principal = req.principal?.keyId || req.ip;
  return `${req.method}:${req.baseUrl}${req.path}:${principal}:${key}`;
}

/**
 * Idempotency middleware for POST routes.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function idempotency(req, res, next) {
  const idempotencyKey = req.get('Idempotency-Key');

  // Check if key is required (read per request so it can be toggled at runtime)
  if (process.env.IDEMPOTENCY_REQUIRED === 'true' && !idempotencyKey) {
    return sendProblem(req, res, 'IDEMPOTENCY_KEY_REQUIRED', { extra: { error: 'IDEMPOTENCY_KEY_REQUIRED' } });
  }

  // If no key provided and not required, proceed normally
  if (!idempotencyKey) {
    return next();
  }

  // Validate key format
  if (!isValidKey(idempotencyKey)) {
    return sendProblem(req, res, 'INVALID_IDEMPOTENCY_KEY', { extra: { error: 'INVALID_IDEMPOTENCY_KEY' } });
  }

  const scopedKey = scopeKey(req, idempotencyKey);
  const fp = fingerprint(req.body);
  const existing = idempotencyStore.get(scopedKey);

  // Check for in-flight request
  if (existing && existing.state === 'in_flight') {
    res.set('Retry-After', '1');
    return sendProblem(req, res, 'IDEMPOTENCY_IN_PROGRESS', { extra: { error: 'IDEMPOTENCY_IN_PROGRESS' } });
  }

  // Check for key reuse with different payload
  if (existing && existing.fingerprint !== fp) {
    return sendProblem(req, res, 'IDEMPOTENCY_KEY_REUSED', { extra: { error: 'IDEMPOTENCY_KEY_REUSED' } });
  }

  // Replay cached response
  if (existing && existing.state === 'done') {
    idempotencyReplaysTotal.inc();
    res.set('Idempotent-Replayed', 'true');
    res.set('Idempotency-Key', idempotencyKey);
    if (existing.headers) {
      for (const [name, value] of Object.entries(existing.headers)) {
        res.set(name, value);
      }
    }
    return res.status(existing.status).json(existing.body);
  }

  // Mark as in-flight and wrap res.json to capture response
  const inFlight = {
    fingerprint: fp,
    state: 'in_flight',
  };
  idempotencyStore.set(scopedKey, inFlight, TTL_SECONDS);

  const originalJson = res.json.bind(res);
  let responded = false;

  res.json = function (body) {
    if (responded) {
      return res;
    }
    responded = true;

    const status = res.statusCode;

    // Only cache 2xx and 4xx (except 409, 429), never 5xx
    const shouldCache = (status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 409 && status !== 429);

    if (shouldCache) {
      const headers = {};
      for (const name of ['Content-Type', 'Location', 'ETag']) {
        const value = res.get(name);
        if (value !== undefined) {
          headers[name] = value;
        }
      }
      idempotencyStore.set(scopedKey, {
        fingerprint: fp,
        status,
        body,
        headers,
        state: 'done',
        createdAt: new Date().toISOString(),
      }, TTL_SECONDS);
    } else {
      // Remove the in-flight entry so the client can retry, unless a newer
      // request with the same key already replaced it.
      idempotencyStore.deleteIf(scopedKey, inFlight);
    }

    res.set('Idempotency-Key', idempotencyKey);
    return originalJson(body);
  };

  // A response that finishes without calling res.json (res.end, sendStatus,
  // a thrown handler, or a client disconnect) leaves no cached result, so
  // release the key instead of blocking retries until the TTL expires.
  res.once('close', () => {
    if (!responded) {
      idempotencyStore.deleteIf(scopedKey, inFlight);
    }
  });

  next();
}

/**
 * Clears the idempotency store (for tests).
 */
function resetStore() {
  idempotencyStore.clear();
}

module.exports = idempotency;
module.exports.resetStore = resetStore;

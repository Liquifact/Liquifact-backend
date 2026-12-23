'use strict';

/**
 * HMAC-SHA256 signing and verification for webhook deliveries.
 *
 * Header format:  LiquiFact-Signature: t=<unix>,v1=<hex>
 * During a rotation grace window a second signature is appended:
 *                 LiquiFact-Signature: t=<unix>,v1=<new>,v1=<old>
 * Signed payload: `${t}.${rawBody}`
 */

const crypto = require('crypto');

/** Computes one HMAC signature over `${ts}.${rawBody}`. */
function computeSignature(secret, ts, rawBody) {
  const key = Buffer.from(secret, 'base64url');
  return crypto.createHmac('sha256', key).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
}

/**
 * Whether a rotation grace window is still open.
 * Accepts an ISO timestamp (as stored by the webhook store) or an epoch value
 * in milliseconds/seconds. An omitted expiry means "no bound supplied" and is
 * treated as open for callers that pass a previous secret directly.
 *
 * @param {string|number|null} expiresAt
 * @returns {boolean}
 */
function graceWindowOpen(expiresAt) {
  if (expiresAt === null || expiresAt === undefined) { return true; }
  const ms = typeof expiresAt === 'number'
    ? (expiresAt < 1e12 ? expiresAt * 1000 : expiresAt)
    : Date.parse(expiresAt);
  return Number.isFinite(ms) ? Date.now() < ms : false;
}

/**
 * Signs a raw body string and returns the LiquiFact-Signature header value.
 * While a rotation grace window is open, both the new and previous secrets
 * sign the same timestamped payload so receivers can rotate without downtime.
 *
 * @param {string} secret  base64url-encoded 32-byte secret (current)
 * @param {string} rawBody serialised JSON string being sent
 * @param {number} [ts]    unix timestamp in seconds (defaults to now)
 * @param {{ previousSecret?: string, previousSecretExpiresAt?: string|number }} [options]
 * @returns {string} header value `t=<ts>,v1=<hex>[,v1=<hex>]`
 */
function sign(secret, rawBody, ts = Math.floor(Date.now() / 1000), options = {}) {
  let header = `t=${ts},v1=${computeSignature(secret, ts, rawBody)}`;
  const { previousSecret, previousSecretExpiresAt } = options || {};
  if (previousSecret && graceWindowOpen(previousSecretExpiresAt)) {
    header += `,v1=${computeSignature(previousSecret, ts, rawBody)}`;
  }
  return header;
}

/**
 * Verifies a LiquiFact-Signature header against the raw body.
 *
 * Uses a constant-time comparison to prevent timing attacks. When the header
 * contains multiple `v1` values (rotation grace window), any matching value
 * verifies the delivery — including a header whose only match is the second.
 *
 * @param {string} secret       base64url-encoded 32-byte secret
 * @param {string} header       value of the LiquiFact-Signature header
 * @param {string} rawBody      raw request body string
 * @param {number} [toleranceSec=300] max age of the timestamp in seconds
 * @returns {{ ok: boolean, error?: string }}
 */
function verifySignature(secret, header, rawBody, toleranceSec = 300) {
  if (!header || typeof header !== 'string') {
    return { ok: false, error: 'missing header' };
  }

  // Parse t= and every v1= from the header. A rotation grace header carries
  // two v1 values (new first, previous second); any matching one is valid.
  let ts;
  const signatures = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=');
    if (k === 't') { ts = v; }
    if (k === 'v1' && v) { signatures.push(v); }
  }

  if (!ts || signatures.length === 0) {
    return { ok: false, error: 'malformed header' };
  }

  const timestamp = parseInt(ts, 10);
  if (!Number.isFinite(timestamp)) {
    return { ok: false, error: 'malformed header' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > toleranceSec) {
    return { ok: false, error: 'stale timestamp' };
  }

  let key;
  try {
    key = Buffer.from(secret, 'base64url');
  } catch {
    return { ok: false, error: 'invalid secret' };
  }

  const payload = `${ts}.${rawBody}`;
  const expected = crypto.createHmac('sha256', key).update(payload, 'utf8').digest('hex');

  // Constant-time compare against each candidate signature; no early exit.
  const expectedBuf = Buffer.from(expected, 'hex');
  let match = false;
  for (const v1 of signatures) {
    const actualBuf = Buffer.from(v1, 'hex');
    if (expectedBuf.length === actualBuf.length &&
        crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      match = true;
    }
  }
  return match ? { ok: true } : { ok: false, error: 'signature mismatch' };
}

/**
 * Signs a raw body and returns both the header and the unix timestamp used.
 * Useful for delivery attempts that must record the signing time per attempt.
 *
 * @param {string} secret
 * @param {string} rawBody
 * @param {number} [ts]
 * @returns {{ header: string, timestamp: number }}
 */
function signForAttempt(secret, rawBody, ts = Math.floor(Date.now() / 1000)) {
  return { header: sign(secret, rawBody, ts), timestamp: ts };
}

module.exports = { sign, signForAttempt, verifySignature };

'use strict';

/**
 * @fileoverview Bounded quarantine store for undecodable Soroban escrow events.
 *
 * When `decodeEvent()` throws during indexing, the raw event metadata and
 * base64-encoded XDR `topic` / `value` payloads are recorded here instead of
 * being silently lost. When `INDEXER_STATE_FILE` is configured, the quarantine
 * list is persisted alongside it (`<INDEXER_STATE_FILE>.quarantine.json`).
 *
 * @module indexer/quarantine
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { xdr, scValToNative } = require('@stellar/stellar-sdk');
const config = require('../config');
const logger = require('../logger');

const DEFAULT_MAX_ENTRIES = 1000;

/**
 * Safely evaluate a getter that might throw on malformed raw events.
 *
 * @template T
 * @param {() => T} fn
 * @param {T} fallback
 * @returns {T}
 */
function safeRead(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Serialize a single ScVal (or raw test value) to a base64 XDR string when possible.
 *
 * @param {unknown} val
 * @returns {string | null}
 */
function serializeToBase64Xdr(val) {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'object' && typeof val.toXDR === 'function') {
    return safeRead(() => val.toXDR('base64'), null);
  }
  if (Buffer.isBuffer(val)) {
    return val.toString('base64');
  }
  if (typeof val === 'string') {
    return val;
  }
  try {
    return Buffer.from(JSON.stringify(val), 'utf8').toString('base64');
  } catch {
    return String(val);
  }
}

/**
 * Deserialize a stored base64 XDR string back to a JS value or ScVal suitable
 * for `decodeEvent()`. If the string is not valid ScVal XDR, returns it as-is
 * so `decodeEvent()` can still attempt to process or reject it.
 *
 * @param {string | null} encoded
 * @returns {unknown}
 */
function deserializeFromBase64Xdr(encoded) {
  if (encoded === null || encoded === undefined) {
    return encoded;
  }
  if (typeof encoded !== 'string') {
    return encoded;
  }
  try {
    const scVal = xdr.ScVal.fromXDR(encoded, 'base64');
    try {
      return scValToNative(scVal);
    } catch {
      return scVal;
    }
  } catch {
    return encoded;
  }
}

/**
 * Build a quarantine entry from a failed raw event and error.
 *
 * @param {object} rawEvent
 * @param {unknown} err
 * @param {string} [fallbackContractId]
 * @returns {{
 *   id: string,
 *   ledger: number,
 *   ledgerClosedAt: string,
 *   txHash: string,
 *   contractId: string,
 *   error: string,
 *   topic: Array<string | null> | null,
 *   value: string | null,
 *   quarantinedAt: string,
 * }}
 */
function buildQuarantineEntry(rawEvent, err, fallbackContractId) {
  const id = safeRead(() => {
    const rawId = rawEvent?.id;
    return rawId !== undefined && rawId !== null && String(rawId).trim()
      ? String(rawId)
      : randomUUID();
  }, randomUUID());

  const ledger = safeRead(() => Number(rawEvent?.ledger ?? 0), 0);
  const ledgerClosedAt = safeRead(() => String(rawEvent?.ledgerClosedAt ?? ''), '');
  const txHash = safeRead(() => String(rawEvent?.txHash ?? ''), '');
  const contractId = safeRead(
    () => String(rawEvent?.contractId ?? fallbackContractId ?? ''),
    String(fallbackContractId ?? ''),
  );
  const errorMessage = err instanceof Error ? err.message : String(err);

  const topic = safeRead(() => {
    const rawTopics = Array.isArray(rawEvent?.topic)
      ? rawEvent.topic
      : Array.isArray(rawEvent?.topics)
        ? rawEvent.topics
        : null;
    if (!rawTopics) {
      return null;
    }
    return rawTopics.map(serializeToBase64Xdr);
  }, null);

  const value = safeRead(() => serializeToBase64Xdr(rawEvent?.value), null);

  return {
    id,
    ledger: Number.isFinite(ledger) ? ledger : 0,
    ledgerClosedAt,
    txHash,
    contractId,
    error: errorMessage,
    topic,
    value,
    quarantinedAt: new Date().toISOString(),
  };
}

/**
 * Reconstruct a raw-event-shaped object from a quarantine entry for re-decoding.
 *
 * @param {object} entry
 * @returns {object}
 */
function toRawEvent(entry) {
  const topic = Array.isArray(entry.topic)
    ? entry.topic.map(deserializeFromBase64Xdr)
    : [];
  const value = deserializeFromBase64Xdr(entry.value);

  return {
    id: entry.id,
    type: 'contract',
    ledger: entry.ledger,
    ledgerClosedAt: entry.ledgerClosedAt || '',
    txHash: entry.txHash || '',
    contractId: entry.contractId || '',
    topic,
    value,
  };
}

/**
 * Create a bounded quarantine store, optionally persisted to a JSON file.
 *
 * @param {object} [opts]
 * @param {number} [opts.maxEntries=1000] - Maximum retained quarantine entries.
 * @param {string} [opts.filePath] - Optional JSON persistence path.
 */
function createQuarantineStore({ maxEntries = DEFAULT_MAX_ENTRIES, filePath } = {}) {
  const resolvedPath =
    typeof filePath === 'string' && filePath.trim() ? path.resolve(filePath) : null;

  /** @type {Array<ReturnType<typeof buildQuarantineEntry>>} */
  let entries = [];

  if (resolvedPath) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    load();
  }

  function persist() {
    if (!resolvedPath) {
      return;
    }
    const temporaryPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(entries, null, 2), 'utf8');
      fs.renameSync(temporaryPath, resolvedPath);
    } finally {
      if (fs.existsSync(temporaryPath)) {
        fs.unlinkSync(temporaryPath);
      }
    }
  }

  function load() {
    if (!resolvedPath) {
      return;
    }
    let contents;
    try {
      contents = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    try {
      const parsed = JSON.parse(contents);
      if (!Array.isArray(parsed)) {
        throw new TypeError('Quarantine file must contain a JSON array');
      }
      entries = parsed.slice(-maxEntries);
    } catch (err) {
      logger.warn('Ignoring corrupt indexer quarantine file', {
        path: resolvedPath,
        error: err.message,
      });
    }
  }

  /**
   * Record a failed raw event in the quarantine list.
   *
   * @param {object} rawEvent
   * @param {unknown} err
   * @param {string} [fallbackContractId]
   */
  function record(rawEvent, err, fallbackContractId) {
    const entry = buildQuarantineEntry(rawEvent, err, fallbackContractId);
    const existingIndex = entries.findIndex((item) => item.id === entry.id);
    if (existingIndex !== -1) {
      entries.splice(existingIndex, 1);
    }
    entries.push(entry);
    while (entries.length > maxEntries) {
      entries.shift();
    }
    persist();
    return entry;
  }

  /**
   * Query quarantined events with cursor-based pagination.
   *
   * @param {object} [opts]
   * @param {number} [opts.limit=50]
   * @param {string} [opts.after]
   * @returns {{ data: Array<object>, nextCursor: string | null, total: number } | { error: string }}
   */
  function list({ limit = 50, after } = {}) {
    let startIndex = 0;
    if (after !== undefined && after !== '') {
      const idx = entries.findIndex((item) => item.id === after);
      if (idx === -1) {
        return { error: 'INVALID_CURSOR' };
      }
      startIndex = idx + 1;
    }

    const slice = entries.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + slice.length < entries.length;
    const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

    return {
      data: slice.map((item) => ({ ...item })),
      nextCursor,
      total: entries.length,
    };
  }

  /**
   * Look up a single quarantined event by id.
   *
   * @param {string} id
   */
  function get(id) {
    const found = entries.find((item) => item.id === id);
    return found ? { ...found } : null;
  }

  /**
   * Remove a quarantined event by id.
   *
   * @param {string} id
   * @returns {boolean}
   */
  function remove(id) {
    const idx = entries.findIndex((item) => item.id === id);
    if (idx === -1) {
      return false;
    }
    entries.splice(idx, 1);
    persist();
    return true;
  }

  function size() {
    return entries.length;
  }

  function clear() {
    entries = [];
    if (resolvedPath) {
      try {
        fs.unlinkSync(resolvedPath);
      } catch (err) {
        if (err.code !== 'ENOENT') {
          throw err;
        }
      }
    }
  }

  return {
    record,
    list,
    get,
    remove,
    size,
    clear,
    maxEntries,
    filePath: resolvedPath,
  };
}

const quarantineFilePath = config.indexerStateFile
  ? `${path.resolve(config.indexerStateFile)}.quarantine.json`
  : undefined;

const defaultQuarantine = createQuarantineStore({ filePath: quarantineFilePath });

module.exports = {
  createQuarantineStore,
  defaultQuarantine,
  DEFAULT_MAX_ENTRIES,
  buildQuarantineEntry,
  toRawEvent,
  serializeToBase64Xdr,
  deserializeFromBase64Xdr,
};

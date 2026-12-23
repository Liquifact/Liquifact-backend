'use strict';

/**
 * @fileoverview DocumentStore implementations for invoice PDF uploads.
 *
 * - `createDocumentStore({ maxDocs })`: In-memory LRU store (default).
 * - `createFileDocumentStore({ dir, maxDocs })`: Disk-backed store that persists
 *   PDF bytes as `<sha256>.pdf` and metadata as `<invoiceId>.json` using atomic
 *   writes, validates invoice IDs against `isValidInvoiceId()`, and re-hashes
 *   bytes on read to refuse tampered files.
 *
 * Selected via `DOCUMENT_STORE_DIR` (parsed in `src/config.js`).
 *
 * @module data/documentStore
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { isValidInvoiceId } = require('./memory-adapter');

const DEFAULT_MAX_DOCS = 50;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Create a new in-memory DocumentStore instance.
 * @param {object} [opts]
 * @param {number} [opts.maxDocs=50] - Maximum number of documents to retain.
 * @returns {DocumentStore}
 */
function createDocumentStore({ maxDocs = DEFAULT_MAX_DOCS } = {}) {
  /** Map from invoiceId → { meta, buffer }.
   * Map insertion-order tracks LRU: most-recently used moves to the end.
   * @type {Map<string, { meta: object, buffer: Buffer }>}
   */
  const store = new Map();

  /** Promote an entry to most-recently-used position. */
  function _touch(invoiceId) {
    const entry = store.get(invoiceId);
    if (entry) {
      store.delete(invoiceId);
      store.set(invoiceId, entry);
    }
  }

  /** Evict the least-recently-used entry when over capacity.
   * @returns {string|null} evicted invoice id, or null when nothing was evicted.
   */
  function _evictIfNeeded() {
    if (store.size < maxDocs || store.size === 0) {
      return null;
    }
    const lruKey = store.keys().next().value;
    store.delete(lruKey);
    return lruKey;
  }

  /** Store a document. If the store is full, the LRU entry is evicted first.
   * Calling save() for an existing invoiceId replaces it (idempotent).
   * @param {string} invoiceId
   * @param {{ sha256Hex: string, sizeBytes: number, uploadedAt: string, originalName: string }} meta
   * @param {Buffer} buffer - Raw PDF bytes.
   * @returns {string|null} id of the evicted invoice, or null when nothing was evicted.
   */
  function save(invoiceId, meta, buffer) {
    let evictedId = null;
    if (store.has(invoiceId)) {
      store.delete(invoiceId);
    } else {
      evictedId = _evictIfNeeded();
    }
    store.set(invoiceId, { meta, buffer });
    return evictedId;
  }

  /** Retrieve document metadata without the bytes. */
  function getMeta(invoiceId) {
    const entry = store.get(invoiceId);
    if (!entry) { return null; }
    _touch(invoiceId);
    return entry.meta;
  }

  /** Retrieve the raw PDF buffer. */
  function getBuffer(invoiceId) {
    const entry = store.get(invoiceId);
    if (!entry) { return null; }
    _touch(invoiceId);
    return entry.buffer;
  }

  /** Check whether a document exists for the invoice. */
  function has(invoiceId) {
    return store.has(invoiceId);
  }

  /** Remove a document (useful in tests). */
  function remove(invoiceId) {
    store.delete(invoiceId);
  }

  /** Clear all documents (used by tests). */
  function clear() {
    store.clear();
  }

  /** Number of stored documents. */
  function size() {
    return store.size;
  }

  return { save, getMeta, getBuffer, has, remove, clear, size };
}

/**
 * Atomically write `data` to `targetPath` via a temp file in the same directory.
 * @param {string} dir
 * @param {string} targetPath
 * @param {Buffer|string} data
 */
function writeFileAtomic(dir, targetPath, data) {
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Assert that an invoiceId is valid (prevents path traversal).
 * @param {string} invoiceId
 */
function assertValidInvoiceId(invoiceId) {
  if (!isValidInvoiceId(invoiceId)) {
    const err = new Error(`Invalid invoice ID: "${invoiceId}"`);
    err.code = 'INVALID_INVOICE_ID';
    throw err;
  }
}

/**
 * Create a disk-backed DocumentStore instance.
 *
 * Stores PDF bytes as `<sha256>.pdf` and per-invoice metadata as `<invoiceId>.json`
 * inside `dir`, using atomic writes. Re-hashes bytes on read and refuses to serve
 * any file whose SHA-256 does not match its metadata.
 *
 * @param {object} opts
 * @param {string} opts.dir - Directory for storing PDFs and metadata JSON files.
 * @param {number} [opts.maxDocs=50] - Maximum number of documents to retain (LRU).
 * @returns {DocumentStore}
 */
function createFileDocumentStore({ dir, maxDocs = DEFAULT_MAX_DOCS } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('createFileDocumentStore requires a non-empty dir');
  }

  const rootDir = path.resolve(dir);
  fs.mkdirSync(rootDir, { recursive: true });

  /**
   * LRU index: invoiceId -> sha256Hex (insertion order = LRU -> MRU).
   * Populated from existing metadata files on instantiation.
   * @type {Map<string, string>}
   */
  const index = new Map();

  function _metaPath(invoiceId) {
    assertValidInvoiceId(invoiceId);
    return path.join(rootDir, `${invoiceId}.json`);
  }

  function _pdfPath(sha256Hex) {
    if (typeof sha256Hex !== 'string' || !SHA256_HEX_PATTERN.test(sha256Hex)) {
      const err = new Error('Invalid sha256Hex in document metadata');
      err.code = 'INVALID_DOCUMENT_HASH';
      throw err;
    }
    return path.join(rootDir, `${sha256Hex.toLowerCase()}.pdf`);
  }

  function _readMetaRaw(invoiceId) {
    const filePath = _metaPath(invoiceId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.sha256Hex !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function _touch(invoiceId) {
    const sha = index.get(invoiceId);
    if (sha !== undefined) {
      index.delete(invoiceId);
      index.set(invoiceId, sha);
    }
  }

  function _isHashReferenced(sha256Hex) {
    const target = sha256Hex.toLowerCase();
    for (const hash of index.values()) {
      if (hash === target) {
        return true;
      }
    }
    return false;
  }

  function _unlinkQuietly(filePath) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore
    }
  }

  // Load existing metadata files on startup, ordered by mtime ascending (oldest first)
  (function loadExisting() {
    const entries = fs.readdirSync(rootDir);
    const metaFiles = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) { continue; }
      const invoiceId = name.slice(0, -5);
      if (!isValidInvoiceId(invoiceId)) { continue; }
      const fullPath = path.join(rootDir, name);
      try {
        const stat = fs.statSync(fullPath);
        const meta = _readMetaRaw(invoiceId);
        if (meta && SHA256_HEX_PATTERN.test(meta.sha256Hex)) {
          metaFiles.push({ invoiceId, sha256Hex: meta.sha256Hex.toLowerCase(), mtimeMs: stat.mtimeMs });
        }
      } catch {
        // skip unreadable entries
      }
    }
    metaFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of metaFiles) {
      index.set(entry.invoiceId, entry.sha256Hex);
    }
  }());

  function remove(invoiceId) {
    assertValidInvoiceId(invoiceId);
    const existingHash = index.get(invoiceId) || _readMetaRaw(invoiceId)?.sha256Hex?.toLowerCase();
    index.delete(invoiceId);
    _unlinkQuietly(_metaPath(invoiceId));
    if (existingHash && SHA256_HEX_PATTERN.test(existingHash) && !_isHashReferenced(existingHash)) {
      _unlinkQuietly(_pdfPath(existingHash));
    }
  }

  function _evictIfNeeded() {
    if (index.size >= maxDocs) {
      const lruKey = index.keys().next().value;
      remove(lruKey);
      return true;
    }
    return false;
  }

  function save(invoiceId, meta, buffer) {
    assertValidInvoiceId(invoiceId);
    if (!meta || typeof meta.sha256Hex !== 'string' || !SHA256_HEX_PATTERN.test(meta.sha256Hex)) {
      const err = new Error('Invalid sha256Hex in document metadata');
      err.code = 'INVALID_DOCUMENT_HASH';
      throw err;
    }

    const normalizedHash = meta.sha256Hex.toLowerCase();
    const wasNew = !index.has(invoiceId);
    const previousHash = index.get(invoiceId);
    let evicted = false;

    if (index.has(invoiceId)) {
      index.delete(invoiceId);
    } else {
      evicted = _evictIfNeeded();
    }

    const pdfPath = _pdfPath(normalizedHash);
    writeFileAtomic(rootDir, pdfPath, buffer);

    const metaToStore = { ...meta, sha256Hex: normalizedHash };
    const metaPath = _metaPath(invoiceId);
    writeFileAtomic(rootDir, metaPath, JSON.stringify(metaToStore, null, 2));

    index.set(invoiceId, normalizedHash);

    if (previousHash && previousHash !== normalizedHash && !_isHashReferenced(previousHash)) {
      _unlinkQuietly(_pdfPath(previousHash));
    }

    return wasNew && evicted;
  }

  function getMeta(invoiceId) {
    assertValidInvoiceId(invoiceId);
    const meta = _readMetaRaw(invoiceId);
    if (!meta) {
      index.delete(invoiceId);
      return null;
    }
    _touch(invoiceId);
    return meta;
  }

  function getBuffer(invoiceId) {
    assertValidInvoiceId(invoiceId);
    const meta = _readMetaRaw(invoiceId);
    if (!meta || !SHA256_HEX_PATTERN.test(meta.sha256Hex)) {
      index.delete(invoiceId);
      return null;
    }

    const pdfPath = _pdfPath(meta.sha256Hex);
    if (!fs.existsSync(pdfPath)) {
      return null;
    }

    let buf;
    try {
      buf = fs.readFileSync(pdfPath);
    } catch {
      return null;
    }

    // Re-hash bytes on read and refuse to serve a tampered file.
    const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualHash !== meta.sha256Hex.toLowerCase()) {
      return null;
    }

    _touch(invoiceId);
    return buf;
  }

  function has(invoiceId) {
    assertValidInvoiceId(invoiceId);
    if (!index.has(invoiceId)) {
      return false;
    }
    if (!fs.existsSync(_metaPath(invoiceId))) {
      index.delete(invoiceId);
      return false;
    }
    return true;
  }

  function clear() {
    const ids = Array.from(index.keys());
    for (const id of ids) {
      remove(id);
    }
    index.clear();
  }

  function size() {
    return index.size;
  }

  return { save, getMeta, getBuffer, has, remove, clear, size };
}

/** Singleton store shared across the process lifetime. */
const defaultDocumentStore = config.documentStoreDir
  ? createFileDocumentStore({ dir: config.documentStoreDir })
  : createDocumentStore();

module.exports = {
  createDocumentStore,
  createFileDocumentStore,
  defaultDocumentStore,
};

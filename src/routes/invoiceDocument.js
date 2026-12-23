'use strict';

/**
 * @fileoverview Invoice PDF document upload and retrieval routes.
 *
 * POST   /api/invoices/:id/document       — upload a PDF
 * GET    /api/invoices/:id/document       — download the PDF
 * GET    /api/invoices/:id/document/meta  — metadata + attestation hash
 *
 * Error responses use RFC 7807 `application/problem+json` via `sendProblem`.
 *
 * @module routes/invoiceDocument
 */

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const store = require('../data/store');
const { ACTION, canTransition } = require('../domain/invoice-state');
const { defaultDocumentStore } = require('../data/documentStore');

const { requireRole, assertOwnerOrAdmin, assertCanReadInvoiceDocument } = require('../middleware/auth');
const { auditContext } = require('../audit/middleware');
const { sendProblem } = require('../errors');
const router = express.Router({ mergeParams: true });
router.use(auditContext());

// ── Constants ──────────────────────────────────────────────────────────────

const MAX_DOCUMENT_BYTES = config.maxDocumentBytes; // default 5 MiB, validated in loadConfig

/** PDF magic-byte header: %PDF- */
const PDF_MAGIC = Buffer.from('%PDF-');

/**
 * Blocklist of PDF name objects that indicate active content, auto-run actions,
 * embedded payloads, or external form/data actions.
 */
const UNSAFE_PDF_NAMES = new Set([
  'JavaScript',
  'JS',
  'Launch',
  'OpenAction',
  'AA',
  'EmbeddedFile',
  'RichMedia',
  'SubmitForm',
  'ImportData',
]);

/**
 * Matches PDF name objects per ISO 32000-1 §7.3.5: a leading '/' followed by
 * one or more regular characters (anything other than PDF whitespace or
 * delimiter characters).
 */
// eslint-disable-next-line no-control-regex
const PDF_NAME_RE = /\/([^\x00\t\n\f\r ()<>[\]{}/%]+)/g;

// ── Multer setup (memory storage, single file) ─────────────────────────────

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 },
  fileFilter(_req, _file, cb) {
    cb(null, true);
  },
});

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Sanitise an original filename: strip path traversal, keep only safe chars,
 * cap at 120 characters. Returns a fallback if the result is empty.
 *
 * @param {string} name - Raw filename from the client.
 * @returns {string} Safe filename.
 */
function sanitiseName(name) {
  if (typeof name !== 'string') { return 'document.pdf'; }
  const base = name
    .replace(/[\\/]/g, '')
    .replace(/[^\w.\-\s]/g, '_')
    .trim()
    .slice(0, 120);
  return base || 'document.pdf';
}

/**
 * Decode #xx hexadecimal escapes in a PDF name token (ISO 32000-1 §7.3.5).
 *
 * @param {string} raw - Raw PDF name without the leading '/'.
 * @returns {string} Decoded name.
 */
function decodePdfName(raw) {
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Validate a PDF buffer by magic bytes, trailer, and active-content name scan.
 *
 * @param {Buffer} buf - File bytes.
 * @returns {{ ok: boolean, reason?: string }}
 */
function validatePdf(buf) {
  if (buf.length < 5 || !buf.slice(0, 5).equals(PDF_MAGIC)) {
    return { ok: false, reason: 'File does not start with %PDF- magic bytes' };
  }
  const tail = buf.slice(Math.max(0, buf.length - 1024));
  if (!tail.includes('%%EOF')) {
    return { ok: false, reason: 'File does not contain %%EOF trailer in the last 1 KiB' };
  }
  const content = buf.toString('latin1');
  PDF_NAME_RE.lastIndex = 0;
  let match;
  while ((match = PDF_NAME_RE.exec(content)) !== null) {
    const decoded = decodePdfName(match[1]);
    if (UNSAFE_PDF_NAMES.has(decoded)) {
      return { ok: false, reason: `Unsafe PDF: contains '/${decoded}' action` };
    }
  }
  return { ok: true };
}

// ── Multer error handler helper ────────────────────────────────────────────

function uploadSingle(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) { return next(); }
    if (err.code === 'LIMIT_FILE_SIZE') {
      return sendProblem(req, res, 'FILE_TOO_LARGE', {
        extra: { error: 'PAYLOAD_TOO_LARGE' },
        detail: `File exceeds the ${MAX_DOCUMENT_BYTES} byte limit.`,
      });
    }
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return sendProblem(req, res, 'UPLOAD_ERROR', {
        extra: { error: 'BAD_REQUEST' },
        detail: 'Only one file field named "file" is accepted.',
      });
    }
    return next(err);
  });
}

// ── Routes ─────────────────────────────────────────────────────────────────

/**
 * POST /api/invoices/:id/document
 * Upload a PDF document for an invoice.
 * Rejects a second upload with 409 DOCUMENT_EXISTS unless `?replace=true` is
 * supplied (admin or owning SME only), in which case the existing document is replaced.
 * Always returns 201 on success; when another invoice's document is evicted,
 * that invoice's `document` metadata is cleared and the response carries
 * `warning: DOCUMENT_EVICTED` plus `evictedInvoiceId`.
 */
router.post('/', requireRole('sme', 'admin'), (req, res, next) => {
  const { id } = req.params;
  const invoice = store.get(id);
  if (!invoice) {
    return sendProblem(req, res, 'INVOICE_NOT_FOUND');
  }
  const ownership = assertOwnerOrAdmin(req, res, invoice, { action: 'invoice.document.upload' });
  if (ownership !== true) {
    return ownership;
  }
  return next();
}, uploadSingle, (req, res) => {
  const { id } = req.params;
  const invoice = store.get(id);

  // Invoice must be open
  if (!canTransition(invoice.status, ACTION.UPLOAD_DOCUMENT)) {
    return sendProblem(req, res, 'CONFLICT', {
      extra: { error: 'CONFLICT' },
      detail: `Invoice is '${invoice.status}'; documents can only be uploaded to open invoices.`,
    });
  }

  if (!req.file) {
    return sendProblem(req, res, 'NO_FILE', {
      extra: { error: 'BAD_REQUEST' },
      detail: 'No file received. Send a multipart/form-data request with a "file" field.',
    });
  }

  const buf = req.file.buffer;

  const validation = validatePdf(buf);
  if (!validation.ok) {
    const isUnsafe = validation.reason && validation.reason.startsWith('Unsafe');
    const code = isUnsafe ? 'UNSAFE_PDF' : 'UNSUPPORTED_MEDIA_TYPE';
    return sendProblem(req, res, code, {
      extra: { error: code },
      detail: validation.reason,
    });
  }

  const replace = req.query.replace === 'true';
  if (!replace && defaultDocumentStore.getMeta(id)) {
    return sendProblem(req, res, 'DOCUMENT_EXISTS', {
      extra: { error: 'DOCUMENT_EXISTS' },
      detail: 'A document already exists for this invoice. Pass replace=true to replace it.',
    });
  }

  const sha256Hex = crypto.createHash('sha256').update(buf).digest('hex');

  const evicted = defaultDocumentStore.save(id, {
    sha256Hex,
    sizeBytes: buf.length,
    uploadedAt: new Date().toISOString(),
    originalName: sanitiseName(req.file.originalname),
  }, buf);

  const meta = defaultDocumentStore.getMeta(id);
  invoice.document = meta;

  if (evicted) {
    const evictedInvoice = store.get(evicted);
    if (evictedInvoice) {
      delete evictedInvoice.document;
    }
    return res.status(201).json({
      data: meta,
      warning: 'DOCUMENT_EVICTED',
      evictedInvoiceId: evicted,
    });
  }

  return res.status(201).json({ data: meta });
});

/**
 * Parse an If-None-Match header value and report whether it matches the given ETag.
 */
function etagMatches(header, etag) {
  if (typeof header !== 'string' || header.trim() === '') { return false; }
  if (header.trim() === '*') { return true; }
  const stripWeak = (tag) => tag.trim().replace(/^W\//, '');
  const target = stripWeak(etag);
  return header.split(',').some((candidate) => stripWeak(candidate) === target);
}

/**
 * GET /api/invoices/:id/document
 * Stream the PDF file.
 */
router.get('/', requireRole('sme', 'investor', 'admin'), (req, res) => {
  const { id } = req.params;

  const invoice = store.get(id);
  if (!invoice) {
    return sendProblem(req, res, 'INVOICE_NOT_FOUND');
  }
  const emitter = require('../webhooks/emitter');

  const access = assertCanReadInvoiceDocument(req, res, invoice, { action: 'invoice.document.read' });
  if (access !== true) {
    return access;
  }

  const meta = defaultDocumentStore.getMeta(id);
  emitter.emit('invoice.document_uploaded', {
    invoiceId: id,
    sha256Hex: meta.sha256Hex,
    sizeBytes: meta.sizeBytes,
    uploadedAt: meta.uploadedAt,
    // metadata only — never PDF bytes
  });
  const buf = defaultDocumentStore.getBuffer(id);

  if (!buf || !meta) {
    return sendProblem(req, res, 'DOCUMENT_NOT_FOUND');
  }

  const safeName = sanitiseName(meta.originalName);
  const etag = `"${meta.sha256Hex}"`;

  res.set('ETag', etag);
  res.set('X-Content-Type-Options', 'nosniff');

  if (etagMatches(req.get('If-None-Match'), etag)) {
    return res.status(304).end();
  }

  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${safeName}"`);
  res.set('Content-Length', String(buf.length));

  return res.send(buf);
});

/**
 * GET /api/invoices/:id/document/meta
 * Return document metadata and attestation hash for on-chain binding.
 */
router.get('/meta', requireRole('sme', 'investor', 'admin'), (req, res) => {
  const { id } = req.params;

  const invoice = store.get(id);
  if (!invoice) {
    return sendProblem(req, res, 'INVOICE_NOT_FOUND');
  }

  const access = assertCanReadInvoiceDocument(req, res, invoice, { action: 'invoice.document.meta' });
  if (access !== true) {
    return access;
  }

  const meta = defaultDocumentStore.getMeta(id);
  if (!meta) {
    return sendProblem(req, res, 'DOCUMENT_NOT_FOUND');
  }

  return res.json({
    data: {
      ...meta,
      attestationHash: meta.sha256Hex,
    },
  });
});

module.exports = router;
module.exports.sanitiseName = sanitiseName;
module.exports.validatePdf = validatePdf;

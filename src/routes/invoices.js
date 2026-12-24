'use strict';

const express = require('express');
const config = require('../config');
const { Address, StrKey } = require('@stellar/stellar-sdk');
const store = require('../data/store');
const { auditContext } = require('../audit/middleware');
const contributions = require('../data/contributions');
const { REFUND_STATUS, REFUND_SOURCE, presentRefund, announceRefunds } = require('../domain/refunds');
const { toMinor, fromMinor, couponMinor, daysBetween, daysToMaturity, annualisedBps, payoutTotals } = require('../domain/returns');
const { daysOverdue } = require('../domain/invoice-overdue');
const { todayAsIso } = require('../utils/clock');
const { STATUS, ACTION, canTransition, allowedActions } = require('../domain/invoice-state');
const { ApiError, badRequest, notFound, conflict, unprocessable, sendProblem } = require('../errors');
const { parseInvoiceQuery, queryInvoices, InvoiceQueryError } = require('../services/invoice-query');
const { requireAdminToken } = require('../middleware/require-admin-token');
const escrowReader = require('./escrow');
const { decodeEscrow } = require('../stellar/escrow-decoder');
const contractReader = require('../stellar/contract-reader');
const { decodeEscrow } = require('../stellar/escrow-decoder');
const { CreateInvoiceBody, FundInvoiceBodyShape, InvoiceIdParam } = require('../schemas');
const { validate } = require('../middleware/validate');
const emitter = require('../webhooks/emitter');
const { parseAmount, formatAmount } = require('../lib/money');
const { presentInvoice } = require('../domain/invoice-presenter');
const idempotency = require('../middleware/idempotency');
const { mutatingLimiter } = require('../middleware/rate-limit');
const { requireRole, assertOwnerOrAdmin } = require('../middleware/auth');
const smes = require('../data/smes');

const router = express.Router();
router.use(auditContext());

/**
 * Builds a strong ETag from an invoice's version.
 *
 * @param {object} invoice invoice record
 * @returns {string} quoted strong ETag
 */
function etagFor(invoice) {
  return `"${invoice.id}-v${invoice.version || 0}"`;
}

/**
 * Checks an If-Match precondition against the invoice's current version.
 *
 * @param {import('express').Request} req request
 * @param {object} invoice current invoice record
 * @returns {{ status: number, code: string }|null} rejection, or null when accepted
 */
function checkIfMatch(req, invoice) {
  const header = req.get('If-Match');
  if (header === undefined || header === '') {
    if (config.requireIfMatch) {
      return { status: 428, code: 'PRECONDITION_REQUIRED' };
    }
    return null;
  }
  const candidates = header.split(',').map((s) => s.trim());
  if (candidates.includes('*') || candidates.includes(etagFor(invoice))) {
    return null;
  }
  return { status: 412, code: 'PRECONDITION_FAILED' };
}

/**
 * Sends a precondition rejection as problem+json and records the audit entry.
 *
 * @param {import('express').Request} req request
 * @param {import('express').Response} res response
 * @param {{ status: number, code: string }} rejection precondition failure
 * @param {string} action audit action
 * @returns {import('express').Response} response
 */
function rejectPrecondition(req, res, rejection, action) {
  req.audit({
    action,
    resourceType: 'invoice',
    resourceId: req.params.id,
    outcome: 'rejected',
    statusCode: rejection.status,
    metadata: { code: rejection.code },
  });
  return sendProblem(req, res, rejection.code, { status: rejection.status });
}

/**
 * Returns the next actions a client may offer for an invoice. Fund is removed
 * once the invoice is past its due date, matching POST /:id/fund.
 * Adds computed capacity and overdue fields to an invoice representation.
 * @returns {string[]} allowed action names
 */
function nextActions(invoice) {
  const actions = [...allowedActions(invoice.status)];
  if (actions.includes(ACTION.FUND) && daysToMaturity(invoice.dueDate) <= 0) {
    return actions.filter((action) => action !== ACTION.FUND);
  }
  return actions;
}

/**
 * Adds the computed remainingCapacity and allowedActions fields to an invoice
 * representation.
 *
 * @param {object} invoice invoice record
 * @returns {object} invoice with remainingCapacity and allowedActions
 * @returns {object} invoice with derived representation fields
  return {
    ...invoice,
    version: invoice.version || 0,
    remainingCapacity: formatAmount(store.remaining(invoice)),
    decimals: 7,
    allowedActions: nextActions(invoice),
  };
  const today = todayAsIso();
  const overdueDays = daysOverdue(invoice, today);
  return {
    ...invoice,
    version: invoice.version || 0,
    remainingCapacity: formatAmount(store.remaining(invoice)),
    decimals: 7,
    overdue: overdueDays > 0,
    daysOverdue: overdueDays,
  };

 * Maps a parsed CreateInvoiceBody to the stored invoice fields (trim,
 * uppercase currency, defaults: yieldBps 800, currency USDC).
 *
 * @param {object} d parsed CreateInvoiceBody
 * @returns {object} invoice fields
 */
function toInvoiceValue(d) {
  const invoiceNumber = typeof d.invoiceNumber === 'string' ? d.invoiceNumber.trim() : undefined;
  return {
    ...(typeof d.sme === 'string' ? { sme: d.sme.trim() } : {}),
    ...(d.smeId ? { smeId: d.smeId } : {}),
    debtor: d.debtor.trim(),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    smeAddress: typeof d.smeAddress === 'string' ? d.smeAddress : null,
    amountMinor: parseAmount(d.amount),
    currency: typeof d.currency === 'string' ? d.currency.toUpperCase().slice(0, 12) : 'USDC',
    yieldBps: d.yieldBps == null ? 800 : d.yieldBps,
    dueDate: d.dueDate,
    confirmNotDuplicate: d.confirmNotDuplicate === true,
  };
}

/**
 * Validates a create-invoice payload (backward-compatible wrapper around the
 * CreateInvoiceBody zod schema).
 *
 * @param {object} body request body
 * @returns {{ value?: object, errors?: string[] }} validated fields or errors
 */
function validateInvoice(body) {
  const result = CreateInvoiceBody.safeParse(body || {});
  if (!result.success) {
    return { errors: [...new Set(result.error.issues.map((i) => i.message))] };
  }
  return { value: toInvoiceValue(result.data) };
}

/**
 * Returns whether an invoice's linked SME is not eligible for funding.
 *
 * @param {object} invoice invoice record
 * @returns {boolean} true when the linked SME is suspended or rejected
 */
function hasUnfundableSme(invoice) {
  if (!invoice.smeId) {
    return false;
  }
  const sme = smes.getSme(invoice.smeId);
  return sme?.status === 'suspended' || sme?.status === 'rejected';
}

const idParam = (audit) => validate({ params: InvoiceIdParam, audit });

router.get('/', (req, res) => {
  try {
    const query = parseInvoiceQuery(req.query);
    const page = queryInvoices(store.list(), query);
    return res.json({ ...page, data: page.data.map(presentInvoice) });
  } catch (error) {
    if (!(error instanceof InvoiceQueryError)) {
      throw error;
    }
    const fieldErrors = Object.entries(error.details || {}).map(([field, message]) => ({ field, message }));
    // Keep the parameter-keyed `details` map existing clients rely on, alongside RFC 7807 `errors`.
    throw new ApiError(400, error.code, error.message, { errors: fieldErrors, extra: { details: error.details } });
  }
});

router.get('/:id', idParam(), (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    throw notFound('INVOICE_NOT_FOUND');
  }
  res.set('ETag', etagFor(invoice));
  return res.json({ data: presentInvoice(invoice) });
});

const ALLOWLIST_CACHE_LIMIT = 1000;
const allowlistCache = new Map();

/**
 * Returns whether on-chain allowlist enforcement is active.
 * Respects runtime `ALLOWLIST_CHECK` override as well as startup `config.allowlistCheck`.
 *
 * @returns {boolean}
 */
function isAllowlistCheckEnabled() {
  const raw = process.env.ALLOWLIST_CHECK;
  if (raw !== undefined && raw.trim() !== '') {
    return raw.trim().toLowerCase() !== 'off';
  }
  return config.allowlistCheck !== 'off';
}

/**
 * Checks whether an investor is eligible to fund an escrow contract, with a
 * short-TTL per-(contract, investor) cache. Throws on RPC failure (never cached).
 *
 * @param {string} contractId Stellar escrow contract ID
 * @param {string} investor Stellar investor public key
 * @returns {Promise<{ active: boolean, allowlisted: boolean, eligible: boolean, cached: boolean }>}
 */
async function checkAllowlist(contractId, investor) {
  const ttlMs = config.allowlistCacheTtlMs ?? 15000;
  const cacheKey = `${contractId}:${investor}`;
  const now = Date.now();
  if (ttlMs > 0) {
    const cached = allowlistCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { ...cached.value, cached: true };
    }
    allowlistCache.delete(cacheKey);
  }
  const active = Boolean(await contractReader.simulateRead('is_allowlist_active', [], { contractId, timeoutMs: 5000 }));
  let allowlisted = false;
  if (active) {
    const addressScVal = new Address(investor).toScVal();
    allowlisted = Boolean(await contractReader.simulateRead('is_investor_allowlisted', [addressScVal], { contractId, timeoutMs: 5000 }));
  }
  const value = { active, allowlisted, eligible: !active || allowlisted };
  if (ttlMs > 0) {
    allowlistCache.delete(cacheKey);
    allowlistCache.set(cacheKey, { value, expiresAt: Date.now() + ttlMs });
    while (allowlistCache.size > ALLOWLIST_CACHE_LIMIT) {
      allowlistCache.delete(allowlistCache.keys().next().value);
    }
  }
  return { ...value, cached: false };
}

router.get('/:id/quote', idParam(), async (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    throw notFound('INVOICE_NOT_FOUND');
  }
  if (hasUnfundableSme(invoice)) {
    req.audit({
      action: 'invoice.quote',
      resourceType: 'invoice',
      resourceId: req.params.id,
      outcome: 'rejected',
      statusCode: 409,
      metadata: { error: 'SME_SUSPENDED' },
    });
    throw conflict('SME_SUSPENDED');
  }
  if (!canTransition(invoice.status, ACTION.FUND)) {
    throw conflict('INVOICE_NOT_OPEN');
  }
  const { amount, asOf, investor } = req.query;
  if (typeof amount !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(amount)) {
    throw badRequest('INVALID_AMOUNT');
  }
  if (investor !== undefined && (typeof investor !== 'string' || !StrKey.isValidEd25519PublicKey(investor))) {
    throw badRequest('INVALID_INVESTOR_ADDRESS');
  }
  const parsedAsOf = typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf)
    ? new Date(`${asOf}T00:00:00.000Z`)
    : null;
  if (asOf !== undefined && (!parsedAsOf || Number.isNaN(parsedAsOf.getTime()) || parsedAsOf.toISOString().slice(0, 10) !== asOf)) {
    throw badRequest('INVALID_AS_OF');
  }
  let principalMinor;
  let capacityMinor;
  try {
    principalMinor = toMinor(amount);
    capacityMinor = store.remaining(invoice);
  } catch {
    throw badRequest('INVALID_AMOUNT');
  }
  if (principalMinor <= 0n) {
    throw badRequest('INVALID_AMOUNT');
  }
  if (principalMinor > capacityMinor) {
    throw unprocessable('EXCEEDS_CAPACITY');
  }
  const quoteAsOf = asOf || new Date().toISOString().slice(0, 10);
  const daysToMaturity = daysBetween(quoteAsOf, invoice.dueDate);
  if (daysToMaturity <= 0) {
    throw conflict('INVOICE_MATURED');
  }
  const coupon = couponMinor(principalMinor, invoice.yieldBps);
  const { simpleAnnualisedBps, effectiveAnnualisedBps } = annualisedBps(invoice.yieldBps, daysToMaturity);
  const response = {
    invoiceId: invoice.id,
    currency: invoice.currency,
    principal: fromMinor(principalMinor),
    yieldBps: invoice.yieldBps,
    coupon: fromMinor(coupon),
    payout: fromMinor(principalMinor + coupon),
    protocolFeeBps: config.protocolFeeBps,
    daysToMaturity,
    simpleAnnualisedBps,
    effectiveAnnualisedBps,
    maturity: invoice.dueDate,
    asOf: quoteAsOf,
  };
  if (investor !== undefined) {
    if (invoice.escrowContractId && isAllowlistCheckEnabled()) {
      try {
        const result = await checkAllowlist(invoice.escrowContractId, investor);
        response.eligibility = {
          checked: true,
          active: result.active,
          allowlisted: result.allowlisted,
          eligible: result.eligible,
        };
      } catch {
        response.eligibility = {
          checked: false,
          eligible: null,
          reason: 'ALLOWLIST_UNAVAILABLE',
        };
      }
    } else {
      response.eligibility = {
        checked: false,
        active: false,
        allowlisted: null,
        eligible: true,
      };
    }
  }
  return res.json(response);
});

/**
 * Resolves the SME identity of a new invoice.
 *
 * With REQUIRE_SME_VERIFICATION=true an smeId is required, the SME must be
 * verified, and `sme`/`smeAddress` always come from the SME record (client
 * values are ignored, so an invoice cannot impersonate another SME). Without
 * the flag, an smeId is optional; when given, it must exist and fills in any
 * identity fields the client left out.
 *
 * An SME API key bound to an SME id may only create invoices for that SME.
 * When the body omits smeId, the bound SME id is used. Unbound SME keys keep
 * the legacy behaviour unless REQUIRE_SME_KEY_BINDING=true is set.
 *
 * @param {object} value validated invoice fields (mutated)
 * @param {{ role?: string, smeId?: string }|null} [principal] authenticated principal
 * @returns {{ status: number, error: string, code: string, problem?: boolean }|null} rejection, or null when accepted
 */
function applySmeIdentity(value, principal = null) {
  const enforce = config.isSmeVerificationRequired();
  const envBinding =
    process.env.REQUIRE_SME_KEY_BINDING !== undefined
      ? process.env.REQUIRE_SME_KEY_BINDING === 'true'
      : config.requireSmeKeyBinding === true;
  const boundSmeId =
    principal?.role === 'sme' && typeof principal.smeId === 'string' && principal.smeId
      ? principal.smeId
      : null;

  if (principal?.role === 'sme' && !boundSmeId && envBinding) {
    return {
      status: 403,
      error: 'SME API keys must be bound to an SME when REQUIRE_SME_KEY_BINDING=true',
      code: 'SME_KEY_BINDING_REQUIRED',
      problem: true,
    };
  }
  if (boundSmeId) {
    if (value.smeId === undefined || value.smeId === null || value.smeId === '') {
      value.smeId = boundSmeId;
    } else if (value.smeId !== boundSmeId) {
      return {
        status: 403,
        error: 'API key is bound to a different SME',
        code: 'SME_KEY_MISMATCH',
        problem: true,
      };
    }
  }

  if (enforce && !value.smeId) {
    return { status: 400, error: 'smeId is required when SME verification is enabled', code: 'SME_ID_REQUIRED' };
  }
  if (!value.smeId) {
    return null;
  }
  const sme = smes.getSme(value.smeId);
  if (!sme) {
    return { status: 404, error: 'SME not found', code: 'SME_NOT_FOUND' };
  }
  if (enforce) {
    if (sme.status !== 'verified') {
      return { status: 403, error: 'Only verified SMEs may create invoices', code: 'SME_NOT_VERIFIED' };
    }
    value.sme = sme.legalName;
    value.smeAddress = sme.stellarAddress;
    return null;
  }
  if (value.sme === undefined) {
    value.sme = sme.legalName;
  }
  if (value.smeAddress === null) {
    value.smeAddress = sme.stellarAddress;
  }
  return null;
}

/**
 * Fills the bound SME id into a create-invoice body that omits smeId, before
 * schema validation requires an SME (name or id). Mismatched ids are left in
 * place so applySmeIdentity() can reject them with SME_KEY_MISMATCH.
 *
 * @param {import('express').Request} req request
 * @param {import('express').Response} _res response
 * @param {import('express').NextFunction} next next middleware
 * @returns {void}
 */
function defaultBoundSmeId(req, _res, next) {
  const principal = req.principal;
  if (
    principal?.role === 'sme' &&
    typeof principal.smeId === 'string' &&
    principal.smeId &&
    req.body &&
    typeof req.body === 'object' &&
    !Array.isArray(req.body)
  ) {
    const hasSmeId = req.body.smeId !== undefined && req.body.smeId !== null && req.body.smeId !== '';
    if (!hasSmeId) {
      req.body = { ...req.body, smeId: principal.smeId };
    }
  }
  next();
}

router.post('/', mutatingLimiter, requireRole('sme', 'admin'), idempotency, defaultBoundSmeId, validate({ body: CreateInvoiceBody, audit: 'invoice.create', fieldCodes: { amount: 'INVALID_AMOUNT' } }), (req, res) => {
  // Record the opaque API key id that created the invoice (safe to return publicly).
  const value = { ...toInvoiceValue(req.validatedBody), createdBy: req.principal.keyId };
  const smeRejection = applySmeIdentity(value, req.principal);
  if (smeRejection) {
    req.audit({
      action: 'invoice.create',
      resourceType: 'invoice',
      outcome: 'rejected',
      statusCode: smeRejection.status,
      metadata: { code: smeRejection.code, smeId: value.smeId || null },
    });
    if (smeRejection.problem) {
      return sendProblem(req, res, smeRejection.code, {
        status: smeRejection.status,
        detail: smeRejection.error,
        extra: { error: smeRejection.error },
      });
    }
    return sendProblem(req, res, smeRejection.code, {
      status: smeRejection.status,
      detail: smeRejection.error,
    });
  }
  let invoice;
  try {
    invoice = store.create(value);
  } catch (error) {
    if (!(error instanceof store.DuplicateInvoiceError)) {
      throw error;
    }
    req.audit({
      action: 'invoice.create',
      resourceType: 'invoice',
      outcome: 'rejected',
      statusCode: 409,
      metadata: { code: error.code, existingId: error.existingId },
    });
    return sendProblem(req, res, error.code, {
      status: 409,
      extra: { existingId: error.existingId },
    });
  }
  req.audit({
    action: 'invoice.create',
    resourceType: 'invoice',
    resourceId: invoice.id,
    outcome: 'success',
    statusCode: 201,
    after: invoice,
  });
  emitter.emit('invoice.created', presentInvoice(invoice));
  return res.status(201).json({ data: presentInvoice(invoice) });
});

router.post('/:id/fund', mutatingLimiter, requireRole('investor', 'admin'), idempotency, validate({ params: InvoiceIdParam, body: FundInvoiceBodyShape, audit: 'invoice.fund' }), async (req, res) => {
  const record = (details) =>
    req.audit({ action: 'invoice.fund', resourceType: 'invoice', resourceId: req.params.id, ...details });
  const reject = (statusCode, error, details, extra = {}) => {
    record({ outcome: 'rejected', statusCode, metadata: { error, ...details.metadata }, before: details.before });
    const { code: extraCode, ...rest } = extra;
    const isCode = /^[A-Z_]+$/.test(error);
    const code = extraCode || (isCode ? error : { 404: 'INVOICE_NOT_FOUND', 409: 'INVOICE_NOT_OPEN' }[statusCode]);
    return sendProblem(req, res, code, {
      status: statusCode,
      detail: isCode ? undefined : error,
      extra: Object.keys(rest).length ? rest : undefined,
    });
  };

  const invoice = store.get(req.params.id);
  if (!invoice) {
    return reject(404, 'Invoice not found', {});
  }
  const body = req.body || {};
  const { amount, investor } = body;
  const before = { fundedAmount: invoice.fundedAmount, status: invoice.status };
  const requested = {
    requestedAmount: (typeof amount === 'number' && Number.isFinite(amount)) || typeof amount === 'string' ? amount : null,
    requestedAmountType: typeof amount,
  };
  const preconditionRejection = checkIfMatch(req, invoice);
  if (preconditionRejection) {
    return rejectPrecondition(req, res, preconditionRejection, 'invoice.fund');
  }
  if (hasUnfundableSme(invoice)) {
    return reject(409, 'SME_SUSPENDED', { before, metadata: requested });
  }
  if (investor === undefined || investor === null || investor === '') {
    return reject(400, 'INVESTOR_REQUIRED', { before, metadata: requested });
  }
  if (typeof investor !== 'string' || !StrKey.isValidEd25519PublicKey(investor)) {
    return reject(400, 'INVALID_INVESTOR_ADDRESS', { before, metadata: requested });
  }
  if (invoice.smeAddress && investor === invoice.smeAddress) {
    return reject(422, 'SELF_FUNDING_NOT_ALLOWED', { before, metadata: requested });
  }
  // Money is parsed into bigint minor units (7 decimals); floats never touch the arithmetic.
  let amountMinor;
  try {
    amountMinor = parseAmount(amount);
  } catch {
    return reject(400, 'amount must be a positive amount with at most 7 fractional digits', { before, metadata: requested }, { code: 'INVALID_AMOUNT' });
  }
  if (amountMinor > invoice.amountMinor) {
    return reject(400, 'amount must not exceed the invoice face value', { before, metadata: requested }, {
      code: 'INVALID_AMOUNT',
    });
  }
  if (!canTransition(invoice.status, ACTION.FUND)) {
    return reject(409, `Invoice is ${invoice.status}; only open invoices can be funded`, {
      before,
      metadata: requested,
    });
  }
  const currentDaysToMaturity = daysToMaturity(invoice.dueDate);
  if (currentDaysToMaturity <= 0) {
    return reject(409, 'INVOICE_MATURED', { before, metadata: requested });
  }

  // Contributions are accepted in full or rejected; allowPartial explicitly caps at remaining capacity.
  const remainingMinor = store.remaining(invoice);
  const remainingCapacity = formatAmount(remainingMinor);
  let acceptedMinor = amountMinor;
  if (amountMinor > remainingMinor) {
    if (body.allowPartial !== true) {
      return reject(422, 'Contribution exceeds remaining capacity', {
        before,
        metadata: { ...requested, remainingCapacity },
      }, { code: 'FUNDING_EXCEEDS_CAPACITY', remainingCapacity });
    }
    acceptedMinor = remainingMinor;
  }

  let allowlistMeta;
  if (invoice.escrowContractId && isAllowlistCheckEnabled()) {
    let allowlist;
    try {
      allowlist = await checkAllowlist(invoice.escrowContractId, investor);
    } catch (err) {
      return reject(503, 'ALLOWLIST_UNAVAILABLE', {
        before,
        metadata: { ...requested, investor, contractId: invoice.escrowContractId, reason: err.message },
      });
    }
    if (!allowlist.eligible) {
      return reject(403, 'INVESTOR_NOT_ALLOWLISTED', {
        before,
        metadata: { ...requested, investor, contractId: invoice.escrowContractId, allowlistActive: allowlist.active },
      });
    }
    allowlistMeta = {
      allowlistChecked: true,
      allowlistActive: allowlist.active,
      allowlistEligible: true,
      allowlistCached: allowlist.cached,
    };
  }

  const partial = acceptedMinor !== amountMinor;
  const accepted = formatAmount(acceptedMinor);
  const rejected = formatAmount(amountMinor - acceptedMinor);
  const wasFunded = invoice.status === STATUS.FUNDED;
  const updated = store.fund(invoice, acceptedMinor, investor);
  // Emit funding_received for every contribution; emit funded when status flips to funded
  emitter.emit('invoice.funding_received', presentInvoice(updated));
  if (!wasFunded && updated.status === STATUS.FUNDED) {
    emitter.emit('invoice.funded', presentInvoice(updated));
  }
  record({
    outcome: 'success',
    statusCode: 200,
    before,
    after: { fundedAmount: updated.fundedAmount, status: updated.status },
    metadata: {
      ...(partial ? { ...requested, accepted, rejected } : requested),
      ...(allowlistMeta || {}),
    },
  });
  if (partial) {
    return res.json({ data: presentInvoice(updated), accepted, rejected });
  }
  return res.json({ data: presentInvoice(updated) });
});

router.get('/:id/contributions', idParam(), (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    throw notFound('INVOICE_NOT_FOUND');
  }

  let limit = 50;
  if (req.query.limit !== undefined) {
    limit = Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw badRequest('INVALID_LIMIT');
    }
  }

  const all = contributions.listByInvoice(invoice.id);
  let startIndex = 0;
  if (req.query.cursor) {
    const idx = all.findIndex((c) => c.id === req.query.cursor);
    if (idx === -1) {
      throw badRequest('INVALID_CURSOR');
    }
    startIndex = idx + 1;
  }

  const page = all.slice(startIndex, startIndex + limit);
  const data = page.map((c) => ({
    investor: c.investor,
    amount: formatAmount(c.amountMinor),
    createdAt: c.createdAt,
  }));

  const uniqueInvestors = new Set(all.map((c) => c.investor)).size;
  const totalFunded = invoice.fundedAmount;

  const nextCursor = startIndex + limit < all.length && page.length > 0 ? page[page.length - 1].id : null;

  const response = {
    data,
    totals: {
      funded: totalFunded,
      investors: uniqueInvestors,
    },
    decimals: 7,
  };
  if (nextCursor) {
    response.nextCursor = nextCursor;
  }

  return res.json(response);
});

router.get('/:id/payouts', idParam(), (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    throw notFound('INVOICE_NOT_FOUND');
  }
  const allocations = store.listPayouts(invoice.id);
  return res.json({
    invoiceId: invoice.id,
    status: invoice.status,
    currency: invoice.currency,
    data: allocations.map((a) => ({
      investor: a.investor,
      principal: formatAmount(a.principalMinor),
      coupon: formatAmount(a.couponMinor),
      fee: formatAmount(a.feeMinor),
      payout: formatAmount(a.payoutMinor),
      createdAt: a.createdAt,
      claimed: a.claimed,
      claimedAt: a.claimedAt,
      claimTxHash: a.claimTxHash,
    })),
    totals: payoutTotals(allocations),
    decimals: 7,
  });
});

/**
 * Builds an audit-recording helper for a status transition route.
 *
 * @param {import('express').Request} req request carrying `req.audit`
 * @param {import('express').Response} res response
 * @param {string} action audit action name, e.g. "invoice.settle"
 * @returns {{ reject: Function, success: Function }} helpers that record and respond
 */
function transitionAudit(req, res, action) {
  const record = (details) => req.audit({ action, resourceType: 'invoice', resourceId: req.params.id, ...details });
  return {
    reject(statusCode, error, before = null, code = null, extra = undefined, metadata = undefined) {
      const resolvedCode = code || (statusCode === 404 ? 'INVOICE_NOT_FOUND' : 'INVALID_STATE_TRANSITION');
      record({ outcome: 'rejected', statusCode, before, metadata: { error, ...(metadata || {}) } });
      return sendProblem(req, res, resolvedCode, { status: statusCode, detail: error, extra });
    },
    success(before, updated, metadata = undefined) {
      const entry = { outcome: 'success', statusCode: 200, before, after: { fundedAmount: updated.fundedAmount, status: updated.status } };
      if (metadata !== undefined) {
        entry.metadata = metadata;
      }
      record(entry);
    success(before, updated, metadata) {
      record({
        outcome: 'success',
        statusCode: 200,
        before,
        after: { fundedAmount: updated.fundedAmount, status: updated.status },
        ...(metadata ? { metadata } : {}),
      });
      return res.json({ data: presentInvoice(updated) });
    },
  };
}

/**
 * Checks linked on-chain escrow status before allowing settle/cancel transitions.
 * Unlinked invoices pass immediately. Admins may override mismatches with
 * `{ force: true, reason: "..." }`, which is recorded in the audit log.
 */
async function verifyEscrowForTransition(req, res, invoice, action, audit, before) {
  if (!invoice.escrowContractId) {
    return { ok: true, metadata: undefined };
  }
  let escrow;
  try {
    const raw = await readEscrow(invoice.escrowContractId);
    escrow = decodeEscrow(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read linked escrow on chain';
    audit.reject(503, `Failed to read linked escrow state: ${msg}`, before, 'ESCROW_READ_FAILED');
    return { ok: false };
  }

  const fundedStroops = BigInt(escrow.fundedAmount || '0');
  const permitted = action === ACTION.SETTLE
    ? escrow.status === 'settled'
    : (escrow.status === 'cancelled' || (escrow.status === 'open' && fundedStroops === 0n));

  if (permitted) {
    return { ok: true, metadata: { onChainStatus: escrow.status } };
  }

  const body = req.body || {};
  const isAdmin = req.principal?.role === 'admin';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (isAdmin && body.force === true && reason.length > 0) {
    return {
      ok: true,
      metadata: {
        forced: true,
        forceReason: reason,
        onChainStatus: escrow.status,
      },
    };
  }

  const expected = action === ACTION.SETTLE ? 'settled' : 'cancelled (or open with zero funded amount)';
  audit.reject(
    409,
    `Linked escrow is ${escrow.status}; expected ${expected}`,
    before,
    'ESCROW_STATE_MISMATCH',
    { onChainStatus: escrow.status },
    { onChainStatus: escrow.status },
  );
  return { ok: false };
}

router.post('/:id/settle', mutatingLimiter, requireRole('admin'), idParam('invoice.settle'), async (req, res) => {
router.post('/:id/settle', mutatingLimiter, requireRole('admin'), idParam('invoice.settle'), async (req, res) => {
  const audit = transitionAudit(req, res, 'invoice.settle');
  const invoice = store.get(req.params.id);
  if (!invoice) {
    return audit.reject(404, 'Invoice not found');
  }
  const preconditionRejection = checkIfMatch(req, invoice);
  if (preconditionRejection) {
    return rejectPrecondition(req, res, preconditionRejection, 'invoice.settle');
  }
  const before = { fundedAmount: invoice.fundedAmount, status: invoice.status };
  if (!canTransition(invoice.status, ACTION.SETTLE)) {
    return audit.reject(409, `Invoice is ${invoice.status}; only funded invoices can be settled`, before);
  }

  const { force, reason } = req.body || {};
  const forceValid = force === true && typeof reason === 'string' && reason.trim() !== '';
  let escrow;
  if (invoice.escrowContractId) {
    escrow = await readLinkedEscrowState(req, res, 'invoice.settle', invoice);
    if (escrow === null) {
      return; // 503 ESCROW_READ_FAILED already sent
    }
    if (escrow.status !== 'settled' && !forceValid) {
      req.audit({
        action: 'invoice.settle',
        resourceType: 'invoice',
        resourceId: invoice.id,
        outcome: 'rejected',
        statusCode: 409,
        metadata: { code: 'ESCROW_STATE_MISMATCH', escrowStatus: escrow.status },
      });
      return sendProblem(req, res, 'ESCROW_STATE_MISMATCH', {
        status: 409,
        detail: `Linked escrow is ${escrow.status}; invoice cannot be settled until the escrow is settled on-chain`,
        extra: { escrowStatus: escrow.status },
      });
    }
  }

  const escrowCheck = await verifyEscrowForTransition(req, res, invoice, ACTION.SETTLE, audit, before);
  if (!escrowCheck.ok) {
    return undefined;
  }
  const updated = store.settle(invoice);
  return audit.success(before, updated, escrowCheck.metadata);
  emitter.emit('invoice.settled', presentInvoice(updated));
  const metadata = { payouts: payoutTotals(store.listPayouts(updated.id)) };
  if (invoice.escrowContractId) {
    metadata.escrowStatus = escrow.status;
  }
  if (forceValid) {
    metadata.force = true;
    metadata.reason = reason.trim();
  }
  return audit.success(before, updated, metadata);
});

router.post('/:id/cancel', mutatingLimiter, requireRole('sme', 'admin'), idParam('invoice.cancel'), async (req, res) => {
  const audit = transitionAudit(req, res, 'invoice.cancel');
  const invoice = store.get(req.params.id);
  if (!invoice) {
    return audit.reject(404, 'Invoice not found');
  }
  const preconditionRejection = checkIfMatch(req, invoice);
  if (preconditionRejection) {
    return rejectPrecondition(req, res, preconditionRejection, 'invoice.cancel');
  }
  const before = { fundedAmount: invoice.fundedAmount, status: invoice.status };
  const ownership = assertOwnerOrAdmin(req, res, invoice, { action: 'invoice.cancel', before });
  if (ownership !== true) {
    return ownership;
  }
  if (!canTransition(invoice.status, ACTION.CANCEL)) {
    return audit.reject(409, `Invoice is ${invoice.status}; only open or funded invoices can be cancelled`, before);
  }
  const escrowCheck = await verifyEscrowForTransition(req, res, invoice, ACTION.CANCEL, audit, before);
  if (!escrowCheck.ok) {
    return undefined;
  }
  return audit.success(before, updated, escrowCheck.metadata);

  const { force, reason } = req.body || {};
  const forceValid = force === true && typeof reason === 'string' && reason.trim() !== '';
  let escrow;
  if (invoice.escrowContractId) {
    escrow = await readLinkedEscrowState(req, res, 'invoice.cancel', invoice);
    if (escrow === null) {
      return; // 503 ESCROW_READ_FAILED already sent
    }
    const fundedAmountMinor = BigInt(escrow.fundedAmount);
    const onChainCancelled = escrow.status === 'cancelled';
    const openAndUnfunded = escrow.status === 'open' && fundedAmountMinor === 0n;
    if (!onChainCancelled && !openAndUnfunded && !forceValid) {
      req.audit({
        action: 'invoice.cancel',
        resourceType: 'invoice',
        resourceId: invoice.id,
        outcome: 'rejected',
        statusCode: 409,
        metadata: { code: 'ESCROW_STATE_MISMATCH', escrowStatus: escrow.status },
      });
      return sendProblem(req, res, 'ESCROW_STATE_MISMATCH', {
        status: 409,
        detail: `Linked escrow is ${escrow.status} (funded ${escrow.fundedAmountDecimal}); invoice cannot be cancelled until the escrow is cancelled on-chain`,
        extra: { escrowStatus: escrow.status, fundedAmountDecimal: escrow.fundedAmountDecimal },
      });
    }
  }

  const updated = store.cancel(invoice, { source: REFUND_SOURCE.API });
  emitter.emit('invoice.cancelled', presentInvoice(updated));
  announceRefunds(presentInvoice(updated), store.listRefundsByInvoice(updated.id), { emitter, audit: req.audit });
  const metadata = {};
  if (invoice.escrowContractId) {
    metadata.escrowStatus = escrow.status;
  }
  if (forceValid) {
    metadata.force = true;
    metadata.reason = reason.trim();
  }
  return audit.success(before, updated, metadata);
});

router.get('/:id/refunds', idParam(), (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    throw notFound('INVOICE_NOT_FOUND');
  }
  return res.json({ data: store.listRefundsByInvoice(invoice.id).map(presentRefund), decimals: 7 });
});

router.post('/:id/refunds/:refundId/complete', mutatingLimiter, requireRole('admin'), idParam('invoice.refund.complete'), (req, res) => {
  const { id, refundId } = req.params;
  const record = (details) =>
    req.audit({ action: 'invoice.refund.complete', resourceType: 'invoice', resourceId: id, ...details });
  const reject = (statusCode, code, before = null) => {
    record({ outcome: 'rejected', statusCode, before, metadata: { code, refundId } });
    return sendProblem(req, res, code);
  };

  if (!store.get(id)) {
    return reject(404, 'INVOICE_NOT_FOUND');
  }
  const refund = store.getRefund(id, refundId);
  if (!refund) {
    return reject(404, 'REFUND_NOT_FOUND');
  }
  const before = presentRefund(refund);
  if (refund.status === REFUND_STATUS.COMPLETED) {
    return reject(409, 'REFUND_ALREADY_COMPLETED', before);
  }
  const after = presentRefund(store.completeRefund(id, refundId));
  record({ outcome: 'success', statusCode: 200, before, after, metadata: { refundId } });
  return res.json({ data: after });
});

/**
 * Converts an exact decimal amount to 7-decimal stroops without rounding away
 * excess precision.
 *
 * @param {number} amount decimal amount
 * @returns {string|null} stroops as a decimal integer string, or null if not exactly representable
 */
function exactStroops(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(amount));
  if (!match) {
    return null;
  }
  const digits = match[1] + (match[2] || '');
  const shift = Number(match[3] || 0) - (match[2] || '').length + 7;
  if (shift < 0) {
    const excess = -shift;
    if (excess > digits.length) {
      return /^0+$/.test(digits) ? '0' : null;
    }
    if (!/^0*$/.test(digits.slice(-excess))) {
      return null;
    }
    return BigInt(digits.slice(0, -excess) || '0').toString();
  }
  return (BigInt(digits) * 10n ** BigInt(shift)).toString();
}

/**
 * Compares an invoice's terms against a decoded `get_escrow` struct.
 *
 * @param {object} invoice off-chain invoice
 * @param {object} escrow on-chain escrow struct
 * @returns {Array<{ field: string, expected: string|null, actual: string|null }>} mismatches
 */
function validateEscrowTerms(invoice, escrow) {
  const mismatches = [];
  const check = (field, expected, actual) => {
    if (expected === null || String(expected) !== String(actual)) {
      mismatches.push({ field, expected: expected === null ? null : String(expected), actual: actual == null ? null : String(actual) });
    }
  };
  check('invoice_id', invoice.id, escrow.invoice_id);
  check('amount', invoice.amountMinor !== undefined ? invoice.amountMinor.toString() : exactStroops(invoice.amount), escrow.amount);
  if (invoice.smeAddress) {
    check('sme_address', invoice.smeAddress, escrow.sme_address);
  }
  check('yield_bps', invoice.yieldBps, escrow.yield_bps);
  if (String(escrow.status) === '4') {
    mismatches.push({ field: 'status', expected: 'not cancelled (4)', actual: '4' });
  }
  return mismatches;
}

/**
 * Makes a decoded contract value JSON-serialisable (BigInt -> decimal string).
 *
 * @param {unknown} value decoded value
 * @returns {unknown} JSON-safe copy
 */
function jsonSafe(value) {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('hex');
  }
  if (Array.isArray(value)) {
    return value.map(jsonSafe);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}

/**
 * Reads the raw `get_escrow` struct of a contract.
 *
 * @param {string} contractId escrow contract id
 * @returns {Promise<object>} decoded native escrow struct
 */
async function readEscrow(contractId) {
  const result = await escrowReader.readEscrowOnChain(contractId);
  return result ? result.native : result;
}

/**
 * Reads `get_escrow` for `contractId` on-chain and decodes it into the typed
 * `EscrowState` shape. Propagates RPC and decode failures to the caller.
 *
 * @param {string} contractId escrow contract id
 * @returns {Promise<object>} decoded escrow state
 */
async function readEscrowState(contractId) {
  const result = await escrowReader.readEscrowOnChain(contractId);
  return decodeEscrow(result.native);
}

/**
 * Reads and decodes this invoice's linked escrow. On any RPC or decode failure
 * records a rejection audit and sends 503 ESCROW_READ_FAILED; returns null so
 * callers can short-circuit without sending a second response.
 *
 * @param {import('express').Request} req request carrying `req.audit`
 * @param {import('express').Response} res response
 * @param {string} action audit action, e.g. 'invoice.settle' or 'invoice.cancel'
 * @param {object} invoice linked invoice record
 * @returns {Promise<object|null>} decoded escrow state, or null when a 503 was sent
 */
async function readLinkedEscrowState(req, res, action, invoice) {
  let escrow;
  try {
    escrow = await readEscrowState(invoice.escrowContractId);
  } catch {
    req.audit({
      action,
      resourceType: 'invoice',
      resourceId: invoice.id,
      outcome: 'rejected',
      statusCode: 503,
      metadata: { code: 'ESCROW_READ_FAILED' },
    });
    sendProblem(req, res, 'ESCROW_READ_FAILED', {
      status: 503,
      detail: 'Linked escrow could not be read from Soroban RPC',
    });
    return null;
  }
  return escrow;
}

router.post('/:id/escrow', requireAdminToken, mutatingLimiter, idParam(), async (req, res) => {
  const reject = (statusCode, code, detail, extra) => {
    req.audit({
      action: 'invoice.escrow.link',
      resourceType: 'invoice',
      resourceId: req.params.id,
      outcome: 'rejected',
      statusCode,
      metadata: { code },
    });
    return sendProblem(req, res, code, { status: statusCode, detail, extra });
  };

  const { contractId } = req.body || {};
  if (typeof contractId !== 'string' || !StrKey.isValidContract(contractId)) {
    return reject(400, 'INVALID_CONTRACT_ID', 'Invalid Stellar contract ID');
  }
  const invoice = store.get(req.params.id);
  if (!invoice) {
    return reject(404, 'INVOICE_NOT_FOUND', 'Invoice not found');
  }
  if (invoice.escrowContractId === contractId) {
    return res.json({ data: presentInvoice(invoice) });
  }
  const preconditionRejection = checkIfMatch(req, invoice);
  if (preconditionRejection) {
    return rejectPrecondition(req, res, preconditionRejection, 'invoice.escrow.link');
  }
  if (invoice.escrowContractId) {
    return reject(409, 'ALREADY_LINKED', 'Invoice already linked to another escrow');
  }
  if (store.list().some((i) => i.id !== invoice.id && i.escrowContractId === contractId)) {
    return reject(409, 'CONTRACT_IN_USE', 'Contract already linked to another invoice');
  }
  let escrow;
  try {
    escrow = await readEscrow(contractId);
  } catch {
    // Deliberately omit the RPC exception message from both the response and audit log.
    return reject(422, 'ESCROW_NOT_FOUND', 'Contract escrow could not be read');
  }
  if (!escrow || typeof escrow !== 'object' || Array.isArray(escrow)) {
    return reject(422, 'ESCROW_NOT_FOUND', 'Contract is not an escrow');
  }
  // Reject arbitrary contract return values masquerading as escrow structs.
  if (['invoice_id', 'amount', 'yield_bps', 'status'].some((key) => escrow[key] === undefined || escrow[key] === null)
    || (invoice.smeAddress && (escrow.sme_address === undefined || escrow.sme_address === null))) {
    return reject(422, 'ESCROW_NOT_FOUND', 'Contract returned an invalid escrow');
  }
  const mismatches = validateEscrowTerms(invoice, escrow);
  if (mismatches.length) {
    return reject(422, 'ESCROW_TERMS_MISMATCH', undefined, { mismatches });
  }
  const linkConflict = store.linkEscrow(invoice, contractId);
  if (linkConflict) {
    return reject(409, linkConflict, 'Escrow link conflict');
  }
  req.audit({
    action: 'invoice.escrow.link',
    resourceType: 'invoice',
    resourceId: invoice.id,
    outcome: 'success',
    statusCode: 200,
    before: { escrowContractId: null },
    after: { escrowContractId: contractId },
  });
  return res.json({ data: presentInvoice(invoice) });
});

router.get('/:id/escrow', idParam(), async (req, res) => {
  const invoice = store.get(req.params.id);
  if (!invoice) {
    return sendProblem(req, res, 'INVOICE_NOT_FOUND');
  }
  if (!invoice.escrowContractId) {
    return sendProblem(req, res, 'NOT_LINKED');
  }
  try {
    const escrow = await readEscrow(invoice.escrowContractId);
    emitter.emit('invoice.escrow_linked', presentInvoice(invoice));
    return res.json({ contractId: invoice.escrowContractId, escrow: jsonSafe(escrow) });
  } catch {
    // Do not expose details from the upstream RPC exception.
    return sendProblem(req, res, 'ESCROW_NOT_FOUND', { detail: 'Linked escrow could not be read' });
  }
});

module.exports = router;
module.exports.exactStroops = exactStroops;
module.exports.validateInvoice = validateInvoice;
module.exports.clearAllowlistCache = () => allowlistCache.clear();

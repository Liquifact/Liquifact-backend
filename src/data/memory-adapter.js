'use strict';

/**
 * In-memory storage adapter for invoices, contributions, refunds and SMEs.
 * Implements the standard storage repository interface.
 */

const assert = require('node:assert');
const crypto = require('crypto');
const { formatAmount, toMinorUnits, parseAmount } = require('../lib/money');
const config = require('../config');
const { allocatePayouts } = require('../domain/returns');
const {
  STATUS,
  STATUSES,
  ACTION,
  assertTransition,
  InvalidStateTransitionError,
} = require('../domain/invoice-state');
const { REFUND_STATUS, REFUND_SOURCE } = require('../domain/refunds');

const INVOICE_ID_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const DEMO_INVESTOR = 'GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE';

class DuplicateInvoiceError extends Error {
  /**
   * @param {'DUPLICATE_INVOICE'|'POSSIBLE_DUPLICATE'} code duplicate kind
   * @param {string} existingId id of the invoice already on file
   */
  constructor(code, existingId) {
    super(code);
    this.name = 'DuplicateInvoiceError';
    this.code = code;
    this.existingId = existingId;
  }
}

function normalizeIdentity(value) {
  return String(value).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function compositeKey(parts) {
  return JSON.stringify(parts);
}

function exactKey(invoice) {
  const number = String(invoice.invoiceNumber ?? '').trim();
  return compositeKey([normalizeIdentity(invoice.sme), number]);
}

function fuzzyKey(invoice) {
  const amount = invoice.amountMinor !== undefined ? formatAmount(toMinorUnits(invoice.amountMinor)) : String(invoice.amount);
  return compositeKey([normalizeIdentity(invoice.sme), normalizeIdentity(invoice.debtor), amount, invoice.dueDate]);
}

function hasInvoiceNumber(invoice) {
  return typeof invoice.invoiceNumber === 'string' && invoice.invoiceNumber.trim().length > 0;
}

function isValidInvoiceId(id) {
  return typeof id === 'string' && INVOICE_ID_PATTERN.test(id);
}

function generateInvoiceId({ has = () => false } = {}) {
  for (let sequence = 1; sequence <= Number.MAX_SAFE_INTEGER; sequence += 1) {
    const id = `INV_${String(sequence).padStart(4, '0')}`;
    if (!has(id)) {
      return id;
    }
  }
  throw new Error('Unable to generate a unique invoice ID');
}

/**
 * Increments an invoice's optimistic-concurrency version after a mutation, so
 * the strong ETag served by GET /api/invoices/:id changes with its state.
 *
 * @param {object} invoice stored invoice record
 * @returns {object} the same invoice
 */
function bumpVersion(invoice) {
  invoice.version = (invoice.version || 0) + 1;
  return invoice;
}

function withDerivedOnChain(invoice) {
  Object.defineProperty(invoice, 'onChain', {
    enumerable: true,
    configurable: true,
    get() {
      return this.escrowContractId !== null && this.escrowContractId !== undefined;
    },
  });
  return invoice;
}

function withRefundMoney(record) {
  Object.defineProperty(record, 'amountMinor', { value: record.amountMinor, enumerable: false });
  Object.defineProperty(record, 'amount', {
    enumerable: true,
    get() {
      return formatAmount(this.amountMinor);
    },
  });
  return record;
}

function withMoney(record) {
  const amountMinor = record.amountMinor !== undefined ? toMinorUnits(record.amountMinor) : toMinorUnits(record.amount);
  const fundedAmountMinor = record.fundedAmountMinor !== undefined
    ? toMinorUnits(record.fundedAmountMinor)
    : toMinorUnits(record.fundedAmount || 0);
  delete record.amount;
  delete record.fundedAmount;
  Object.defineProperty(record, 'amountMinor', { value: amountMinor, writable: true, enumerable: false, configurable: true });
  Object.defineProperty(record, 'fundedAmountMinor', { value: fundedAmountMinor, writable: true, enumerable: false, configurable: true });
  Object.defineProperty(record, 'amount', {
    enumerable: true,
    configurable: true,
    get() {
      return formatAmount(this.amountMinor);
    },
  });
  Object.defineProperty(record, 'fundedAmount', {
    enumerable: true,
    configurable: true,
    get() {
      return formatAmount(this.fundedAmountMinor);
    },
  });
  return record;
}

function minorOf(invoice) {
  return {
    amountMinor: invoice.amountMinor !== undefined ? invoice.amountMinor : toMinorUnits(invoice.amount),
    fundedAmountMinor: invoice.fundedAmountMinor !== undefined
      ? invoice.fundedAmountMinor
      : toMinorUnits(invoice.fundedAmount || 0),
  };
}

function remaining(invoice) {
  const { amountMinor, fundedAmountMinor } = minorOf(invoice);
  return amountMinor - fundedAmountMinor;
}

/**
 * Builds the normalized lookup key for SME country and registration number.
 *
 * @param {string} country ISO country code.
 * @param {string} registrationNumber SME registration number.
 * @returns {string} Normalized composite key.
 */
function registrationKey(country, registrationNumber) {
  return `${country}|${registrationNumber.toLowerCase()}`;
}

/**
 * Returns a detached copy of an SME record.
 *
 * @param {object} record Stored SME record.
 * @returns {object} Copy safe to return to callers.
 */
function copySme(record) {
  return {
    ...record,
    reviewHistory: record.reviewHistory.map((entry) => ({ ...entry })),
  };
}

const seedInvoices = () => [
  {
    id: 'INV_0001',
    sme: 'Acme Components Ltd',
    smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
    debtor: 'Globex Retail',
    amount: 100,
    currency: 'XLM',
    fundedAmount: 0,
    yieldBps: 800,
    dueDate: '2027-01-17',
    status: 'open',
    escrowContractId: config.contractId,
    createdAt: '2026-10-19T00:00:00.000Z',
  },
  {
    id: 'INV_0002',
    sme: 'Northwind Textiles',
    smeAddress: 'GBNORTHWINDDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    debtor: 'Initech Wholesale',
    amount: 25000,
    currency: 'USDC',
    fundedAmount: 18000,
    yieldBps: 650,
    dueDate: '2026-12-30',
    status: 'open',
    escrowContractId: null,
    createdAt: '2026-10-02T09:30:00.000Z',
  },
  {
    id: 'INV_0003',
    sme: 'Blue Harbor Logistics',
    smeAddress: 'GBBLUEHARBORDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    debtor: 'Umbrella Foods',
    amount: 42000,
    currency: 'USDC',
    fundedAmount: 42000,
    yieldBps: 720,
    dueDate: '2026-11-28',
    status: 'funded',
    escrowContractId: null,
    createdAt: '2026-09-15T14:00:00.000Z',
  },
  {
    id: 'INV_0004',
    sme: 'Sunrise Agritech',
    smeAddress: 'GBSUNRISEDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    debtor: 'Stark Industries',
    amount: 12500,
    currency: 'USDC',
    fundedAmount: 12500,
    yieldBps: 900,
    dueDate: '2026-09-30',
    status: 'settled',
    escrowContractId: null,
    createdAt: '2026-07-01T08:00:00.000Z',
  },
];

const seedContributions = () => [
  {
    id: 'CTB_0001',
    invoiceId: 'INV_0002',
    investor: DEMO_INVESTOR,
    amountMinor: parseAmount('18000'),
    createdAt: '2026-10-02T10:00:00.000Z',
  },
  {
    id: 'CTB_0002',
    invoiceId: 'INV_0003',
    investor: DEMO_INVESTOR,
    amountMinor: parseAmount('42000'),
    createdAt: '2026-09-16T12:00:00.000Z',
  },
  {
    id: 'CTB_0003',
    invoiceId: 'INV_0004',
    investor: DEMO_INVESTOR,
    amountMinor: parseAmount('12500'),
    createdAt: '2026-07-02T15:00:00.000Z',
  },
];

class MemoryAdapter {
  constructor(options = {}) {
    this.filePath = options.filePath || null;
    this.seedDemoData = options.seedDemoData ?? config.seedDemoData;
    this.invoices = [];
    this.contributions = [];
    this.payoutAllocations = [];
    this.refunds = [];
    this.smes = [];
    this.invoicesById = new Map();
    this.exactIndex = new Map();
    this.fuzzyIndex = new Map();
    this.smesById = new Map();
    this.smeRegistrationIndex = new Map();
    this.smeStellarAddressIndex = new Map();
    this.init();
  }

  init() {
    this.reset();
  }

  addToIndex(index, key, id) {
    const ids = index.get(key) || new Set();
    ids.add(id);
    index.set(key, ids);
  }

  indexInvoice(invoice) {
    this.invoicesById.set(invoice.id, invoice);
    if (!hasInvoiceNumber(invoice)) {
      return;
    }
    this.addToIndex(this.exactIndex, exactKey(invoice), invoice.id);
    this.addToIndex(this.fuzzyIndex, fuzzyKey(invoice), invoice.id);
  }

  indexSme(sme) {
    this.smesById.set(sme.id, sme);
    this.smeRegistrationIndex.set(registrationKey(sme.country, sme.registrationNumber), sme.id);
    this.smeStellarAddressIndex.set(sme.stellarAddress, sme.id);
  }

  rebuildIndexes() {
    this.invoicesById = new Map();
    this.exactIndex = new Map();
    this.fuzzyIndex = new Map();
    for (const invoice of this.invoices) {
      this.indexInvoice(invoice);
    }
    this.smesById = new Map();
    this.smeRegistrationIndex = new Map();
    this.smeStellarAddressIndex = new Map();
    for (const sme of this.smes) {
      this.indexSme(sme);
    }
  }

  findEligible(index, key) {
    const ids = index.get(key);
    if (!ids) {
      return undefined;
    }
    for (const id of ids) {
      const invoice = this.invoicesById.get(id);
      if (invoice && invoice.status !== STATUS.CANCELLED) {
        return invoice;
      }
    }
    return undefined;
  }

  findExactDuplicate(invoice) {
    if (!hasInvoiceNumber(invoice)) {
      return undefined;
    }
    return this.findEligible(this.exactIndex, exactKey(invoice));
  }

  findPossibleDuplicate(invoice) {
    if (!hasInvoiceNumber(invoice)) {
      return undefined;
    }
    return this.findEligible(this.fuzzyIndex, fuzzyKey(invoice));
  }

  listInvoices() {
    return this.invoices;
  }

  getInvoice(id) {
    return this.invoicesById.get(id);
  }

  createInvoice(invoice) {
    const exact = this.findExactDuplicate(invoice);
    if (exact) {
      throw new DuplicateInvoiceError('DUPLICATE_INVOICE', exact.id);
    }
    const possible = this.findPossibleDuplicate(invoice);
    if (possible && invoice.confirmNotDuplicate !== true) {
      throw new DuplicateInvoiceError('POSSIBLE_DUPLICATE', possible.id);
    }
    const id = generateInvoiceId({ has: (candidate) => this.invoicesById.has(candidate) });
    if (!isValidInvoiceId(id)) {
      throw new Error('Generated invalid invoice ID');
    }
    const record = {
      id,
      fundedAmountMinor: 0n,
      status: STATUS.OPEN,
      escrowContractId: null,
      createdAt: new Date().toISOString(),
      duplicateOverride: invoice.confirmNotDuplicate === true,
      ...invoice,
      version: 0,
    };
    delete record.confirmNotDuplicate;
    withMoney(record);
    withDerivedOnChain(record);
    this.invoices.push(record);
    this.indexInvoice(record);
    this.persist();
    return record;
  }

  fundInvoice(invoice, amount, investor) {
    const targetStatus = assertTransition(invoice?.status, ACTION.FUND);
    const amountMinor = toMinorUnits(amount);
    if (!(amountMinor <= remaining(invoice))) {
      throw new Error('fund() called with amount exceeding remaining capacity');
    }
    assert(investor, 'investor address is required to fund an invoice');
    this.recordContribution({ invoiceId: invoice.id, investor, amountMinor });
    invoice.fundedAmountMinor = this.sumContributionsForInvoice(invoice.id);
    if (invoice.fundedAmountMinor >= invoice.amountMinor) {
      invoice.status = targetStatus;
    }
    assert.strictEqual(
      invoice.fundedAmountMinor,
      this.sumContributionsForInvoice(invoice.id),
      `Invoice ${invoice.id} fundedAmount must equal contributions sum`,
    );
    bumpVersion(invoice);
    this.persist();
    return invoice;
  }

  /**
   * Settles an invoice and records its payout allocations in the same write.
   *
   * @param {object} invoice funded invoice record
   * @param {{ protocolFeeBps?: number }} [options]
   * @returns {object} the settled invoice
   */
  settleInvoice(invoice, { protocolFeeBps = config.protocolFeeBps } = {}) {
    const targetStatus = assertTransition(invoice?.status, ACTION.SETTLE);
    // Allocate before flipping the status so a failure leaves the invoice unsettled.
    this.recordPayoutAllocations(invoice, { protocolFeeBps });
    invoice.status = targetStatus;
    bumpVersion(invoice);
    this.persist();
    return invoice;
  }

  /**
   * Cancels an invoice and records what each investor is owed back.
   *
   * @param {object} invoice invoice record
   * @param {{ source?: 'api'|'chain' }} [options] what triggered the cancellation
   * @returns {object} the cancelled invoice
   */
  cancelInvoice(invoice, { source = REFUND_SOURCE.API } = {}) {
    invoice.status = assertTransition(invoice?.status, ACTION.CANCEL);
    this.recordRefunds(invoice.id, source);
    bumpVersion(invoice);
    this.persist();
    return invoice;
  }

  linkEscrow(invoice, contractId) {
    if (invoice.escrowContractId && invoice.escrowContractId !== contractId) {
      return 'ALREADY_LINKED';
    }
    if (this.invoices.some((other) => other !== invoice && other.escrowContractId === contractId)) {
      return 'CONTRACT_IN_USE';
    }
    invoice.escrowContractId = contractId;
    this.persist();
    return null;
  }

  /**
   * Records when the overdue alert for an invoice was sent.
   *
   * @param {object} invoice stored invoice
   * @param {string} timestamp ISO timestamp
   * @returns {object} the updated invoice
   */
  setOverdueNotifiedAt(invoice, timestamp) {
    invoice.overdueNotifiedAt = timestamp;
    this.persist();
    return invoice;
  }

  // ── Contributions ──────────────────────────────────────────────────────────

  listContributions() {
    return this.contributions;
  }

  listContributionsByInvoice(invoiceId) {
    return this.contributions.filter((c) => c.invoiceId === invoiceId);
  }

  listContributionsByInvestor(investor) {
    return this.contributions.filter((c) => c.investor === investor);
  }

  sumContributionsForInvoice(invoiceId) {
    return this.contributions
      .filter((c) => c.invoiceId === invoiceId)
      .reduce((acc, c) => acc + c.amountMinor, 0n);
  }

  recordContribution({ invoiceId, investor, amountMinor }) {
    const id = `CTB_${String(this.contributions.length + 1).padStart(4, '0')}`;
    const item = {
      id,
      invoiceId,
      investor,
      amountMinor,
      createdAt: new Date().toISOString(),
    };
    this.contributions.push(item);
    this.persist();
    return item;
  }

  // ── Payout allocations ─────────────────────────────────────────────────────

  recordPayoutAllocations(invoice, { protocolFeeBps, createdAt = new Date().toISOString() }) {
    const rows = allocatePayouts({
      contributions: this.listContributionsByInvoice(invoice.id),
      yieldBps: invoice.yieldBps,
      protocolFeeBps,
    });
    for (const row of rows) {
      this.payoutAllocations.push({
        invoiceId: invoice.id,
        ...row,
        createdAt,
        claimed: false,
        claimedAt: null,
        claimTxHash: null,
      });
    }
  }

  listPayoutsByInvoice(invoiceId) {
    return this.payoutAllocations.filter((a) => a.invoiceId === invoiceId);
  }

  getPayout(invoiceId, investor) {
    return this.payoutAllocations.find((a) => a.invoiceId === invoiceId && a.investor === investor);
  }

  markPayoutClaimed(allocation, { claimedAt = new Date().toISOString(), txHash = null } = {}) {
    allocation.claimed = true;
    allocation.claimedAt = claimedAt;
    allocation.claimTxHash = txHash;
    this.persist();
    return allocation;
  }

  // ── Refunds ────────────────────────────────────────────────────────────────

  /**
   * Records one pending refund per investor, aggregating their contributions.
   * Investors that already have a refund on the invoice are skipped.
   *
   * @param {string} invoiceId cancelled invoice id
   * @param {'api'|'chain'} source what triggered the refund
   * @returns {void}
   */
  recordRefunds(invoiceId, source) {
    const owed = new Map();
    for (const c of this.listContributionsByInvoice(invoiceId)) {
      owed.set(c.investor, (owed.get(c.investor) || 0n) + c.amountMinor);
    }
    const refunded = new Set(this.listRefundsByInvoice(invoiceId).map((r) => r.investor));
    const createdAt = new Date().toISOString();
    for (const [investor, amountMinor] of owed) {
      if (amountMinor <= 0n || refunded.has(investor)) {
        continue;
      }
      this.refunds.push(withRefundMoney({
        id: `RFD_${String(this.refunds.length + 1).padStart(4, '0')}`,
        invoiceId,
        investor,
        amountMinor,
        status: REFUND_STATUS.PENDING,
        source,
        createdAt,
        completedAt: null,
      }));
    }
  }

  listRefundsByInvoice(invoiceId) {
    return this.refunds.filter((r) => r.invoiceId === invoiceId);
  }

  getRefund(invoiceId, refundId) {
    return this.refunds.find((r) => r.invoiceId === invoiceId && r.id === refundId) || null;
  }

  completeRefund(invoiceId, refundId) {
    const refund = this.getRefund(invoiceId, refundId);
    if (!refund || refund.status === REFUND_STATUS.COMPLETED) {
      return refund;
    }
    refund.status = REFUND_STATUS.COMPLETED;
    refund.completedAt = new Date().toISOString();
    this.persist();
    return refund;
  }

  // ── SMEs ───────────────────────────────────────────────────────────────────

  /**
   * Creates an SME record and atomically enforces its natural-key uniqueness.
   *
   * @param {object} input Validated SME fields.
   * @returns {object} Detached copy of the created SME record.
   * @throws {Error} When a country/registration number or Stellar address exists.
   */
  createSme(input) {
    const regKey = registrationKey(input.country, input.registrationNumber);
    if (this.smeRegistrationIndex.has(regKey) || this.smeStellarAddressIndex.has(input.stellarAddress)) {
      const error = new Error('An SME with these registration details or Stellar address already exists.');
      error.code = 'SME_DUPLICATE';
      throw error;
    }

    const record = {
      id: `SME_${crypto.randomUUID()}`,
      legalName: input.legalName,
      registrationNumber: input.registrationNumber,
      country: input.country,
      stellarAddress: input.stellarAddress,
      contactEmail: input.contactEmail,
      status: 'pending',
      createdAt: new Date().toISOString(),
      reviewHistory: [],
    };
    this.smes.push(record);
    this.indexSme(record);
    this.persist();
    return copySme(record);
  }

  /**
   * Looks up an SME by its identifier.
   *
   * @param {string} id SME identifier.
   * @returns {object|null} Detached SME record, or null when absent.
   */
  getSme(id) {
    const record = this.smesById.get(id);
    return record ? copySme(record) : null;
  }

  /**
   * Records an allowed review decision on an SME.
   *
   * @param {string} id SME identifier.
   * @param {string} status New SME status.
   * @param {{decision: string, note: string, reviewedAt: string}} reviewEntry Review event.
   * @returns {object|null} Detached updated SME record, or null when absent.
   */
  updateSmeReview(id, status, reviewEntry) {
    const record = this.smesById.get(id);
    if (!record) {
      return null;
    }
    record.status = status;
    record.reviewHistory.push({ ...reviewEntry });
    this.persist();
    return copySme(record);
  }

  /**
   * Lists stored SMEs with optional status filtering and cursor-based pagination.
   *
   * @param {object} [params]
   * @param {string} [params.status] Status filter.
   * @param {number} [params.limit=50] Maximum records to return (1-100).
   * @param {string} [params.after] Cursor SME id to start after.
   * @param {string} [params.cursor] Alias for after.
   * @returns {{ data: object[], nextCursor: string|null }} Detached copies of SME records.
   */
  listSmes({ status, limit = 50, after, cursor } = {}) {
    let all = this.smes;
    if (status) {
      all = all.filter((sme) => sme.status === status);
    }
    const cursorId = after || cursor;
    let startIndex = 0;
    if (cursorId) {
      const idx = all.findIndex((sme) => sme.id === cursorId);
      if (idx === -1) {
        const error = new Error('Invalid cursor');
        error.code = 'INVALID_CURSOR';
        throw error;
      }
      startIndex = idx + 1;
    }
    const maxLimit = Math.min(Math.max(1, Number(limit) || 50), 100);
    const page = all.slice(startIndex, startIndex + maxLimit);
    const nextCursor = startIndex + maxLimit < all.length && page.length > 0 ? page[page.length - 1].id : null;
    return {
      data: page.map(copySme),
      nextCursor,
    };
  }

  /**
   * Clears all SME records and uniqueness indexes.
   *
   * @returns {void}
   */
  resetSmes() {
    this.smes = [];
    this.smesById = new Map();
    this.smeRegistrationIndex = new Map();
    this.smeStellarAddressIndex = new Map();
    this.persist();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  reset() {
    this.refunds = [];
    this.payoutAllocations = [];
    this.smes = [];
    if (this.seedDemoData) {
      this.contributions = seedContributions();
      this.invoices = seedInvoices().map((record) => withDerivedOnChain(withMoney(record)));
    } else {
      this.contributions = [];
      this.invoices = [];
    }
    for (const invoice of this.invoices.filter((inv) => inv.status === STATUS.SETTLED)) {
      this.recordPayoutAllocations(invoice, { protocolFeeBps: 0, createdAt: `${invoice.dueDate}T00:00:00.000Z` });
    }
    this.rebuildIndexes();
    this.persist();
  }

  persist() {
    // In-memory adapter does not need to serialize to disk
  }

  async flush() {
    return Promise.resolve();
  }
}

module.exports = {
  MemoryAdapter,
  STATUSES,
  DEMO_INVESTOR,
  DuplicateInvoiceError,
  InvalidStateTransitionError,
  normalizeIdentity,
  compositeKey,
  exactKey,
  fuzzyKey,
  hasInvoiceNumber,
  isValidInvoiceId,
  generateInvoiceId,
  withDerivedOnChain,
  withMoney,
  withRefundMoney,
  minorOf,
  remaining,
  registrationKey,
  copySme,
  seedInvoices,
  seedContributions,
};

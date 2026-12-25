'use strict';

/**
 * JSON File Storage Adapter.
 *
 * Persists invoices, contributions, payout allocations, refunds and SMEs to a local JSON file with:
 *  - BigInt-safe string serialization for minor unit fields
 *  - Atomic write via temporary file rename (POSIX atomic replacement)
 *  - Debounced writes to prevent I/O thrashing under burst workloads
 *  - Automatic index reconstruction on load
 */

const fs = require('fs');
const path = require('path');
const logger = require('../logger');
const {
  MemoryAdapter,
  withDerivedOnChain,
  withMoney,
  withRefundMoney,
} = require('./memory-adapter');

const SCHEMA_VERSION = 1;

// Getters derived from the persisted minor-unit fields; they are recomputed on load.
const DERIVED_INVOICE_FIELDS = new Set(['amount', 'fundedAmount', 'onChain']);

/**
 * Converts BigInt values to strings recursively so JSON.stringify never throws.
 *
 * @param {*} value
 * @returns {*}
 */
function serializeValue(value) {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(serializeValue);
  }
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = serializeValue(entry);
    }
    return result;
  }
  return value;
}

/**
 * Serializes every enumerable invoice field except derived getters, while
 * preserving the non-enumerable BigInt minor-unit fields as strings.
 *
 * @param {object} invoice
 * @returns {object}
 */
function serializeInvoice(invoice) {
  const serialized = {};
  for (const [key, value] of Object.entries(invoice)) {
    if (DERIVED_INVOICE_FIELDS.has(key)) {
      continue;
    }
    serialized[key] = serializeValue(value);
  }
  if (invoice.amountMinor !== undefined) {
    serialized.amountMinor = serializeValue(invoice.amountMinor);
  }
  if (invoice.fundedAmountMinor !== undefined) {
    serialized.fundedAmountMinor = serializeValue(invoice.fundedAmountMinor);
  }
  return serialized;
}

class JsonFileAdapter extends MemoryAdapter {
  /**
   * @param {object} options
   * @param {string} options.filePath Absolute or relative path to the JSON backing file.
   * @param {number} [options.debounceMs=25] Debounce interval in ms for writes.
   * @param {'fail'|'reseed'} [options.onCorrupt='fail'] Recovery policy for an unreadable existing file.
   */
  constructor(options = {}) {
    if (!options.filePath) {
      throw new Error('JsonFileAdapter requires a filePath option');
    }
    const resolvedPath = path.resolve(options.filePath);
    super({ ...options, filePath: resolvedPath });
    this.filePath = resolvedPath;
    this.debounceMs = options.debounceMs ?? 25;
    this.onCorrupt = options.onCorrupt ?? 'fail';
    if (!['fail', 'reseed'].includes(this.onCorrupt)) throw new Error('onCorrupt must be fail or reseed');
    this.saveTimer = null;

    // Load from file if present, or initialize with seed
    this.load();
  }

  init() {
    // No-op during super constructor; load() handles initialization
  }

  /**
   * Reads data from file or seeds initial state.
   */
  load() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    if (!fs.existsSync(this.filePath)) {
      super.reset();
      this.saveImmediate();
      return;
    }

    try {
      const content = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(content);

      this.contributions = (parsed.contributions || []).map((c) => ({
        ...c,
        amountMinor: BigInt(c.amountMinor),
      }));

      this.payoutAllocations = (parsed.payoutAllocations || []).map((a) => ({
        ...a,
        principalMinor: BigInt(a.principalMinor),
        couponMinor: BigInt(a.couponMinor),
        feeMinor: BigInt(a.feeMinor),
        payoutMinor: BigInt(a.payoutMinor),
      }));

      this.refunds = (parsed.refunds || []).map((r) => withRefundMoney({
        ...r,
        amountMinor: BigInt(r.amountMinor),
      }));

      this.invoices = (parsed.invoices || []).map((inv) => {
        const record = {
          ...inv,
          amountMinor: BigInt(inv.amountMinor),
          fundedAmountMinor: BigInt(inv.fundedAmountMinor || 0),
        };
        withMoney(record);
        withDerivedOnChain(record);
        return record;
      });

      this.smes = (parsed.smes || []).map((sme) => ({
        ...sme,
        reviewHistory: Array.isArray(sme.reviewHistory)
          ? sme.reviewHistory.map((entry) => ({ ...entry }))
          : [],
      }));

      this.rebuildIndexes();
    } catch (error) {
      const quarantinePath = this.filePath + '.corrupt-' + Date.now();
      try { fs.renameSync(this.filePath, quarantinePath); }
      catch (renameError) {
        logger.error('Could not quarantine unreadable DATA_FILE; refusing to overwrite it', { filePath: this.filePath, error: renameError });
        throw new Error('DATA_FILE is unreadable and could not be quarantined; startup aborted.', { cause: renameError });
      }
      logger.error('Unreadable DATA_FILE quarantined', { filePath: this.filePath, quarantinePath, recoveryPolicy: this.onCorrupt, error });
      if (this.onCorrupt === 'fail') {
        throw new Error('DATA_FILE is unreadable. Original data was preserved at ' + quarantinePath + '. Set DATA_FILE_ON_CORRUPT=reseed only to start with seed data.', { cause: error });
      }
      super.reset();
      this.saveImmediate();
    }
  }

  /**
   * Schedules a debounced atomic write to disk.
   */
  persist() {
    if (this.saveTimer) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveImmediate();
    }, this.debounceMs);

    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  /**
   * Performs an immediate atomic file write.
   */
  saveImmediate() {
    if (!this.filePath) {
      return;
    }
    const serializedInvoices = this.invoices.map(serializeInvoice);

    const serializedContributions = this.contributions.map((c) => ({
      id: c.id,
      invoiceId: c.invoiceId,
      investor: c.investor,
      createdAt: c.createdAt,
      amountMinor: c.amountMinor.toString(),
    }));

    const serializedPayoutAllocations = this.payoutAllocations.map((a) => ({
      ...a,
      principalMinor: a.principalMinor.toString(),
      couponMinor: a.couponMinor.toString(),
      feeMinor: a.feeMinor.toString(),
      payoutMinor: a.payoutMinor.toString(),
    }));

    const serializedRefunds = this.refunds.map((r) => ({
      id: r.id,
      invoiceId: r.invoiceId,
      investor: r.investor,
      status: r.status,
      source: r.source,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      amountMinor: r.amountMinor.toString(),
    }));

    const serializedSmes = this.smes.map((sme) => ({
      ...sme,
      reviewHistory: Array.isArray(sme.reviewHistory)
        ? sme.reviewHistory.map((entry) => ({ ...entry }))
        : [],
    }));

    const data = JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        invoices: serializedInvoices,
        contributions: serializedContributions,
        payoutAllocations: serializedPayoutAllocations,
        refunds: serializedRefunds,
        smes: serializedSmes,
      },
      null,
      2,
    );

    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const tempPath = `${this.filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(tempPath, data, 'utf8');
    fs.renameSync(tempPath, this.filePath);
  }

  /**
   * Flushes any pending debounced writes immediately.
   *
   * @returns {Promise<void>}
   */
  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveImmediate();
    return Promise.resolve();
  }

  /**
   * Resets data to seed and syncs to disk.
   */
  reset() {
    super.reset();
    this.saveImmediate();
  }
}

module.exports = { JsonFileAdapter };

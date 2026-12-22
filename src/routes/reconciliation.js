'use strict';

const express = require('express');
const config = require('../config');
const store = require('../data/store');
const { reconcileInvoice } = require('../services/reconciliation');
const { requireAdminToken } = require('../middleware/require-admin-token');
const escrowRoute = require('./escrow');
const { sendProblem } = require('../errors');
const logger = require('../logger');

const router = express.Router();

/** Maximum concurrent RPC calls. */
const MAX_CONCURRENCY = 4;

/** Latest report produced by the scheduled trigger (in-memory, per instance). */
let latestReport = null;

/** @param {object} report @returns {object} the stored report */
function setLatestReport(report) {
  latestReport = report;
  return latestReport;
}

/** @returns {object|null} the cached report */
function getLatestReport() {
  return latestReport;
}

/** Clears the cached report (used by tests). */
function resetLatestReport() {
  latestReport = null;
}

/** Public result codes for a failed escrow read; the raw error is only logged. */
const RPC_ERROR_CODES = Object.freeze({ TIMEOUT: 'RPC_TIMEOUT', ERROR: 'RPC_ERROR' });

/**
 * Whether an escrow read failed because the RPC call timed out. Matches the
 * `TIMEOUT` code / `TimeoutError` name used by the readiness probe and the
 * `RPC timeout` rejection raised by `readEscrowOnChain`.
 *
 * @param {unknown} err error thrown by the RPC read
 * @returns {boolean}
 */
function isRpcTimeout(err) {
  if (!err || typeof err !== 'object') {
    return false;
  }
  return err.code === 'TIMEOUT' || err.name === 'TimeoutError' || err.message === 'RPC timeout';
}

/**
 * Fetches the escrow state for one contractId.
 * Returns { data, error } — never throws. On failure the raw RPC error is
 * logged through the structured logger and only a short code
 * (`RPC_TIMEOUT` or `RPC_ERROR`) is returned, so callers never expose
 * upstream error text to clients or webhook subscribers.
 *
 * @param {string} contractId
 * @returns {Promise<{data?: object, error?: string}>}
 */
async function fetchEscrow(contractId) {
  try {
    const result = await escrowRoute.readEscrowOnChain(contractId);
    return { data: result ? result.native : result };
  } catch (err) {
    const code = isRpcTimeout(err) ? RPC_ERROR_CODES.TIMEOUT : RPC_ERROR_CODES.ERROR;
    logger.error('Reconciliation escrow read failed', { contractId, code, err });
    return { error: code };
  }
}

/**
 * Runs tasks with a concurrency cap.
 *
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
async function withConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let index = 0;

  async function worker() {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(limit, tasks.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

/**
 * Reconciles all on-chain invoices and returns a full report.
 *
 * @returns {Promise<{checkedAt: string, summary: object, results: object[]}>}
 */
async function reconcileAll() {
  const onChainInvoices = store.list().filter((i) => i.onChain);

  // Deduplicate contract IDs so we only call RPC once per contract.
  const contractMap = new Map();
  for (const inv of onChainInvoices) {
    const cid = inv.escrowContractId || config.contractId;
    if (!contractMap.has(cid)) {
      contractMap.set(cid, []);
    }
    contractMap.get(cid).push(inv);
  }

  // Fetch escrow state for each unique contract (bounded concurrency).
  const contractIds = [...contractMap.keys()];
  const fetchTasks = contractIds.map((cid) => () => fetchEscrow(cid));
  const fetchResults = await withConcurrency(fetchTasks, MAX_CONCURRENCY);

  // Build a contractId → { data?, error? } lookup.
  const escrowByContract = new Map();
  contractIds.forEach((cid, i) => escrowByContract.set(cid, fetchResults[i]));

  // Reconcile each invoice against its contract's escrow state.
  const results = [];
  for (const inv of onChainInvoices) {
    const cid = inv.escrowContractId || config.contractId;
    const { data: escrow, error } = escrowByContract.get(cid);

    if (error) {
      results.push({
        invoiceId: inv.id,
        contractId: cid,
        status: 'error',
        code: 'RPC_ERROR',
        detail: error,
        mismatches: [],
      });
      continue;
    }

    // Attach the resolved contractId so reconcileInvoice can include it.
    const augmented = { ...inv, _resolvedContractId: cid };
    results.push(reconcileInvoice(augmented, escrow));
  }

  // Summarise.
  const summary = { inSync: 0, drift: 0, missing: 0, error: 0 };
  for (const r of results) {
    if (r.status === 'in_sync') { summary.inSync++; }
    else if (r.status === 'drift') { summary.drift++; }
    else if (r.status === 'missing_on_chain') { summary.missing++; }
    else { summary.error++; }
  }

  return { checkedAt: new Date().toISOString(), summary, results };
}

// ── GET /api/reconciliation ────────────────────────────────────────────────

router.get('/', async (_req, res) => {
  const report = await reconcileAll();
  res.json(report);
});

// ── GET /api/reconciliation/latest ────────────────────────────────────────

router.get('/latest', requireAdminToken, (req, res) => {
  if (!latestReport) {
    return sendProblem(req, res, 'RECONCILIATION_REPORT_NOT_FOUND', {
      detail: 'No reconciliation report available',
    });
  }

  const checkedAtMs = Date.parse(latestReport.checkedAt);
  const ageMs = Number.isFinite(checkedAtMs) ? Math.max(0, Date.now() - checkedAtMs) : null;

  return res.json({
    ...latestReport,
    report: latestReport,
    checkedAt: latestReport.checkedAt,
    ageMs,
    ageSeconds: ageMs === null ? null : Math.floor(ageMs / 1000),
  });
});

// ── GET /api/reconciliation/:invoiceId ────────────────────────────────────

router.get('/:invoiceId', async (req, res) => {
  const invoice = store.get(req.params.invoiceId);
  if (!invoice) {
    return sendProblem(req, res, 'INVOICE_NOT_FOUND', { detail: 'Invoice not found' });
  }
  if (!invoice.onChain) {
    return sendProblem(req, res, 'NOT_ON_CHAIN', { detail: 'Invoice is not tracked on-chain' });
  }

  const cid = invoice.escrowContractId || config.contractId;
  const { data: escrow, error } = await fetchEscrow(cid);

  if (error) {
    return res.json({
      invoiceId: invoice.id,
      contractId: cid,
      status: 'error',
      code: 'RPC_ERROR',
      detail: error,
      mismatches: [],
    });
  }

  const augmented = { ...invoice, _resolvedContractId: cid };
  return res.json(reconcileInvoice(augmented, escrow));
});

module.exports = router;
module.exports.reconcileAll = reconcileAll;
module.exports.getLatestReport = getLatestReport;
module.exports.setLatestReport = setLatestReport;
module.exports.resetLatestReport = resetLatestReport;

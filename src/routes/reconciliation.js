'use strict';

const express = require('express');
const { Address } = require('@stellar/stellar-sdk');
const config = require('../config');
const store = require('../data/store');
const contributions = require('../data/contributions');
const { reconcileInvoice, reconcileInvestors } = require('../services/reconciliation');
const contractReader = require('../stellar/contract-reader');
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
    // `readEscrowOnChain` returns `{ native, latestLedger }`, but some callers
    // and tests stub it with the bare escrow struct. Accept both shapes.
    const data = result && typeof result === 'object' && result.native !== undefined
      ? result.native
      : result;
    return { data };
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

function contributionReadKey(contractId, investor) {
  return JSON.stringify([contractId, investor]);
}

/**
 * Reads each distinct contract/investor pair with bounded concurrency.
 *
 * @param {Array<{contractId: string, contributions: Array<{investor: string}>}>} entries
 * @returns {Promise<Map<string, {value?: string|number|bigint, error?: Error}>>}
 */
async function fetchInvestorContributions(entries) {
  const requests = new Map();
  for (const entry of entries) {
    for (const contribution of entry.contributions) {
      const key = contributionReadKey(entry.contractId, contribution.investor);
      if (!requests.has(key)) {
        requests.set(key, { contractId: entry.contractId, investor: contribution.investor });
      }
    }
  }

  const requestEntries = [...requests.entries()];
  const tasks = requestEntries.map(([, { contractId, investor }]) => async () => {
    try {
      const address = new Address(investor).toScVal();
      const value = await contractReader.simulateRead(
        'get_contribution',
        [address],
        { contractId, timeoutMs: 5000 },
      );
      return { value };
    } catch (error) {
      return { error: error instanceof Error ? error : new Error(String(error)) };
    }
  });
  const results = await withConcurrency(tasks, MAX_CONCURRENCY);
  return new Map(requestEntries.map(([key], index) => [key, results[index]]));
}

/**
 * Gets a prefetched contribution result or rethrows its RPC error.
 *
 * @param {Map<string, {value?: string|number|bigint, error?: Error}>} reads
 * @returns {(contractId: string, investor: string) => Promise<string|number|bigint>}
 */
function cachedContributionReader(reads) {
  return async (contractId, investor) => {
    const result = reads.get(contributionReadKey(contractId, investor));
    if (!result) {
      throw new Error(`Missing get_contribution result for investor ${investor}`);
    }
    if (result.error) { throw result.error; }
    return result.value;
  };
}

/**
 * Adds per-investor mismatches to an invoice result, reporting read failures as errors.
 *
 * @param {object} invoice invoice to reconcile
 * @param {object} result invoice-level reconciliation result
 * @param {Map<string, {value?: string|number|bigint, error?: Error}>} reads prefetched chain reads
 * @returns {Promise<object>}
 */
async function includeInvestorMismatches(invoice, result, reads) {
  if (result.status === 'missing_on_chain') { return result; }
  try {
    const investorMismatches = await reconcileInvestors(
      invoice,
      contributions.listByInvoice(invoice.id),
      cachedContributionReader(reads),
    );
    const mismatches = [...result.mismatches, ...investorMismatches];
    return { ...result, status: mismatches.length === 0 ? 'in_sync' : 'drift', mismatches };
  } catch (error) {
    return {
      ...result,
      status: 'error',
      code: 'RPC_ERROR',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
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

  const investorReadEntries = onChainInvoices.flatMap((invoice) => {
    const contractId = invoice.escrowContractId || config.contractId;
    const escrowResult = escrowByContract.get(contractId);
    if (escrowResult.error || !escrowResult.data) { return []; }
    return [{
      contractId,
      contributions: contributions.listByInvoice(invoice.id),
    }];
  });
  const investorReads = await fetchInvestorContributions(investorReadEntries);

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
    const result = reconcileInvoice(augmented, escrow);
    results.push(await includeInvestorMismatches(augmented, result, investorReads));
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
  const result = reconcileInvoice(augmented, escrow);
  if (req.query.investors !== 'true' || result.status === 'missing_on_chain') {
    return res.json(result);
  }
  const investorReads = await fetchInvestorContributions([{
    contractId: cid,
    contributions: contributions.listByInvoice(invoice.id),
  }]);
  return res.json(await includeInvestorMismatches(augmented, result, investorReads));
});

module.exports = router;
module.exports.reconcileAll = reconcileAll;
module.exports.getLatestReport = getLatestReport;
module.exports.setLatestReport = setLatestReport;
module.exports.resetLatestReport = resetLatestReport;

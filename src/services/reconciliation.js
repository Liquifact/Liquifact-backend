'use strict';

const { toMinorUnits } = require('../lib/money');

/**
 * Maps an off-chain status string to the expected on-chain u32 value(s).
 * Status 3 (withdrawn) is treated as compatible with the off-chain "funded" state.
 *
 * @type {Record<string, number[]>}
 */
const STATUS_MAP = {
  open: [0],
  funded: [1, 3],
  settled: [2],
  cancelled: [4],
};

/**
 * Converts an XLM/token amount (floating-point, 7 decimal places) to stroops
 * as a BigInt for exact comparison.
 *
 * @param {number} amount off-chain amount (e.g. 100 XLM)
 * @returns {bigint} stroops
 */
function toStroops(amount) {
  // Exact decimal -> minor-unit conversion (no floating point; see lib/money.js).
  // BigInt values are already minor units and pass through unchanged.
  return toMinorUnits(amount);
}

/**
 * Parses a stroop string from the on-chain escrow struct to BigInt.
 *
 * @param {string|number|bigint} value on-chain stroop value
 * @returns {bigint}
 */
function parseOnChainStroops(value) {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'string') {
    return BigInt(value.trim());
  }
  return BigInt(value);
}

/**
 * Maps a decoded human-readable on-chain status name to its contract code.
 *
 * @type {Record<string, number>}
 */
const STATUS_NAME_TO_CODE = {
  open: 0,
  funded: 1,
  settled: 2,
  withdrawn: 3,
  cancelled: 4,
};

/**
 * Reads a field from either the raw snake_case contract struct (or deploy
 * snapshot) or the decoded camelCase `EscrowState` returned by decodeEscrow.
 *
 * @param {object} escrow escrow payload
 * @param {string[]} keys candidate keys, in preference order
 * @returns {*} the first present value, or undefined
 */
function pickEscrowField(escrow, keys) {
  for (const key of keys) {
    if (escrow[key] !== undefined && escrow[key] !== null) {
      return escrow[key];
    }
  }
  return undefined;
}

/**
 * Normalises the numeric contract status code from raw or decoded escrow data.
 *
 * @param {object} escrow escrow payload
 * @returns {number|undefined} numeric contract status code
 */
function onChainStatusValue(escrow) {
  const statusCode = pickEscrowField(escrow, ['statusCode', 'status_code']);
  if (statusCode !== undefined) {
    return Number(statusCode);
  }
  const status = escrow.status;
  if (status === undefined || status === null) {
    return undefined;
  }
  if (typeof status === 'string' && /^-?\d+$/.test(status.trim())) {
    return Number(status);
  }
  if (typeof status === 'string') {
    const mapped = STATUS_NAME_TO_CODE[status.trim().toLowerCase()];
    return mapped === undefined ? status : mapped;
  }
  return Number(status);
}

/**
 * Converts a Unix timestamp (seconds) to a Date.
 *
 * @param {number} ts Unix seconds
 * @returns {Date}
 */
function unixToDate(ts) {
  return new Date(ts * 1000);
}

/**
 * Pure reconciliation function. Compares one off-chain invoice record against
 * a decoded on-chain escrow struct and returns a structured result describing
 * any field-level mismatches.
 *
 * @param {object} invoice  off-chain invoice record from the data store
 * @param {object} escrow   decoded on-chain escrow struct (from get_escrow)
 * @returns {{
 *   invoiceId: string,
 *   contractId: string,
 *   status: 'in_sync'|'drift'|'missing_on_chain'|'error',
 *   mismatches: Array<{field: string, offChain: *, onChain: *, severity: 'critical'|'warning'}>
 * }}
 */
function reconcileInvoice(invoice, escrow) {
  const invoiceId = invoice.id;
  // contractId stored on the invoice takes precedence over the global default;
  // the caller is responsible for supplying the correct contractId here.
  const contractId = invoice.escrowContractId || invoice._resolvedContractId || '';

  if (!escrow) {
    return { invoiceId, contractId, status: 'missing_on_chain', mismatches: [] };
  }

  const mismatches = [];

  const onChainInvoiceId = pickEscrowField(escrow, ['invoice_id', 'invoiceId']);
  const onChainFundedAmount = pickEscrowField(escrow, ['funded_amount', 'fundedAmount']);
  const onChainYieldBps = pickEscrowField(escrow, ['yield_bps', 'yieldBps']);
  const onChainSmeAddress = pickEscrowField(escrow, ['sme_address', 'smeAddress']);
  const onChainStatus = onChainStatusValue(escrow);

  // ── 1. invoice_id (critical) ──────────────────────────────────────────────
  if (onChainInvoiceId !== undefined && onChainInvoiceId !== invoice.id) {
    mismatches.push({
      field: 'invoice_id',
      offChain: invoice.id,
      onChain: onChainInvoiceId,
      severity: 'critical',
    });
  }

  // ── 2. amount in stroops (critical) ──────────────────────────────────────
  if (escrow.amount !== undefined) {
    const offChainStroops = toStroops(invoice.amount);
    const onChainStroops = parseOnChainStroops(escrow.amount);
    if (offChainStroops !== onChainStroops) {
      mismatches.push({
        field: 'amount',
        offChain: offChainStroops.toString(),
        onChain: onChainStroops.toString(),
        severity: 'critical',
      });
    }
  }

  // ── 3. fundedAmount in stroops (critical) ─────────────────────────────────
  if (onChainFundedAmount !== undefined) {
    const offChainFundedStroops = toStroops(invoice.fundedAmount);
    const onChainFundedStroops = parseOnChainStroops(onChainFundedAmount);
    if (offChainFundedStroops !== onChainFundedStroops) {
      mismatches.push({
        field: 'fundedAmount',
        offChain: offChainFundedStroops.toString(),
        onChain: onChainFundedStroops.toString(),
        severity: 'critical',
      });
    }
  }

  // ── 4. status (critical) ──────────────────────────────────────────────────
  if (onChainStatus !== undefined) {
    const expectedOnChainValues = STATUS_MAP[invoice.status];
    if (!expectedOnChainValues || !expectedOnChainValues.includes(onChainStatus)) {
      mismatches.push({
        field: 'status',
        offChain: invoice.status,
        onChain: onChainStatus,
        severity: 'critical',
      });
    }
  }

  // ── 5. yieldBps (critical) ────────────────────────────────────────────────
  if (onChainYieldBps !== undefined) {
    const onChainYield = Number(onChainYieldBps);
    if (invoice.yieldBps !== onChainYield) {
      mismatches.push({
        field: 'yieldBps',
        offChain: invoice.yieldBps,
        onChain: onChainYield,
        severity: 'critical',
      });
    }
  }

  // ── 6. smeAddress (critical) ──────────────────────────────────────────────
  if (onChainSmeAddress !== undefined) {
    if (invoice.smeAddress !== onChainSmeAddress) {
      mismatches.push({
        field: 'smeAddress',
        offChain: invoice.smeAddress,
        onChain: onChainSmeAddress,
        severity: 'critical',
      });
    }
  }

  // ── 7. dueDate vs maturity (warning, ±1 day tolerance = 86400 seconds) ────
  if (escrow.maturity !== undefined && invoice.dueDate) {
    const offChainDate = new Date(invoice.dueDate);
    const onChainDate = unixToDate(Number(escrow.maturity));
    const diffSeconds = Math.abs(offChainDate.getTime() - onChainDate.getTime()) / 1000;
    if (diffSeconds > 86400) {
      mismatches.push({
        field: 'dueDate',
        offChain: invoice.dueDate,
        onChain: onChainDate.toISOString().slice(0, 10),
        severity: 'warning',
      });
    }
  }

  return {
    invoiceId,
    contractId,
    status: mismatches.length === 0 ? 'in_sync' : 'drift',
    mismatches,
  };
}

/**
 * Compares off-chain contribution totals per investor with get_contribution.
 *
 * @param {object} invoice invoice being reconciled
 * @param {Array<{invoiceId: string, investor: string, amountMinor: bigint}>} contributions
 * @param {(contractId: string, investor: string) => Promise<string|number|bigint>} readContribution
 * @returns {Promise<Array<{field: string, investor: string, expected: string, actual: string, severity: 'critical'}>>}
 */
async function reconcileInvestors(invoice, contributions, readContribution) {
  const contractId = invoice.escrowContractId || invoice._resolvedContractId || '';
  const expectedByInvestor = new Map();

  for (const contribution of contributions) {
    if (contribution.invoiceId !== invoice.id) { continue; }
    const amount = BigInt(contribution.amountMinor);
    expectedByInvestor.set(
      contribution.investor,
      (expectedByInvestor.get(contribution.investor) || 0n) + amount,
    );
  }

  const mismatches = [];
  for (const [investor, expected] of expectedByInvestor) {
    const actual = BigInt(await readContribution(contractId, investor));
    if (expected !== actual) {
      mismatches.push({
        field: 'investorContribution',
        investor,
        expected: expected.toString(),
        actual: actual.toString(),
        severity: 'critical',
      });
    }
  }
  return mismatches;
}

module.exports = { reconcileInvoice, reconcileInvestors, toStroops, parseOnChainStroops, STATUS_MAP };

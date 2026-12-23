'use strict';

const { todayAsIso } = require('../utils/clock');
const { toMinorUnits, formatAmount, mulBps } = require('../lib/money');

const MINOR_SCALE = 7;

function toMinor(value) {
  try {
    return toMinorUnits(value);
  } catch (err) {
    if (err instanceof TypeError && err.message.includes('fractional digits')) {
      throw new TypeError('Amount supports at most 7 decimal places');
    }
    throw err;
  }
}

function fromMinor(minor) {
  return formatAmount(typeof minor === 'bigint' ? minor : BigInt(minor), MINOR_SCALE);
}

function couponMinor(principalMinor, yieldBps) {
  const bps = Number(yieldBps || 0);
  return mulBps(typeof principalMinor === 'bigint' ? principalMinor : BigInt(principalMinor), bps);
}

function daysBetween(asOf, maturity) {
  const start = Date.parse(`${asOf}T00:00:00.000Z`);
  const end = Date.parse(`${maturity}T00:00:00.000Z`);
  return Math.round((end - start) / 86400000);
}

/**
 * Calculates days to maturity from today (UTC).
 *
 * @param {string} maturity maturity date in YYYY-MM-DD format
 * @returns {number} days until maturity (negative if matured)
 */
function daysToMaturity(maturity) {
  return daysBetween(todayAsIso(), maturity);
}

function annualisedBps(yieldBps, daysToMaturity) {
  const simple = Math.floor((yieldBps * 365 + daysToMaturity / 2) / daysToMaturity);
  // Effective annualisation is a comparison metric only; never use this float for money.
  const effective = Math.floor(((((1 + yieldBps / 10000) ** (365 / daysToMaturity)) - 1) * 10000) + 0.5);
  return { simpleAnnualisedBps: simple, effectiveAnnualisedBps: effective };
}

/**
 * Rounds each row's bps share down, then hands the leftover minor units
 * ("dust") out one at a time so the rows sum exactly to `bps` of the total.
 * Dust goes to the largest truncated remainder first; ties keep row order.
 *
 * @param {bigint[]} amounts minor-unit base amount per row
 * @param {number} bps basis points
 * @returns {bigint[]} minor-unit share per row
 */
function apportionBps(amounts, bps) {
  const shares = amounts.map((amount) => couponMinor(amount, bps));
  const total = couponMinor(amounts.reduce((sum, amount) => sum + amount, 0n), bps);
  const dust = Number(total - shares.reduce((sum, share) => sum + share, 0n));
  amounts
    .map((amount, index) => ({ index, remainder: (amount * BigInt(bps || 0)) % 10000n }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))
    .slice(0, dust)
    .forEach(({ index }) => { shares[index] += 1n; });
  return shares;
}

/**
 * Splits a settled invoice's principal plus coupon, less the protocol fee,
 * across its investors: one row per investor, ordered by address.
 *
 * The coupon is `yieldBps` of total principal and the fee is `protocolFeeBps`
 * of principal plus coupon, both floored once on the invoice total. Rounding
 * dust is apportioned independently of contribution order, so
 * `sum(payout) === principal + coupon - fee` holds exactly.
 *
 * @param {object} params
 * @param {Array<{ investor: string, amountMinor: bigint }>} params.contributions
 * @param {number} params.yieldBps
 * @param {number} [params.protocolFeeBps]
 * @returns {Array<{ investor: string, principalMinor: bigint, couponMinor: bigint, feeMinor: bigint, payoutMinor: bigint }>}
 */
function allocatePayouts({ contributions, yieldBps, protocolFeeBps = 0 }) {
  const byInvestor = new Map();
  for (const { investor, amountMinor } of contributions) {
    byInvestor.set(investor, (byInvestor.get(investor) || 0n) + amountMinor);
  }
  const investors = [...byInvestor.keys()].sort();
  const principals = investors.map((investor) => byInvestor.get(investor));
  const coupons = apportionBps(principals, yieldBps);
  const gross = principals.map((principal, i) => principal + coupons[i]);
  const fees = apportionBps(gross, protocolFeeBps);
  return investors.map((investor, i) => ({
    investor,
    principalMinor: principals[i],
    couponMinor: coupons[i],
    feeMinor: fees[i],
    payoutMinor: gross[i] - fees[i],
  }));
}

/**
 * Sums payout allocations into formatted decimal-string totals.
 *
 * @param {Array<object>} allocations payout allocations
 * @returns {{ principal: string, coupon: string, fee: string, payout: string, investors: number }}
 */
function payoutTotals(allocations) {
  const sum = (field) => fromMinor(allocations.reduce((acc, a) => acc + a[field], 0n));
  return {
    principal: sum('principalMinor'),
    coupon: sum('couponMinor'),
    fee: sum('feeMinor'),
    payout: sum('payoutMinor'),
    investors: allocations.length,
  };
}

module.exports = {
  MINOR_SCALE,
  toMinor,
  fromMinor,
  couponMinor,
  daysBetween,
  daysToMaturity,
  annualisedBps,
  allocatePayouts,
  payoutTotals,
};

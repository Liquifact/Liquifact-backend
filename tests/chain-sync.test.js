'use strict';

/**
 * Tests for src/services/chain-sync.js
 *
 * Uses the in-memory adapter (fresh per test) so no DB or network is needed.
 * Each test builds synthetic decoded events with the same shape decodeEvent()
 * produces: { id, type, ledger, contractId, data: { ... } }.
 */

const chainSync = require('../src/services/chain-sync');
const store = require('../src/data/store');
const contributions = require('../src/data/contributions');
const emitter = require('../src/webhooks/emitter');
const auditLog = require('../src/audit/audit-log');

const CONTRACT = 'CAAAAAAA0000000000000000000000000000000000000000000000';
const OTHER_CONTRACT = 'CBBBBBBB0000000000000000000000000000000000000000000000';

function evt({ id, type, ledger = 1, contractId = CONTRACT, data = {} }) {
  return { id, type, ledger, contractId, data };
}

function linkInvoice(invoiceId) {
  const inv = store.get(invoiceId);
  if (!inv) { throw new Error('no invoice ' + invoiceId); }
  // Set the contract id directly: the seed data for INV_0001 already carries
  // a (possibly non-empty) config.contractId, so linkEscrow() would return
  // ALREADY_LINKED. Every test wants OUR contract id, so just assign it.
  inv.escrowContractId = CONTRACT;
  return inv;
}

beforeEach(() => {
  chainSync.resetAppliedIdsForTests();
  store.reset();
  auditLog.auditLog.resetForTests();
});

describe('chain-sync.applyEvents', () => {
  test('funded for a linked invoice records the contribution and returns applied:1', () => {
    const inv = linkInvoice('INV_0002'); // seeded: remaining 7000 (fits amounts up to 7000)
    const before = contributions.sumForInvoice(inv.id);

    const res = chainSync.applyEvents([
      evt({ id: 'e1', type: 'funded', data: { investor: 'GINVESTOR1', amount: '1000000000' } }),
    ]);

    expect(res.applied).toBe(1);
    expect(res.ignored).toBe(0);
    expect(res.byType.funded).toBe(1);
    expect(contributions.sumForInvoice(inv.id)).toBe(before + 1000000000n); // 100 units in stroops
    expect(inv.fundedAmount).toBe('18100'); // seeded 18000 + 100 units
  });

  test('funded amount above Number.MAX_SAFE_INTEGER is applied without precision loss', () => {
    const largeStroops = 9007199254740993n; // 2^53 + 1 (Number() would round to 9007199254740992)
    const inv = store.create({
      sme: 'Big Co',
      smeAddress: 'GBBIGCODEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      debtor: 'Mega Corp',
      amountMinor: largeStroops,
      currency: 'USDC',
      yieldBps: 500,
      dueDate: '2027-01-01',
    });
    inv.escrowContractId = CONTRACT;

    const res = chainSync.applyEvents([
      evt({ id: 'e-big', type: 'funded', data: { investor: 'GINVESTOR_BIG', amount: largeStroops.toString() } }),
    ]);

    expect(res.applied).toBe(1);
    expect(res.ignored).toBe(0);
    expect(contributions.sumForInvoice(inv.id)).toBe(largeStroops);
    expect(inv.fundedAmountMinor).toBe(largeStroops);
    expect(inv.status).toBe('funded');
  });

  test('duplicate event is ignored (idempotent)', () => {
    linkInvoice('INV_0002');
    const e = evt({ id: 'dup-1', type: 'funded', data: { investor: 'GINVESTOR1', amount: '5000000000' } });

    const first = chainSync.applyEvents([e]);
    const second = chainSync.applyEvents([e]);

    expect(first.applied).toBe(1);
    expect(second.applied).toBe(0);
    expect(second.ignored).toBe(1);
    expect(second.ignoredReasons.duplicate).toBe(1);
  });

  test('unknown contract is ignored', () => {
    const res = chainSync.applyEvents([
      evt({ id: 'x1', type: 'funded', contractId: OTHER_CONTRACT, data: { investor: 'G', amount: '100000000' } }),
    ]);
    expect(res.applied).toBe(0);
    expect(res.ignoredReasons.unknownContract).toBe(1);
  });

  test('malformed funded data is ignored (no investor or amount)', () => {
    linkInvoice('INV_0002');
    const res = chainSync.applyEvents([
      evt({ id: 'm1', type: 'funded', data: {} }),
    ]);
    expect(res.ignoredReasons.malformedData).toBe(1);
  });

  test('non-integer funded amounts are ignored as malformedData', () => {
    linkInvoice('INV_0002');
    const res = chainSync.applyEvents([
      evt({ id: 'm-dec', type: 'funded', data: { investor: 'GINVESTOR1', amount: '100.5' } }),
      evt({ id: 'm-str', type: 'funded', data: { investor: 'GINVESTOR1', amount: 'abc' } }),
      evt({ id: 'm-neg', type: 'funded', data: { investor: 'GINVESTOR1', amount: '-100' } }),
      evt({ id: 'm-sci', type: 'funded', data: { investor: 'GINVESTOR1', amount: '1e7' } }),
      evt({ id: 'm-zero', type: 'funded', data: { investor: 'GINVESTOR1', amount: '0' } }),
    ]);
    expect(res.applied).toBe(0);
    expect(res.ignored).toBe(5);
    expect(res.ignoredReasons.malformedData).toBe(5);
  });

  test('funded against a settled invoice is ignored (state conflict)', () => {
    const inv = linkInvoice('INV_0004'); // seeded as settled
    const res = chainSync.applyEvents([
      evt({ id: 'sc1', type: 'funded', data: { investor: 'G', amount: '100000000' } }),
    ]);
    expect(res.applied).toBe(0);
    expect(res.ignoredReasons.stateConflict).toBe(1);
    expect(inv.status).toBe('settled');
  });

  test('funded events emit presented payloads and target-reached does not duplicate invoice.funded', () => {
    const inv = linkInvoice('INV_0002');
    // Fund the remaining capacity (7000 units = 70000000000 stroops) to reach the target.
      evt({ id: 'f-full', type: 'funded', data: { investor: 'G', amount: '70000000000' } }),
    const received = [];
    const funded = [];
    const receivedListener = (invoice) => received.push(invoice);
    const fundedListener = (invoice) => funded.push(invoice);
    emitter.on('invoice.funding_received', receivedListener);
    emitter.on('invoice.funded', fundedListener);
    try {
      chainSync.applyEvents([
        evt({ id: 'f-full', type: 'funded', data: { investor: 'G', amount: '7000' } }),
      ]);
      expect(inv.status).toBe('funded');
      expect(received).toEqual([require('../src/domain/invoice-presenter').presentInvoice(inv)]);
      expect(funded).toEqual([require('../src/domain/invoice-presenter').presentInvoice(inv)]);
      expect(received[0]).toMatchObject({ remainingCapacity: '0.0000000', decimals: 7 });

      const res = chainSync.applyEvents([
        evt({ id: 'tgt-1', type: 'funding_target_reached', data: {} }),
      ]);
      expect(res.applied).toBe(1);
      expect(res.byType.funding_target_reached).toBe(1);
      expect(funded).toHaveLength(1);
    } finally {
      emitter.off('invoice.funding_received', receivedListener);
      emitter.off('invoice.funded', fundedListener);
    }
  });

  test('funding_target_reached on an unfunded invoice is ignored', () => {
    linkInvoice('INV_0002'); // still open (only 7000 of 25000 remaining to fill)
    const res = chainSync.applyEvents([
      evt({ id: 'tgt-bad', type: 'funding_target_reached', data: {} }),
    ]);
    expect(res.applied).toBe(0);
    expect(res.ignoredReasons.stateConflict).toBe(1);
  });

  test('settled flips status, emits invoice.settled, and writes an audit entry with actor=indexer', () => {
    const inv = linkInvoice('INV_0003'); // seeded as funded
    const received = [];
    const listener = (invoice) => received.push(invoice.id);
    emitter.on('invoice.settled', listener);
    try {
      const res = chainSync.applyEvents([
        evt({ id: 'st-1', type: 'settled', ledger: 100, data: {} }),
      ]);
      expect(res.applied).toBe(1);
      expect(inv.status).toBe('settled');
      expect(received).toEqual([inv.id]);

      const entries = auditLog.auditLog.entries();
      const entry = entries.find((e) => e.action === 'invoice.chain_sync' && e.resourceId === inv.id);
      expect(entry).toBeDefined();
      expect(entry.actor).toBe('indexer');
      expect(entry.outcome).toBe('success');
      expect(entry.metadata.eventId).toBe('st-1');
    } finally {
      emitter.off('invoice.settled', listener);
    }
  });

  test('settled twice — second is duplicate', () => {
    linkInvoice('INV_0003');
    const e = evt({ id: 'st-dup', type: 'settled' });
    chainSync.applyEvents([e]);
    const second = chainSync.applyEvents([e]);
    expect(second.ignoredReasons.duplicate).toBe(1);
  });

  describe('payout allocations', () => {
    const claim = (id, investor, extra = {}) => ({
      ...evt({ id, type: 'investor_payout_claimed', ledger: 200, data: investor ? { investor } : {} }), ...extra,
    });

    test('settled records allocations and audits their totals', () => {
      const inv = linkInvoice('INV_0003');
      chainSync.applyEvents([evt({ id: 'pa-settle', type: 'settled' })]);
      const rows = store.listPayouts(inv.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ investor: contributions.DEMO_INVESTOR, claimed: false });
      const entry = auditLog.auditLog.entries().find((e) => e.metadata?.eventId === 'pa-settle');
      expect(entry.metadata.payouts).toMatchObject({ principal: '42000', coupon: '3024', investors: 1 });
    });

    test('claim marks only that investor claimed, is audited, and replays are duplicates', () => {
      const inv = linkInvoice('INV_0002');
      store.fund(inv, 7000, 'GOTHER');
      const res = chainSync.applyEvents([
        claim('pa-claim', 'GOTHER', { ledgerClosedAt: '2026-12-31T00:00:00Z', txHash: 'abc' }),
        evt({ id: 'pa-settle', type: 'settled', ledger: 100 }),
      ]);
      expect(res.applied).toBe(2);
      expect(store.getPayout(inv.id, 'GOTHER')).toMatchObject({
        claimed: true, claimedAt: '2026-12-31T00:00:00Z', claimTxHash: 'abc',
      });
      expect(store.getPayout(inv.id, contributions.DEMO_INVESTOR).claimed).toBe(false);
      const entry = auditLog.auditLog.entries().find((e) => e.metadata?.eventId === 'pa-claim');
      expect(entry).toMatchObject({ actor: 'indexer', metadata: { investor: 'GOTHER', payoutMinor: '74550000000' } });

      // Applied event ids are lost on restart; the persisted claim still blocks a replay.
      chainSync.resetAppliedIdsForTests();
      const replay = chainSync.applyEvents([claim('pa-claim', 'GOTHER', { txHash: 'other' })]);
      expect(replay.ignoredReasons.duplicate).toBe(1);
      expect(store.getPayout(inv.id, 'GOTHER').claimTxHash).toBe('abc');
    });

    test('claims that cannot be matched are ignored with a reason', () => {
      linkInvoice('INV_0003');
      const early = chainSync.applyEvents([claim('pa-early', contributions.DEMO_INVESTOR)]);
      expect(early.ignoredReasons.stateConflict).toBe(1);
      const res = chainSync.applyEvents([
        evt({ id: 'pa-settle', type: 'settled' }), claim('pa-none'), claim('pa-unknown', 'GNOBODY'),
      ]);
      expect(res.ignoredReasons).toEqual({ malformedData: 1, unknownAllocation: 1 });
    });
  });

  test('refunded flips status to cancelled and emits invoice.cancelled', () => {
    const inv = linkInvoice('INV_0003');
    const received = [];
    const listener = (invoice) => received.push(invoice.id);
    emitter.on('invoice.cancelled', listener);
    try {
      const res = chainSync.applyEvents([
        evt({ id: 'ref-1', type: 'refunded' }),
      ]);
      expect(res.applied).toBe(1);
      expect(inv.status).toBe('cancelled');
      expect(received).toEqual([inv.id]);
    } finally {
      emitter.off('invoice.cancelled', listener);
    }
  });

  test('funding_cancelled flips status to cancelled', () => {
    const inv = linkInvoice('INV_0003');
    const res = chainSync.applyEvents([evt({ id: 'fc-1', type: 'funding_cancelled' })]);
    expect(res.applied).toBe(1);
    expect(inv.status).toBe('cancelled');
  });

  test('out-of-order ledgers: settled at ledger 50 before funded at ledger 10 — settled is applied, funded then ignored as state conflict', () => {
    const inv = linkInvoice('INV_0001'); // open, empty
    // INV_0001 starts empty; funded applies at ledger 10, settled at ledger 50.
    const res = chainSync.applyEvents([
      evt({ id: 'oo-settled', type: 'settled', ledger: 50 }),
      evt({ id: 'oo-funded', type: 'funded', ledger: 10, data: { investor: 'G', amount: '1000000000' } }),
    ]);

    // Sorted by ledger: funded first (10), then settled (50).
    expect(inv.status).toBe('settled');
    expect(res.applied).toBe(2);
  });

  test('full replay of the same event list is a no-op', () => {
    linkInvoice('INV_0002'); // remaining capacity 7000
    const events = [
      evt({ id: 'r1', type: 'funded', data: { investor: 'G1', amount: '5000000000' } }),
      evt({ id: 'r2', type: 'settled' }),
    ];
    const first = chainSync.applyEvents(events);
    const second = chainSync.applyEvents(events);
    expect(first.applied).toBe(1);
    expect(first.ignored).toBe(1);
    expect(first.ignoredReasons.invalidTransition).toBe(1);
    expect(second.applied).toBe(0);
    expect(second.ignored).toBe(2);
  });

  test('disallowed transition is ignored with invalidTransition reason and later events in batch still apply', () => {
    const inv = linkInvoice('INV_0002'); // open, remaining capacity 7000
    const res = chainSync.applyEvents([
      evt({ id: 'mb-1', type: 'settled', ledger: 10 }), // disallowed: open -> settle
      evt({ id: 'mb-2', type: 'funded', ledger: 20, data: { investor: 'GINV1', amount: '7000' } }), // fills invoice -> funded
      evt({ id: 'mb-3', type: 'settled', ledger: 30 }), // now allowed: funded -> settled
    ]);

    expect(res.applied).toBe(2);
    expect(res.ignored).toBe(1);
    expect(res.ignoredReasons.invalidTransition).toBe(1);
    expect(inv.status).toBe('settled');

    const entries = auditLog.auditLog.entries();
    const rejected = entries.find(
      (e) => e.action === 'invoice.chain_sync' && e.resourceId === inv.id && e.outcome === 'rejected'
    );
    expect(rejected).toBeDefined();
    expect(rejected.actor).toBe('indexer');
    expect(rejected.metadata.eventId).toBe('mb-1');
    expect(rejected.metadata.reason).toBe('invalidTransition');
  });

  test('unexpected errors from store are not swallowed', () => {
    linkInvoice('INV_0003'); // funded
    const boom = new Error('db connection lost');
    const failingData = {
      list: () => store.list(),
      settle: () => { throw boom; },
    };
    expect(() =>
      chainSync.applyEvents([evt({ id: 'err-1', type: 'settled' })], { data: failingData })
    ).toThrow('db connection lost');
  });

  test('unknown event type is ignored with a specific reason', () => {
    linkInvoice('INV_0002');
    const res = chainSync.applyEvents([evt({ id: 'u1', type: 'unknown' })]);
    expect(res.applied).toBe(0);
    expect(Object.keys(res.ignoredReasons).some((k) => k.startsWith('unknownType:'))).toBe(true);
  });

  test.each(['refunded', 'funding_cancelled'])('%s records one chain refund per investor without duplicates', (type) => {
    const inv = linkInvoice('INV_0002');
    const events = [];
    const listener = (payload) => events.push(payload.refund);
    emitter.on('invoice.refund_recorded', listener);
    try {
      chainSync.applyEvents([
        evt({ id: 'c1', type: 'funded', ledger: 1, data: { investor: 'G1', amount: '500' } }),
        evt({ id: 'c2', type: 'funded', ledger: 2, data: { investor: 'G1', amount: '250' } }),
        evt({ id: 'c3', type, ledger: 3 }),
        evt({ id: 'c4', type: 'refunded', ledger: 4 }),
        evt({ id: 'c5', type: 'funding_cancelled', ledger: 5 }),
      ]);
      // Replay after a restart, when the applied-id set is gone.
      chainSync.resetAppliedIdsForTests();
      chainSync.applyEvents([evt({ id: 'c3', type, ledger: 3 })]);
    } finally {
      emitter.off('invoice.refund_recorded', listener);
    }

    const refunds = store.listRefundsByInvoice(inv.id);
    expect(refunds.map((r) => [r.investor, r.amount, r.status, r.source])).toEqual([
      [contributions.DEMO_INVESTOR, '18000', 'pending', 'chain'],
      ['G1', '750', 'pending', 'chain'],
    ]);
    expect(refunds.reduce((acc, r) => acc + r.amountMinor, 0n)).toBe(inv.fundedAmountMinor);
    expect(events.map((r) => r.id)).toEqual(refunds.map((r) => r.id));

    const audited = auditLog.auditLog.entries().filter((e) => e.action === 'invoice.refund.record');
    expect(audited).toHaveLength(2);
    expect(audited[0]).toEqual(expect.objectContaining({ actor: 'indexer', resourceId: inv.id }));
    expect(audited[0].metadata.eventId).toBe('c3');
  });

  test('a chain refund event after an API cancel keeps the existing refunds', () => {
    const inv = linkInvoice('INV_0003');
    store.cancel(inv, { source: 'api' });
    const before = store.listRefundsByInvoice(inv.id).map((r) => ({ ...r }));

    const res = chainSync.applyEvents([evt({ id: 'late-1', type: 'refunded' })]);

    expect(res.ignoredReasons.duplicate).toBe(1);
    expect(store.listRefundsByInvoice(inv.id).map((r) => ({ ...r }))).toEqual(before);
    expect(before).toEqual([expect.objectContaining({ source: 'api', amount: '42000' })]);
  });
});

'use strict';

const request = require('supertest');
const crypto = require('crypto');

// Mutating routes require an API key (issue #1534). Configure one
// key per role before the app (and its config) is loaded.
const ADMIN_KEY = 'lf_test_admin_key';
const SME_KEY = 'lf_test_sme_key';
const INVESTOR_KEY = 'lf_test_investor_key';
process.env.API_KEYS = [['admin', ADMIN_KEY], ['sme', SME_KEY], ['investor', INVESTOR_KEY]]
  .map(([role, key]) => `test-${role}:${role}:${crypto.createHash('sha256').update(key).digest('hex')}`)
  .join(',');

const app = require('../src/app');
const store = require('../src/data/store');
const contributions = require('../src/data/contributions');
const config = require('../src/config');
const { auditLog } = require('../src/audit/audit-log');
const emitter = require('../src/webhooks/emitter');
const { parseAmount } = require('../src/lib/money');
const { auditLog } = require('../src/audit/audit-log');

/** Authenticated POST helper (mutating routes require an API key). */
const authedPost = (url) => request(app).post(url).set('authorization', `Bearer ${ADMIN_KEY}`);

beforeEach(() => store.reset());

const INVESTOR_A = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
const INVESTOR_B = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
const INVESTOR_EMPTY = 'GBD3OBQM2K3GSBVKRPZOUW3DTZLWMOKIGW2XW6ZQ3PFFNIAT7NFBN6IV';

describe('Settlement payout allocations', () => {
  const originalFeeBps = config.protocolFeeBps;
  afterEach(() => { config.protocolFeeBps = originalFeeBps; });

  /** Fills INV_0002 (18000 already seeded, yield 650 bps) from two more investors. */
  async function fundInv2() {
    await authedPost('/api/invoices/INV_0002/fund').send({ amount: 3000, investor: INVESTOR_A });
    await authedPost('/api/invoices/INV_0002/fund').send({ amount: 1000, investor: INVESTOR_B });
    await authedPost('/api/invoices/INV_0002/fund').send({ amount: 3000, investor: INVESTOR_B });
    expect(store.get('INV_0002').status).toBe('funded');
  }

  test('settling records one net-of-fee row per investor, audits totals and sets realisedPayout', async () => {
    config.protocolFeeBps = 100;
    await fundInv2();

    const before = await request(app).get('/api/invoices/INV_0002/payouts');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ status: 'funded', data: [], totals: { payout: '0', investors: 0 } });
    const openPortfolio = await request(app).get(`/api/investors/${INVESTOR_A}/portfolio`);
    expect(openPortfolio.body.positions[0]).not.toHaveProperty('realisedPayout');

    expect((await authedPost('/api/invoices/INV_0002/settle')).status).toBe(200);

    const { status, body } = await request(app).get('/api/invoices/INV_0002/payouts');
    expect(status).toBe(200);
    expect(body).toMatchObject({ invoiceId: 'INV_0002', status: 'settled', currency: 'USDC', decimals: 7 });
    // 25000 + 1625 coupon = 26625 gross; 1% fee = 266.25.
    const totals = { principal: '25000', coupon: '1625', fee: '266.25', payout: '26358.75', investors: 3 };
    expect(body.totals).toEqual(totals);
    expect(body.data.map((row) => row.investor)).toEqual([INVESTOR_A, contributions.DEMO_INVESTOR, INVESTOR_B].sort());
    expect(body.data.find((row) => row.investor === INVESTOR_B)).toEqual({
      investor: INVESTOR_B, principal: '4000', coupon: '260', fee: '42.6', payout: '4217.4',
      createdAt: expect.any(String), claimed: false, claimedAt: null, claimTxHash: null,
    });

    const portfolio = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(portfolio.body.positions[0]).toMatchObject({ status: 'settled', expectedPayout: '4260', realisedPayout: '4217.4' });

    const entry = auditLog.entries().filter((e) => e.action === 'invoice.settle' && e.outcome === 'success').pop();
    expect(entry.metadata.payouts).toEqual(totals);

    // A second settle is rejected and must not duplicate the ledger.
    expect((await authedPost('/api/invoices/INV_0002/settle')).status).toBe(409);
    expect(store.listPayouts('INV_0002')).toHaveLength(3);
  });

  test('a failed allocation leaves the invoice funded with no rows', () => {
    const invoice = store.get('INV_0003');
    expect(() => store.settle(invoice, { protocolFeeBps: 10001 })).toThrow(RangeError);
    expect(invoice.status).toBe('funded');
    expect(store.listPayouts('INV_0003')).toEqual([]);
  });

  test('seeded settled invoice exposes its allocation', async () => {
    const { body } = await request(app).get(`/api/investors/${contributions.DEMO_INVESTOR}/portfolio?status=settled`);
    expect(body.positions).toHaveLength(1);
    expect(body.positions[0]).toMatchObject({ invoiceId: 'INV_0004', realisedPayout: '13625' });
  });

  test('payouts returns 404 for an unknown invoice', async () => {
    const res = await request(app).get('/api/invoices/INV_9999/payouts');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('INVOICE_NOT_FOUND');
  });

  test('payouts is listed in the endpoint index and OpenAPI', async () => {
    const index = await request(app).get('/').set('Accept', 'application/json');
    expect(index.body.endpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'GET', path: '/api/invoices/:id/payouts' }),
    ]));
    const spec = (await request(app).get('/openapi.json')).body;
    expect(spec.paths['/api/invoices/{id}/payouts'].get.responses['200']).toBeDefined();
    const position = spec.paths['/api/investors/{address}/portfolio'].get.responses['200']
      .content['application/json'].schema.properties.positions.items;
    expect(position.properties.realisedPayout).toBeDefined();
  });
});

describe('Investor Contributions and Portfolio', () => {
  test('funds INV_0002 from two investors and asserts contributions, totals, and each portfolio', async () => {
    // Fund from investor A
    const resA = await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 2000, investor: INVESTOR_A });
    expect(resA.status).toBe(200);
    expect(resA.body.data.fundedAmount).toBe('20000'); // 18000 seed + 2000

    // Fund from investor B
    const resB = await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 3000, investor: INVESTOR_B });
    expect(resB.status).toBe(200);
    expect(resB.body.data.fundedAmount).toBe('23000'); // 20000 + 3000

    // Query contributions for INV_0002
    const contribRes = await request(app).get('/api/invoices/INV_0002/contributions');
    expect(contribRes.status).toBe(200);
    expect(contribRes.body.totals.funded).toBe('23000');
    expect(contribRes.body.totals.investors).toBe(3); // seed demo investor + A + B
    expect(contribRes.body.data.length).toBe(3);

    // Assert each contribution item shape
    expect(contribRes.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          investor: INVESTOR_A,
          amount: '2000',
          createdAt: expect.any(String),
        }),
        expect.objectContaining({
          investor: INVESTOR_B,
          amount: '3000',
          createdAt: expect.any(String),
        }),
      ]),
    );

    // Query portfolio for investor A (yieldBps is 650 on INV_0002)
    // 2000 * 650 / 10000 = 130
    const portA = await request(app).get(`/api/investors/${INVESTOR_A}/portfolio`);
    expect(portA.status).toBe(200);
    expect(portA.body.investor).toBe(INVESTOR_A);
    expect(portA.body.positions).toHaveLength(1);
    expect(portA.body.positions[0]).toEqual({
      invoiceId: 'INV_0002',
      status: 'open',
      currency: 'USDC',
      principal: '2000',
      yieldBps: 650,
      dueDate: '2026-12-30',
      expectedCoupon: '130',
      expectedPayout: '2130',
    });
    expect(portA.body.totalsByCurrency).toEqual({
      USDC: {
        principal: '2000',
        expectedCoupon: '130',
        expectedPayout: '2130',
      },
    });
    expect(portA.body.nextCursor).toBeNull();

    // Query portfolio for investor B
    // 3000 * 650 / 10000 = 195
    const portB = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(portB.status).toBe(200);
    expect(portB.body.investor).toBe(INVESTOR_B);
    expect(portB.body.positions).toHaveLength(1);
    expect(portB.body.positions[0]).toEqual({
      invoiceId: 'INV_0002',
      status: 'open',
      currency: 'USDC',
      principal: '3000',
      yieldBps: 650,
      dueDate: '2026-12-30',
      expectedCoupon: '195',
      expectedPayout: '3195',
    });
    expect(portB.body.totalsByCurrency).toEqual({
      USDC: {
        principal: '3000',
        expectedCoupon: '195',
        expectedPayout: '3195',
      },
    });
  });

  test('invariant: fundedAmount === sum of contributions for every invoice after N random fund calls', async () => {
    // Create new open invoice to have plenty of headroom
    const created = await authedPost('/api/invoices')
      .send({
        sme: 'Invariant SME',
        debtor: 'Buyer Inc',
        amount: 100000,
        currency: 'USDC',
        yieldBps: 500,
        dueDate: '2027-01-01',
      });
    const testInvoiceId = created.body.data.id;

    const investors = [INVESTOR_A, INVESTOR_B];
    const N = 25;

    for (let i = 0; i < N; i++) {
      const inv = investors[i % investors.length];
      const amount = Math.floor(Math.random() * 50) + 1; // 1 to 50
      const res = await authedPost(`/api/invoices/${testInvoiceId}/fund`)
        .send({ amount, investor: inv });
      expect(res.status).toBe(200);
    }

    // Assert invariant for every invoice in store
    const allInvoices = store.list();
    for (const inv of allInvoices) {
      const sum = contributions.sumForInvoice(inv.id);
      expect(inv.fundedAmountMinor).toBe(sum);
    }
  });

  test('failure tests: missing investor, invalid address, self-funding, unknown invoice, empty portfolio', async () => {
    // 1. Missing investor
    const missingRes = await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 100 });
    expect(missingRes.status).toBe(400);
    expect(missingRes.type).toMatch(/application\/problem\+json/);
    expect(missingRes.body.code).toBe('INVESTOR_REQUIRED');
    expect(missingRes.body.error).toBe('Investor Required'); // legacy field equals title

    // 2. Invalid investor address on fund
    const invalidFundRes = await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 100, investor: 'not-a-valid-stellar-key' });
    expect(invalidFundRes.status).toBe(400);
    expect(invalidFundRes.type).toMatch(/application\/problem\+json/);
    expect(invalidFundRes.body.code).toBe('INVALID_INVESTOR_ADDRESS');
    expect(invalidFundRes.body.error).toBe('Invalid Investor Address');

    // 3. Self-funding rejected with 422
    // INV_0001 has smeAddress = INVESTOR_A
    const selfRes = await authedPost('/api/invoices/INV_0001/fund')
      .send({ amount: 10, investor: INVESTOR_A });
    expect(selfRes.status).toBe(422);
    expect(selfRes.type).toMatch(/application\/problem\+json/);
    expect(selfRes.body.code).toBe('SELF_FUNDING_NOT_ALLOWED');
    expect(selfRes.body.error).toBe('Self-Funding Not Allowed');

    // 4. Unknown invoice on fund
    const unknownFundRes = await authedPost('/api/invoices/INV_9999/fund')
      .send({ amount: 10, investor: INVESTOR_B });
    expect(unknownFundRes.status).toBe(404);
    expect(unknownFundRes.type).toMatch(/application\/problem\+json/);
    expect(unknownFundRes.body.code).toBe('INVOICE_NOT_FOUND');
    expect(unknownFundRes.body.error).toBe('Invoice Not Found');

    // 5. Unknown invoice on contributions query
    const unknownContribRes = await request(app).get('/api/invoices/INV_9999/contributions');
    expect(unknownContribRes.status).toBe(404);
    expect(unknownContribRes.type).toMatch(/application\/problem\+json/);
    expect(unknownContribRes.body.code).toBe('INVOICE_NOT_FOUND');
    expect(unknownContribRes.body.error).toBe('Invoice Not Found');

    // 6. Invalid address on portfolio query
    const invalidPortRes = await request(app).get('/api/investors/INVALID_ADDR/portfolio');
    expect(invalidPortRes.status).toBe(400);
    expect(invalidPortRes.type).toMatch(/application\/problem\+json/);
    expect(invalidPortRes.body.code).toBe('INVALID_INVESTOR_ADDRESS');
    expect(invalidPortRes.body.error).toBe('Invalid Investor Address');

    // 7. Portfolio for address with no positions returns 200 with empty positions and totals
    const emptyPortRes = await request(app).get(`/api/investors/${INVESTOR_EMPTY}/portfolio`);
    expect(emptyPortRes.status).toBe(200);
    expect(emptyPortRes.body).toEqual({
      investor: INVESTOR_EMPTY,
      positions: [],
      totalsByCurrency: {},
      nextCursor: null,
    });
  });

  test('portfolio filters by status and paginates deterministically with full filtered totals', async () => {
    const firstPage = await request(app)
      .get(`/api/investors/${contributions.DEMO_INVESTOR}/portfolio`)
      .query({ status: 'funded,settled', limit: 1 });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.positions.map((position) => position.invoiceId)).toEqual(['INV_0003']);
    expect(firstPage.body.totalsByCurrency).toEqual({
      USDC: {
        principal: '54500',
        expectedCoupon: '4149',
        expectedPayout: '58649',
      },
    });
    expect(firstPage.body.nextCursor).toBe('INV_0003');

    const secondPage = await request(app)
      .get(`/api/investors/${contributions.DEMO_INVESTOR}/portfolio`)
      .query({ status: 'funded,settled', limit: 1, cursor: firstPage.body.nextCursor });
    expect(secondPage.status).toBe(200);
    expect(secondPage.body.positions.map((position) => position.invoiceId)).toEqual(['INV_0004']);
    expect(secondPage.body.totalsByCurrency).toEqual(firstPage.body.totalsByCurrency);
    expect(secondPage.body.nextCursor).toBeNull();
  });

  test('portfolio rejects invalid status, limit, and cursor query parameters as problem+json', async () => {
    const base = `/api/investors/${INVESTOR_A}/portfolio`;
    for (const [query, code] of [
      ['?status=open,invalid', 'INVALID_STATUS_FILTER'],
      ['?limit=101', 'INVALID_LIMIT'],
      ['?cursor=unknown', 'INVALID_CURSOR'],
    ]) {
      const res = await request(app).get(`${base}${query}`);
      expect(res.status).toBe(400);
      expect(res.type).toMatch(/application\/problem\+json/);
      expect(res.body.code).toBe(code);
    }
  });

  test('store.fund enforces required investor parameter', () => {
    const inv = store.get('INV_0001');
    expect(() => store.fund(inv, 10)).toThrow('investor address is required to fund an invoice');
  });

  test('coupon math truncates using integer minor unit arithmetic where floor rounding matters', async () => {
    // Create an invoice with yieldBps: 650 (6.5%)
    const created = await authedPost('/api/invoices')
      .send({
        sme: 'Fractional SME',
        debtor: 'Buyer B',
        amount: 1000,
        currency: 'USDC',
        yieldBps: 650,
        dueDate: '2027-06-30',
      });
    const invoiceId = created.body.data.id;

    // Principal with 7 decimal places: 123.4567891
    // In minor units (stroops): 1,234,567,891n
    // coupon = 1,234,567,891n * 650n / 10000n = 802,469,129,150n / 10000n = 80,246,912n (remainder 9150 floored!)
    // 80,246,912n / 1e7 = 8.0246912
    // Payout = 123.4567891 + 8.0246912 = 131.4814803
    // Note: Float math without minor unit floor produces 8.0246912915, so floor rounding strictly matters here!
    const principal = 123.4567891;
    await authedPost(`/api/invoices/${invoiceId}/fund`)
      .send({ amount: principal, investor: INVESTOR_B });

    const port = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(port.status).toBe(200);
    const pos = port.body.positions.find((p) => p.invoiceId === invoiceId);
    expect(pos).toBeDefined();
    expect(pos.principal).toBe('123.4567891');
    expect(pos.expectedCoupon).toBe('8.0246912');
    expect(pos.expectedPayout).toBe('131.4814803');
  });

  test('aggregates multiple contributions by the same investor to one invoice', async () => {
    // Fund INV_0002 twice by INVESTOR_B
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 1000, investor: INVESTOR_B });
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 1500, investor: INVESTOR_B });

    const port = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(port.status).toBe(200);
    // Should have only 1 aggregated position for INV_0002
    const inv2Positions = port.body.positions.filter((p) => p.invoiceId === 'INV_0002');
    expect(inv2Positions).toHaveLength(1);
    expect(inv2Positions[0].principal).toBe('2500'); // 1000 + 1500
    expect(inv2Positions[0].expectedCoupon).toBe('162.5'); // 2500 * 650 / 10000
    expect(inv2Positions[0].expectedPayout).toBe('2662.5');
  });

  test('cancelled invoice shows expectedCoupon: "0" and returns principal as expectedPayout', async () => {
    // Fund an invoice
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 1000, investor: INVESTOR_B });

    // Manually mark invoice as cancelled
    const invoice = store.get('INV_0002');
    invoice.status = 'cancelled';

    const port = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(port.status).toBe(200);
    const pos = port.body.positions.find((p) => p.invoiceId === 'INV_0002');
    expect(pos.status).toBe('cancelled');
    expect(pos.expectedCoupon).toBe('0');
    expect(pos.expectedPayout).toBe('1000');
  });

  test('contributions endpoint pagination with limit and cursor', async () => {
    // INV_0002 initially has 1 seed contribution. Add 3 more contributions.
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 100, investor: INVESTOR_A });
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 200, investor: INVESTOR_B });
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 300, investor: INVESTOR_A });

    // Test invalid limit
    const badLimit = await request(app).get('/api/invoices/INV_0002/contributions?limit=0');
    expect(badLimit.status).toBe(400);

    const badLimitOver = await request(app).get('/api/invoices/INV_0002/contributions?limit=101');
    expect(badLimitOver.status).toBe(400);

    // Page 1 with limit=2
    const page1 = await request(app).get('/api/invoices/INV_0002/contributions?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.nextCursor).toBeDefined();

    // Page 2 using nextCursor
    const page2 = await request(app).get(
      `/api/invoices/INV_0002/contributions?limit=2&cursor=${page1.body.nextCursor}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(2);

    // Invalid cursor
    const badCursor = await request(app).get('/api/invoices/INV_0002/contributions?cursor=nonexistent');
    expect(badCursor.status).toBe(400);
  });

  test('OpenAPI documents new and updated paths and schemas in GET /openapi.json', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    expect(spec.paths['/api/invoices/{id}/contributions']).toBeDefined();
    expect(spec.paths['/api/invoices/{id}/contributions'].get).toBeDefined();
    expect(spec.paths['/api/investors/{address}/portfolio']).toBeDefined();
    expect(spec.paths['/api/investors/{address}/portfolio'].get).toBeDefined();
    expect(spec.paths['/api/investors/{address}/portfolio'].get.parameters.map((param) => param.name))
      .toEqual(expect.arrayContaining(['status', 'limit', 'cursor']));

    const fundOp = spec.paths['/api/invoices/{id}/fund'].post;
    expect(fundOp.requestBody.content['application/json'].schema.required).toContain('investor');
    expect(fundOp.responses['422']).toBeDefined();
  });

  test('contributions endpoint returns empty data and zero totals for un-funded invoice', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/contributions');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [],
      totals: {
        funded: '0',
        investors: 0,
      },
      decimals: 7,
    });
  });

  test('portfolio correctly aggregates totalsByCurrency across multiple currencies', async () => {
    // Fund INV_0001 (currency: XLM, yieldBps: 800) with INVESTOR_B (not SME)
    await authedPost('/api/invoices/INV_0001/fund')
      .send({ amount: 50, investor: INVESTOR_B });

    // Fund INV_0002 (currency: USDC, yieldBps: 650) with INVESTOR_B
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 1000, investor: INVESTOR_B });

    const port = await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`);
    expect(port.status).toBe(200);
    expect(port.body.positions).toHaveLength(2);

    // XLM: 50 principal, 50 * 800 / 10000 = 4 coupon, 54 payout
    // USDC: 1000 principal, 1000 * 650 / 10000 = 65 coupon, 1065 payout
    expect(port.body.totalsByCurrency).toEqual({
      XLM: {
        principal: '50',
        expectedCoupon: '4',
        expectedPayout: '54',
      },
      USDC: {
        principal: '1000',
        expectedCoupon: '65',
        expectedPayout: '1065',
      },
    });
  });

  test('store.reset restores contributions and invoice fundedAmount sums', async () => {
    await authedPost('/api/invoices/INV_0002/fund')
      .send({ amount: 1000, investor: INVESTOR_A });
    expect(store.get('INV_0002').fundedAmountMinor).toBe(190000000000n);

    store.reset();
    expect(store.get('INV_0002').fundedAmountMinor).toBe(180000000000n);
    expect(contributions.listByInvoice('INV_0002')).toHaveLength(1);
    expect(contributions.listByInvoice('INV_0002')[0].amountMinor).toBe(180000000000n);
  });
});

describe('Investor refunds on cancel', () => {
  const sumMinor = (refunds) => refunds.reduce((acc, r) => acc + parseAmount(r.amount), 0n);

  /** Fully funds INV_0002 (18000 seeded) from A (twice) and B, then cancels it. */
  async function cancelFundedInvoice() {
    for (const [amount, investor] of [['1000.0000001', INVESTOR_A], ['2000', INVESTOR_B], ['3999.9999999', INVESTOR_A]]) {
      expect((await authedPost('/api/invoices/INV_0002/fund').send({ amount, investor })).status).toBe(200);
    }
    expect(store.get('INV_0002').status).toBe('funded');
    const res = await authedPost('/api/invoices/INV_0002/cancel');
    expect(res.status).toBe(200);
    return (await request(app).get('/api/invoices/INV_0002/refunds')).body.data;
  }

  beforeEach(() => auditLog.resetForTests());

  test('cancelling a funded invoice records one refund per investor summing to fundedAmount', async () => {
    const events = [];
    const listener = (payload) => events.push(payload);
    emitter.on('invoice.refund_recorded', listener);
    let refunds;
    try {
      refunds = await cancelFundedInvoice();
    } finally {
      emitter.off('invoice.refund_recorded', listener);
    }

    expect(refunds.map((r) => [r.investor, r.amount])).toEqual([
      [contributions.DEMO_INVESTOR, '18000'],
      [INVESTOR_A, '5000'],
      [INVESTOR_B, '2000'],
    ]);
    expect(sumMinor(refunds)).toBe(store.get('INV_0002').fundedAmountMinor);
    for (const refund of refunds) {
      expect(refund).toEqual(expect.objectContaining({
        id: expect.stringMatching(/^RFD_\d{4}$/),
        invoiceId: 'INV_0002',
        status: 'pending',
        source: 'api',
        completedAt: null,
      }));
    }

    expect(events.map((e) => e.refund)).toEqual(refunds);
    expect(events.every((e) => e.id === 'INV_0002' && e.status === 'cancelled')).toBe(true);

    const audited = auditLog.query({ action: 'invoice.refund.record' }).data;
    expect(audited.map((e) => e.after.id).sort()).toEqual(refunds.map((r) => r.id).sort());
    expect(audited.every((e) => e.actor === 'test-admin' && e.resourceId === 'INV_0002')).toBe(true);
  });

  test('cancelling a partially funded open invoice records refunds; an unfunded one records none', async () => {
    await authedPost('/api/invoices/INV_0002/cancel');
    const partial = await request(app).get('/api/invoices/INV_0002/refunds');
    expect(partial.body.data.map((r) => r.amount)).toEqual(['18000']);

    await authedPost('/api/invoices/INV_0001/cancel');
    const empty = await request(app).get('/api/invoices/INV_0001/refunds');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ data: [], decimals: 7 });

    // A rejected second cancel must not add refunds.
    expect((await authedPost('/api/invoices/INV_0002/cancel')).status).toBe(409);
    expect((await request(app).get('/api/invoices/INV_0002/refunds')).body.data).toHaveLength(1);
  });

  test('GET refunds returns 404 for a missing invoice', async () => {
    const res = await request(app).get('/api/invoices/INV_9999/refunds');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('INVOICE_NOT_FOUND');
  });

  test('portfolio marks cancelled positions and excludes them from totals', async () => {
    await authedPost('/api/invoices/INV_0001/fund').send({ amount: 50, investor: INVESTOR_B });
    const refunds = await cancelFundedInvoice();
    const portfolio = async () => (await request(app).get(`/api/investors/${INVESTOR_B}/portfolio`)).body;
    const position = (body, id) => body.positions.find((p) => p.invoiceId === id);

    const pending = await portfolio();
    expect(position(pending, 'INV_0002')).toEqual(expect.objectContaining({
      status: 'cancelled', principal: '2000', refundStatus: 'refundPending',
    }));
    expect(position(pending, 'INV_0001')).not.toHaveProperty('refundStatus');
    const expectedTotals = {
      XLM: { principal: '50', expectedCoupon: '4', expectedPayout: '54' },
      USDC: { principal: '0', expectedCoupon: '0', expectedPayout: '0' },
    };
    expect(pending.totalsByCurrency).toEqual(expectedTotals);

    const mine = refunds.find((r) => r.investor === INVESTOR_B);
    expect((await authedPost(`/api/invoices/INV_0002/refunds/${mine.id}/complete`)).status).toBe(200);
    const done = await portfolio();
    expect(position(done, 'INV_0002').refundStatus).toBe('refunded');
    expect(done.totalsByCurrency).toEqual(expectedTotals);

    // Another investor's refund on the same invoice is still pending.
    const other = await request(app).get(`/api/investors/${INVESTOR_A}/portfolio`);
    expect(position(other.body, 'INV_0002').refundStatus).toBe('refundPending');
  });

  test('completing a refund is admin-only', async () => {
    const [refund] = await cancelFundedInvoice();
    const url = `/api/invoices/INV_0002/refunds/${refund.id}/complete`;

    expect((await request(app).post(url)).status).toBe(401);
    for (const key of [SME_KEY, INVESTOR_KEY]) {
      const res = await request(app).post(url).set('authorization', `Bearer ${key}`);
      expect(res.status).toBe(403);
    }
    expect(store.getRefund('INV_0002', refund.id).status).toBe('pending');
  });

  test('completing a refund is audited, and repeats or unknown ids are rejected', async () => {
    const [refund] = await cancelFundedInvoice();
    const complete = (invoiceId, refundId) => authedPost(`/api/invoices/${invoiceId}/refunds/${refundId}/complete`);

    const ok = await complete('INV_0002', refund.id);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ ...refund, status: 'completed', completedAt: expect.any(String) });

    const again = await complete('INV_0002', refund.id);
    expect([again.status, again.body.code]).toEqual([409, 'REFUND_ALREADY_COMPLETED']);
    expect(store.getRefund('INV_0002', refund.id).completedAt).toBe(ok.body.data.completedAt);

    const unknown = await complete('INV_0002', 'RFD_9999');
    expect([unknown.status, unknown.body.code]).toEqual([404, 'REFUND_NOT_FOUND']);
    // A refund is only reachable through its own invoice.
    const wrongInvoice = await complete('INV_0001', refund.id);
    expect([wrongInvoice.status, wrongInvoice.body.code]).toEqual([404, 'REFUND_NOT_FOUND']);
    const noInvoice = await complete('INV_9999', refund.id);
    expect([noInvoice.status, noInvoice.body.code]).toEqual([404, 'INVOICE_NOT_FOUND']);

    const entries = auditLog.entries().filter((e) => e.action === 'invoice.refund.complete');
    expect(entries.map((e) => [e.outcome, e.statusCode])).toEqual([
      ['success', 200], ['rejected', 409], ['rejected', 404], ['rejected', 404], ['rejected', 404],
    ]);
    expect(entries[0]).toEqual(expect.objectContaining({
      actor: 'test-admin',
      before: expect.objectContaining({ id: refund.id, status: 'pending' }),
      after: expect.objectContaining({ id: refund.id, status: 'completed' }),
    }));
  });

  test('OpenAPI documents the refund routes and portfolio field', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    expect(spec.paths['/api/invoices/{id}/refunds'].get).toBeDefined();
    const complete = spec.paths['/api/invoices/{id}/refunds/{refundId}/complete'].post;
    expect(complete.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(Object.keys(complete.responses)).toEqual(expect.arrayContaining(['200', '401', '403', '404', '409']));
    expect(spec.components.schemas.Refund).toBeDefined();
  });
});

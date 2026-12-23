'use strict';

const request = require('supertest');
const app = require('../src/app');
const store = require('../src/data/store');
const { couponMinor, toMinor, fromMinor, annualisedBps, allocatePayouts, payoutTotals } = require('../src/domain/returns');

beforeEach(() => store.reset());

describe('investment return math', () => {
  test.each([
    ['one stroop principal rounds coupon down to zero', '0.0000001', 800, '0'],
    ['fractional stroop coupon is floored', '0.0000003', 5000, '0.0000001'],
    ['whole amount', '1000', 800, '80'],
  ])('%s', (_name, principal, yieldBps, expected) => {
    expect(fromMinor(couponMinor(toMinor(principal), yieldBps))).toBe(expected);
  });

  test.each([[30, 800, 9733, 15507], [90, 800, 3244, 3663], [365, 800, 800, 800], [1, 720, 262800, 1049776037499497]])(
    'annualises %i day tenor at %i bps', (days, yieldBps, simple, effective) => {
      expect(annualisedBps(yieldBps, days)).toEqual({ simpleAnnualisedBps: simple, effectiveAnnualisedBps: effective });
    },
  );

  test('coupon matches the Soroban funded_amount * yield_bps / 10000 integer formula', () => {
    let seed = 0x1556;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    for (let i = 0; i < 50; i += 1) {
      const principalMinor = BigInt(random()) * 10000000n + BigInt(random() % 10000000);
      const yieldBps = random() % 10001;
      expect(couponMinor(principalMinor, yieldBps)).toBe((principalMinor * BigInt(yieldBps)) / 10000n);
    }
  });

  test('parity test over at least 200 combinations asserting old formula equals delegated couponMinor', () => {
    const testPrincipals = [
      1n, 2n, 3n, 7n, 10n, 50n, 100n, 500n, 1000n, 9999n, 10000n, 50000n,
      10000000n, 50000000n, 100000000n, 7500000000n, 10000000000n, 1234567890123n,
    ];
    const testYields = [
      0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 650, 800, 1000, 1250, 2500, 5000, 7500, 9999, 10000,
    ];
    let combinations = 0;
    for (const p of testPrincipals) {
      for (const y of testYields) {
        const expected = (p * BigInt(y)) / 10000n;
        expect(couponMinor(p, y)).toBe(expected);
        combinations += 1;
      }
    }
    expect(combinations).toBeGreaterThanOrEqual(200);
  });
});

describe('payout allocations', () => {
  const sum = (rows, field) => rows.reduce((acc, row) => acc + row[field], 0n);

  test('allocations sum exactly to principal plus coupon minus fee', () => {
    let seed = 0x2a17;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    for (let i = 0; i < 200; i += 1) {
      const contributions = Array.from({ length: 1 + (random() % 12) }, (_, n) => ({
        investor: `G${n}`, amountMinor: BigInt(1 + (random() % 1000003)),
      }));
      const yieldBps = random() % 10001;
      const protocolFeeBps = random() % 10001;
      const rows = allocatePayouts({ contributions, yieldBps, protocolFeeBps });

      const principal = sum(contributions, 'amountMinor');
      const coupon = couponMinor(principal, yieldBps);
      const fee = ((principal + coupon) * BigInt(protocolFeeBps)) / 10000n;
      expect(sum(rows, 'principalMinor')).toBe(principal);
      expect(sum(rows, 'couponMinor')).toBe(coupon);
      expect(sum(rows, 'feeMinor')).toBe(fee);
      expect(sum(rows, 'payoutMinor')).toBe(principal + coupon - fee);
      for (const row of rows) {
        expect(row.payoutMinor).toBe(row.principalMinor + row.couponMinor - row.feeMinor);
        expect(row.payoutMinor >= 0n).toBe(true);
        // Dust never moves a row more than one minor unit from its floored coupon.
        const extra = row.couponMinor - couponMinor(row.principalMinor, yieldBps);
        expect(extra === 0n || extra === 1n).toBe(true);
      }
    }
  });

  test('dust goes to the largest remainder, then to the lowest address', () => {
    // 10% of 15 + 19 + 16 = 5, but the floors only give 1 + 1 + 1.
    const byRemainder = allocatePayouts({
      contributions: [
        { investor: 'GA', amountMinor: 15n }, { investor: 'GB', amountMinor: 19n }, { investor: 'GC', amountMinor: 16n },
      ],
      yieldBps: 1000,
    });
    expect(byRemainder.map((row) => row.couponMinor)).toEqual([1n, 2n, 2n]);

    // Equal remainders: floor(15 * 10%) = 1 leaves one unit, which goes to GA.
    const tied = allocatePayouts({
      contributions: ['GC', 'GA', 'GB'].map((investor) => ({ investor, amountMinor: 5n })),
      yieldBps: 1000,
    });
    expect(tied.map((row) => [row.investor, row.couponMinor])).toEqual([['GA', 1n], ['GB', 0n], ['GC', 0n]]);
  });

  test('is independent of contribution order and merges repeat investors into one row', () => {
    const contributions = [
      { investor: 'GB', amountMinor: 333n }, { investor: 'GA', amountMinor: 101n },
      { investor: 'GC', amountMinor: 77n }, { investor: 'GB', amountMinor: 5n },
    ];
    const rows = allocatePayouts({ contributions, yieldBps: 777, protocolFeeBps: 33 });
    expect(rows.map((row) => row.investor)).toEqual(['GA', 'GB', 'GC']);
    expect(rows[1].principalMinor).toBe(338n);
    expect(allocatePayouts({ contributions: [...contributions].reverse(), yieldBps: 777, protocolFeeBps: 33 })).toEqual(rows);
  });

  test('no contributions yields no rows and zero totals', () => {
    expect(allocatePayouts({ contributions: [], yieldBps: 800 })).toEqual([]);
    expect(payoutTotals([])).toEqual({ principal: '0', coupon: '0', fee: '0', payout: '0', investors: 0 });
  });
});

describe('GET /api/invoices/:id/quote', () => {
  test('returns fixed-date quote with decimal string amounts', async () => {
    const { status, body } = await request(app).get('/api/invoices/INV_0002/quote?amount=1000&asOf=2026-10-19');
    expect(status).toBe(200);
    expect(body).toEqual({
      invoiceId: 'INV_0002', currency: 'USDC', principal: '1000', yieldBps: 650, coupon: '65', payout: '1065',
      protocolFeeBps: 0, daysToMaturity: 72, simpleAnnualisedBps: 3295, effectiveAnnualisedBps: 3761,
      maturity: '2026-12-30', asOf: '2026-10-19',
    });
    for (const key of ['principal', 'coupon', 'payout']) {
      expect(typeof body[key]).toBe('string');
    }
  });

  test.each(['0', '-1', '1e3', '1.00000001', 'bad'])('rejects invalid amount %s', async (amount) => {
    const res = await request(app).get(`/api/invoices/INV_0002/quote?amount=${encodeURIComponent(amount)}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_AMOUNT');
  });

  test('rejects amount above remaining capacity', async () => {
    const res = await request(app).get('/api/invoices/INV_0002/quote?amount=7000.0000001&asOf=2026-10-19');
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('EXCEEDS_CAPACITY');
  });

  test('rejects non-open, matured, and unknown invoices', async () => {
    const closed = await request(app).get('/api/invoices/INV_0003/quote?amount=1&asOf=2026-10-19');
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('INVOICE_NOT_OPEN');
    const matured = await request(app).get('/api/invoices/INV_0002/quote?amount=1&asOf=2026-12-30');
    expect(matured.status).toBe(409);
    expect(matured.body.code).toBe('INVOICE_MATURED');
    const missing = await request(app).get('/api/invoices/missing/quote?amount=1&asOf=2026-10-19');
    expect(missing.status).toBe(404);
  });

  test('documents quote path, parameters, fields, and errors in OpenAPI', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    const operation = spec.paths['/api/invoices/{id}/quote'].get;
    expect(operation.parameters.map((p) => p.name)).toEqual(['id', 'amount', 'asOf']);
    const response = operation.responses[200].content['application/json'].schema;
    expect(response.required).toEqual(expect.arrayContaining(['principal', 'coupon', 'payout', 'simpleAnnualisedBps', 'effectiveAnnualisedBps']));
    expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(['400', '404', '409', '422']));
  });
});

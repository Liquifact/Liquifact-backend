'use strict';

/**
 * @fileoverview Integration tests for GET /api/escrow/events
 *
 * Uses the real defaultStore singleton and clears it before each test.
 */

const request = require('supertest');
const { xdr } = require('@stellar/stellar-sdk');
const { EVENT_TYPES } = require('../src/indexer/decode');

// Access the real defaultStore and defaultQuarantine directly — the route uses these singletons
const { createEventStore, defaultStore } = require('../src/indexer/EventStore');
const { defaultQuarantine } = require('../src/indexer/quarantine');

// Build app once
const { createApp } = require('../src/app');

function makeEvent(overrides = {}) {
  return {
    id: overrides.id ?? '100-1',
    type: overrides.type ?? 'funded',
    ledger: overrides.ledger ?? 100,
    ledgerClosedAt: '2024-01-01T00:00:00Z',
    txHash: 'abc',
    contractId: 'CDUMMY',
    invoiceId: overrides.invoiceId ?? 'INV-1',
    data: overrides.data ?? {},
    ...overrides,
  };
}

describe('GET /api/escrow/events', () => {
  let app;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    defaultStore.clear();
  });

  // ── Basic response shape ──────────────────────────────────────────────────

  test('returns 200 with data array and nextCursor when store is empty', async () => {
    const res = await request(app).get('/api/escrow/events');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toHaveLength(0);
    expect(res.body.nextCursor).toBeNull();
  });

  test('returns stored events', async () => {
    defaultStore.append([makeEvent({ id: '100-1', type: 'funded' })]);
    const res = await request(app).get('/api/escrow/events');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe('100-1');
    expect(res.body.data[0].type).toBe('funded');
  });

  // ── type filter ───────────────────────────────────────────────────────────

  test('filters by type', async () => {
    defaultStore.append([
      makeEvent({ id: '101-1', type: 'funded' }),
      makeEvent({ id: '102-1', type: 'settled' }),
      makeEvent({ id: '103-1', type: 'refunded' }),
    ]);
    const res = await request(app).get('/api/escrow/events?type=funded');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].type).toBe('funded');
  });

  test('returns 400 for an unknown type and lists allowed values', async () => {
    const res = await request(app).get('/api/escrow/events?type=fundng');
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain(EVENT_TYPES.join(', '));
  });

  test('returns empty array when type filter matches nothing', async () => {
    defaultStore.append([makeEvent({ id: '101-1', type: 'funded' })]);
    const res = await request(app).get('/api/escrow/events?type=settled');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  // ── investor filter ───────────────────────────────────────────────────────

  test('filters by investor address', async () => {
    const investorA = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
    const investorB = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
    defaultStore.append([
      makeEvent({ id: '200-1', type: 'funded', data: { investor: investorA } }),
      makeEvent({ id: '200-2', type: 'funded', data: { investor: investorB } }),
    ]);
    const res = await request(app).get(`/api/escrow/events?investor=${investorA}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].data.investor).toBe(investorA);
  });

  test('returns 400 for a malformed investor address', async () => {
    const res = await request(app).get('/api/escrow/events?investor=not-a-stellar-address');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_INVESTOR_ADDRESS');
  });

  // ── contractId filter ────────────────────────────────────────────────────

  test('filters by originating contractId', async () => {
    defaultStore.append([
      makeEvent({ id: '250-1', contractId: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526' }),
      makeEvent({ id: '250-2', contractId: 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ' }),
      makeEvent({ id: '250-3', contractId: 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ' }),
    ]);
    const res = await request(app).get('/api/escrow/events?contractId=CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((e) => e.contractId === 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ')).toBe(true);
  });

  test('returns empty array when contractId matches nothing', async () => {
    defaultStore.append([makeEvent({ id: '251-1', contractId: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526' })]);
    const res = await request(app).get('/api/escrow/events?contractId=CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  test('combines contractId + type filter', async () => {
    defaultStore.append([
      makeEvent({ id: '252-1', type: 'funded', contractId: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526' }),
      makeEvent({ id: '252-2', type: 'settled', contractId: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526' }),
      makeEvent({ id: '252-3', type: 'funded', contractId: 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ' }),
    ]);
    const res = await request(app).get('/api/escrow/events?contractId=CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526&type=funded');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe('252-1');
  });

  // ── fromLedger filter ─────────────────────────────────────────────────────

  test('filters by fromLedger', async () => {
    defaultStore.append([
      makeEvent({ id: '50-1', ledger: 50 }),
      makeEvent({ id: '100-2', ledger: 100 }),
      makeEvent({ id: '200-1', ledger: 200 }),
    ]);
    const res = await request(app).get('/api/escrow/events?fromLedger=100');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((e) => e.ledger >= 100)).toBe(true);
  });

  // ── limit ─────────────────────────────────────────────────────────────────

  test('respects limit parameter', async () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      makeEvent({ id: `${200 + i}-1`, ledger: 200 + i }),
    );
    defaultStore.append(events);
    const res = await request(app).get('/api/escrow/events?limit=3');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
  });

  test('returns 400 for limit=0', async () => {
    const res = await request(app).get('/api/escrow/events?limit=0');
    expect(res.status).toBe(400);
  });

  test('returns 400 for limit=201', async () => {
    const res = await request(app).get('/api/escrow/events?limit=201');
    expect(res.status).toBe(400);
  });

  test('returns 400 for non-integer limit', async () => {
    const res = await request(app).get('/api/escrow/events?limit=abc');
    expect(res.status).toBe(400);
  });

  test.each(['10abc', '1e2', '-1', '5.5', ''])(
    'returns 400 for malformed limit=%s',
    async (badLimit) => {
      const res = await request(app).get(`/api/escrow/events?limit=${encodeURIComponent(badLimit)}`);
      expect(res.status).toBe(400);
    },
  );

  test('returns 400 for repeated limit query param', async () => {
    const res = await request(app).get('/api/escrow/events?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  test('accepts limit=1', async () => {
    defaultStore.append([makeEvent({ id: '1-1' })]);
    const res = await request(app).get('/api/escrow/events?limit=1');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  test('accepts limit=200', async () => {
    const res = await request(app).get('/api/escrow/events?limit=200');
    expect(res.status).toBe(200);
  });

  // ── fromLedger validation ─────────────────────────────────────────────────

  test('returns 400 for negative fromLedger', async () => {
    const res = await request(app).get('/api/escrow/events?fromLedger=-1');
    expect(res.status).toBe(400);
  });

  test('returns 400 for non-integer fromLedger', async () => {
    const res = await request(app).get('/api/escrow/events?fromLedger=abc');
    expect(res.status).toBe(400);
  });

  test.each(['10abc', '1e2', '-1', '5.5', '5.9', ''])(
    'returns 400 for malformed fromLedger=%s',
    async (badLedger) => {
      const res = await request(app).get(`/api/escrow/events?fromLedger=${encodeURIComponent(badLedger)}`);
      expect(res.status).toBe(400);
    },
  );

  test('returns 400 for repeated fromLedger, contractId, or after query params', async () => {
    expect((await request(app).get('/api/escrow/events?fromLedger=1&fromLedger=2')).status).toBe(400);
    expect((await request(app).get('/api/escrow/events?contractId=CA&contractId=CB')).status).toBe(400);
    expect((await request(app).get('/api/escrow/events?after=1-1&after=2-1')).status).toBe(400);
  });

  test('accepts fromLedger=0', async () => {
    defaultStore.append([makeEvent({ id: '0-1', ledger: 0 })]);
    const res = await request(app).get('/api/escrow/events?fromLedger=0');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  // ── toLedger filter & validation ──────────────────────────────────────────

  test('filters by toLedger (inclusive upper bound)', async () => {
    defaultStore.append([
      makeEvent({ id: '50-1', ledger: 50 }),
      makeEvent({ id: '100-2', ledger: 100 }),
      makeEvent({ id: '200-1', ledger: 200 }),
    ]);
    const res = await request(app).get('/api/escrow/events?toLedger=100');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((e) => e.ledger <= 100)).toBe(true);
  });

  test('filters by combined fromLedger and toLedger range', async () => {
    defaultStore.append([
      makeEvent({ id: '50-1', ledger: 50 }),
      makeEvent({ id: '100-2', ledger: 100 }),
      makeEvent({ id: '150-1', ledger: 150 }),
      makeEvent({ id: '200-1', ledger: 200 }),
    ]);
    const res = await request(app).get('/api/escrow/events?fromLedger=100&toLedger=150');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map((e) => e.ledger)).toEqual([100, 150]);
  });

  test('returns 400 when toLedger is less than fromLedger', async () => {
    const res = await request(app).get('/api/escrow/events?fromLedger=200&toLedger=100');
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain('toLedger` must be greater than or equal to `fromLedger`');
  });

  test('accepts toLedger equal to fromLedger', async () => {
    defaultStore.append([
      makeEvent({ id: '50-1', ledger: 50 }),
      makeEvent({ id: '100-2', ledger: 100 }),
      makeEvent({ id: '200-1', ledger: 200 }),
    ]);
    const res = await request(app).get('/api/escrow/events?fromLedger=100&toLedger=100');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].ledger).toBe(100);
  });

  test.each(['10abc', '1e2', '-1', '5.5', '5.9', ''])(
    'returns 400 for malformed toLedger=%s',
    async (badLedger) => {
      const res = await request(app).get(`/api/escrow/events?toLedger=${encodeURIComponent(badLedger)}`);
      expect(res.status).toBe(400);
    },
  );

  test('returns 400 for repeated toLedger query param', async () => {
    const res = await request(app).get('/api/escrow/events?toLedger=1&toLedger=2');
    expect(res.status).toBe(400);
  });

  // ── cursor pagination ─────────────────────────────────────────────────────

  test('returns nextCursor when there are more results than limit', async () => {
    const events = Array.from({ length: 5 }, (_, i) =>
      makeEvent({ id: `${300 + i}-1`, ledger: 300 + i }),
    );
    defaultStore.append(events);
    const res = await request(app).get('/api/escrow/events?limit=3');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(res.body.nextCursor).not.toBeNull();
    expect(typeof res.body.nextCursor).toBe('string');
  });

  test('nextCursor is null when all results fit within the limit', async () => {
    defaultStore.append([makeEvent({ id: '400-1' }), makeEvent({ id: '400-2' })]);
    const res = await request(app).get('/api/escrow/events?limit=50');
    expect(res.status).toBe(200);
    expect(res.body.nextCursor).toBeNull();
  });

  test('paginates correctly using after parameter', async () => {
    const events = Array.from({ length: 6 }, (_, i) =>
      makeEvent({ id: `${500 + i}-1`, ledger: 500 + i }),
    );
    defaultStore.append(events);

    const page1 = await request(app).get('/api/escrow/events?limit=3');
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(3);
    const cursor = page1.body.nextCursor;
    expect(cursor).not.toBeNull();

    const page2 = await request(app).get(`/api/escrow/events?limit=3&after=${cursor}`);
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(3);

    const page1Ids = page1.body.data.map((e) => e.id);
    const page2Ids = page2.body.data.map((e) => e.id);
    expect(page1Ids.some((id) => page2Ids.includes(id))).toBe(false);
  });

  // ── combined filters ───────────────────────────────────────────────────────

  test('combines type + fromLedger filter', async () => {
    defaultStore.append([
      makeEvent({ id: '600-1', type: 'funded', ledger: 600 }),
      makeEvent({ id: '601-1', type: 'settled', ledger: 601 }),
      makeEvent({ id: '602-1', type: 'funded', ledger: 602 }),
      makeEvent({ id: '500-1', type: 'funded', ledger: 500 }),
    ]);
    const res = await request(app).get('/api/escrow/events?type=funded&fromLedger=600');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((e) => e.type === 'funded' && e.ledger >= 600)).toBe(true);
  });

  test('combines valid type + investor filters', async () => {
    const investor = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
    defaultStore.append([
      makeEvent({ id: '700-1', type: 'funded', data: { investor } }),
      makeEvent({ id: '701-1', type: 'settled', data: { investor } }),
      makeEvent({ id: '702-1', type: 'funded', data: { investor: 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC' } }),
    ]);

    const res = await request(app).get(`/api/escrow/events?type=funded&investor=${investor}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe('700-1');
  });

  // ── invoiceId filter ──────────────────────────────────────────────────────

  test('filters by invoiceId', async () => {
    defaultStore.append([
      makeEvent({ id: '800-1', invoiceId: 'INV_0001' }),
      makeEvent({ id: '800-2', invoiceId: 'INV_0002' }),
      makeEvent({ id: '800-3', invoiceId: 'INV_0001' }),
    ]);
    const res = await request(app).get('/api/escrow/events?invoiceId=INV_0001');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((e) => e.invoiceId === 'INV_0001')).toBe(true);
  });

  test('returns empty array when invoiceId matches nothing', async () => {
    defaultStore.append([makeEvent({ id: '801-1', invoiceId: 'INV_0001' })]);
    const res = await request(app).get('/api/escrow/events?invoiceId=INV_9999');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  test('returns 400 for invoiceId that fails pattern validation', async () => {
    const res = await request(app).get('/api/escrow/events?invoiceId=INV%20INVALID!');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  test('returns 400 for invoiceId longer than 32 characters', async () => {
    const longId = 'A'.repeat(33);
    const res = await request(app).get(`/api/escrow/events?invoiceId=${longId}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  test('returns 400 for repeated invoiceId query param', async () => {
    const res = await request(app).get('/api/escrow/events?invoiceId=INV_0001&invoiceId=INV_0002');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  test('combines invoiceId + type filter', async () => {
    defaultStore.append([
      makeEvent({ id: '802-1', type: 'funded', invoiceId: 'INV_0001' }),
      makeEvent({ id: '802-2', type: 'settled', invoiceId: 'INV_0001' }),
      makeEvent({ id: '802-3', type: 'funded', invoiceId: 'INV_0002' }),
    ]);
    const res = await request(app).get('/api/escrow/events?invoiceId=INV_0001&type=funded');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe('802-1');
  });

  test('invoiceId filter is documented in OpenAPI spec', async () => {
    const res = await request(app).get('/openapi.json');
    const params = res.body.paths['/api/escrow/events'].get.parameters;
    const invoiceIdParam = params.find((p) => p.name === 'invoiceId');
    expect(invoiceIdParam).toBeDefined();
    expect(invoiceIdParam.schema.pattern).toBe('^[A-Za-z0-9_]{1,32}$');
  });

  // ── contractId validation (StrKey) ────────────────────────────────────────

  test('returns 400 VALIDATION_FAILED for contractId that is not a valid Stellar C-address', async () => {
    const res = await request(app).get('/api/escrow/events?contractId=NOTACONTRACT');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  // ── catalog error codes ───────────────────────────────────────────────────

  test('400 responses use ERROR_BASE_URI type URIs (not hand-written problem URIs)', async () => {
    // limit error uses INVALID_LIMIT
    const limitRes = await request(app).get('/api/escrow/events?limit=0');
    expect(limitRes.status).toBe(400);
    expect(limitRes.body.code).toBe('INVALID_LIMIT');
    expect(limitRes.body.type).toMatch(/^https:\/\/liquifact-backend\.vercel\.app\/errors\//);

    // fromLedger error uses VALIDATION_FAILED
    const fromLedgerRes = await request(app).get('/api/escrow/events?fromLedger=abc');
    expect(fromLedgerRes.status).toBe(400);
    expect(fromLedgerRes.body.code).toBe('VALIDATION_FAILED');
    expect(fromLedgerRes.body.type).toMatch(/^https:\/\/liquifact-backend\.vercel\.app\/errors\//);

    // toLedger error uses VALIDATION_FAILED
    const toLedgerRes = await request(app).get('/api/escrow/events?toLedger=abc');
    expect(toLedgerRes.status).toBe(400);
    expect(toLedgerRes.body.code).toBe('VALIDATION_FAILED');
    expect(toLedgerRes.body.type).toMatch(/^https:\/\/liquifact-backend\.vercel\.app\/errors\//);

    // inverted range uses VALIDATION_FAILED
    const rangeRes = await request(app).get('/api/escrow/events?fromLedger=200&toLedger=100');
    expect(rangeRes.status).toBe(400);
    expect(rangeRes.body.code).toBe('VALIDATION_FAILED');
    expect(rangeRes.body.type).toMatch(/^https:\/\/liquifact-backend\.vercel\.app\/errors\//);
  });

  test('invalid cursor uses INVALID_CURSOR catalog code', async () => {
    defaultStore.append([makeEvent({ id: '900-1' })]);
    const res = await request(app).get('/api/escrow/events?after=nonexistent-cursor-id');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CURSOR');
    expect(res.body.type).toMatch(/^https:\/\/liquifact-backend\.vercel\.app\/errors\//);
  });

  // ── EventStore exports ────────────────────────────────────────────────────

  test('EventStore exports DEFAULT_MAX_EVENTS and DEFAULT_CURSOR_KEY', () => {
    const { DEFAULT_MAX_EVENTS, DEFAULT_CURSOR_KEY } = require('../src/indexer/EventStore');
    expect(typeof DEFAULT_MAX_EVENTS).toBe('number');
    expect(DEFAULT_MAX_EVENTS).toBe(10_000);
    expect(typeof DEFAULT_CURSOR_KEY).toBe('string');
    expect(DEFAULT_CURSOR_KEY).toBe('__default__');
  });

  test('documents the canonical event type list in OpenAPI', async () => {
    const res = await request(app).get('/openapi.json');
    const typeParameter = res.body.paths['/api/escrow/events'].get.parameters
      .find((parameter) => parameter.name === 'type');
    expect(typeParameter.schema.enum).toEqual(EVENT_TYPES);
  });

  test('uses the sequence cursor index and stops after limit plus one matching event', () => {
    const store = createEventStore({ maxEvents: 10_000 });
    let filterIterations = 0;
    let cursorIdReads = 0;
    const events = Array.from({ length: 10_000 }, (_, i) => {
      const id = `event-${i}`;
      return {
        get id() {
          cursorIdReads++;
          return id;
        },
        get type() {
          filterIterations++;
          return 'funded';
        },
        ledger: i,
        contractId: 'CDUMMY',
        data: {},
      };
    });
    store.append(events);

    filterIterations = 0;
    cursorIdReads = 0;
    const result = store.query({ type: 'funded', limit: 2, after: 'event-9990' });

    expect(filterIterations).toBe(3);
    expect(cursorIdReads).toBe(1);
    expect(result.data.map((event) => event.id)).toEqual(['event-9991', 'event-9992']);
    expect(result.nextCursor).toBe('event-9992');
  });

  test('eviction removes cursor indexes while duplicate appends remain idempotent', () => {
    const store = createEventStore({ maxEvents: 2 });
    const first = makeEvent({ id: 'first' });
    const second = makeEvent({ id: 'second' });
    const third = makeEvent({ id: 'third' });

    expect(store.append([first, second])).toBe(2);
    expect(store.append([first])).toBe(0);
    expect(store.append([third])).toBe(1);
    expect(store.query({ after: 'first' })).toEqual({ error: 'INVALID_CURSOR' });
    expect(store.query({ limit: 2 }).data.map((event) => event.id)).toEqual(['second', 'third']);
  });
});

describe('Admin quarantine endpoints (/api/escrow/events/quarantine)', () => {
  const ADMIN_TOKEN = 'test-admin-quarantine-token';
  let app;
  let originalAdminToken;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    originalAdminToken = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    defaultStore.clear();
    defaultQuarantine.clear();
  });

  afterEach(() => {
    if (originalAdminToken === undefined) {
      delete process.env.ADMIN_API_TOKEN;
    } else {
      process.env.ADMIN_API_TOKEN = originalAdminToken;
    }
    jest.restoreAllMocks();
  });

  test('GET /api/escrow/events/quarantine requires admin token', async () => {
    const res = await request(app).get('/api/escrow/events/quarantine');
    expect(res.status).toBe(401);
  });

  test('POST /api/escrow/events/quarantine/:id/retry requires admin token', async () => {
    const res = await request(app).post('/api/escrow/events/quarantine/evt-1/retry');
    expect(res.status).toBe(401);
  });

  test('GET /api/escrow/events/quarantine paginates quarantined entries', async () => {
    defaultQuarantine.record({ id: 'q-1', ledger: 10, txHash: 'h1', contractId: 'CDUMMY' }, new Error('bad 1'));
    defaultQuarantine.record({ id: 'q-2', ledger: 11, txHash: 'h2', contractId: 'CDUMMY' }, new Error('bad 2'));
    defaultQuarantine.record({ id: 'q-3', ledger: 12, txHash: 'h3', contractId: 'CDUMMY' }, new Error('bad 3'));

    const page1 = await request(app)
      .get('/api/escrow/events/quarantine?limit=2')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(page1.status).toBe(200);
    expect(page1.body.data.map((e) => e.id)).toEqual(['q-1', 'q-2']);
    expect(page1.body.nextCursor).toBe('q-2');
    expect(page1.body.total).toBe(3);

    const page2 = await request(app)
      .get('/api/escrow/events/quarantine?limit=2&after=q-2')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(page2.status).toBe(200);
    expect(page2.body.data.map((e) => e.id)).toEqual(['q-3']);
    expect(page2.body.nextCursor).toBeNull();
  });

  test('POST /api/escrow/events/quarantine/:id/retry returns 404 for unknown id', async () => {
    const res = await request(app)
      .post('/api/escrow/events/quarantine/missing-id/retry')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(404);
  });

  test('POST /api/escrow/events/quarantine/:id/retry re-decodes XDR, appends to store, and removes from quarantine', async () => {
    const topic = [
      xdr.ScVal.scvSymbol('EscrowEvent'),
      xdr.ScVal.scvSymbol('funded'),
      xdr.ScVal.scvSymbol('v1'),
    ];
    const value = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('invoice_id'),
        val: xdr.ScVal.scvString('INV-RETRY-1'),
      }),
    ]);

    defaultQuarantine.record(
      {
        id: 'retry-evt-1',
        ledger: 555,
        ledgerClosedAt: '2025-02-01T00:00:00Z',
        txHash: 'tx-retry-1',
        contractId: 'CDUMMY',
        topic,
        value,
      },
      new Error('transient schema error'),
    );

    const res = await request(app)
      .post('/api/escrow/events/quarantine/retry-evt-1/retry')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.retried).toBe(true);
    expect(res.body.appended).toBe(true);
    expect(res.body.event).toMatchObject({
      id: 'retry-evt-1',
      type: 'funded',
      ledger: 555,
      contractId: 'CDUMMY',
      invoiceId: 'INV-RETRY-1',
    });

    // Appended to EventStore and removed from quarantine
    expect(defaultStore.query({ type: 'funded' }).data.map((e) => e.id)).toContain('retry-evt-1');
    expect(defaultQuarantine.get('retry-evt-1')).toBeNull();
  });
});

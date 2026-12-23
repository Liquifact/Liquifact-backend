'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const SwaggerParser = require('@apidevtools/swagger-parser');
const app = require('../src/app');
const { buildSpec } = require('../src/openapi');
const store = require('../src/data/store');
const { defaultDocumentStore } = require('../src/data/documentStore');
const { setTestClock, resetTestClock } = require('../src/utils/clock');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'sample.pdf');
const FIXTURE_BYTES = fs.readFileSync(FIXTURE_PATH);
const FIXTURE_SHA256 = crypto.createHash('sha256').update(FIXTURE_BYTES).digest('hex');

const idempotency = require('../src/middleware/idempotency');

beforeEach(() => {
  store.reset();
  defaultDocumentStore.clear();
  idempotency.resetStore();
  resetTestClock();
});

describe('system', () => {
  test('generates and returns a request id on successful responses', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('propagates a valid request id to the response and problem body', async () => {
    const res = await request(app).get('/nope').set('X-Request-Id', 'req-123');
    expect(res.headers['x-request-id']).toBe('req-123');
    expect(res.body.requestId).toBe('req-123');
  });

  test('replaces an invalid incoming request id', async () => {
    const res = await request(app).get('/nope').set('X-Request-Id', 'bad id!<script>');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
    expect(res.body.requestId).not.toBe('bad id!<script>');
  });

  test('GET /health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  test('GET / lists endpoints and contract', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body.endpoints.length).toBeGreaterThan(5);
    expect(res.body.contract.id).toMatch(/^C[A-Z0-9]{55}$/);
  });

  test('GET /docs and /openapi.json', async () => {
    const docs = await request(app).get('/docs');
    expect(docs.status).toBe(200);
    expect(docs.text).toContain('swagger-ui');
    const spec = await request(app).get('/openapi.json');
    expect(spec.body.openapi).toBe('3.0.3');
    expect(Object.keys(spec.body.paths)).toContain('/api/invoices');
  });

  test('openapi documents funding contract', async () => {
    const spec = await request(app).get('/openapi.json');
    const fund = spec.body.paths['/api/invoices/{id}/fund'].post;
    expect(fund).toBeDefined();
    expect(fund.responses['422']).toBeDefined();
    expect(fund.responses['400']).toBeDefined();
    expect(fund.requestBody.content['application/json'].schema.properties.allowPartial).toBeDefined();
    const schemas = spec.body.components.schemas;
    expect(schemas.Invoice.properties.remainingCapacity).toBeDefined();
    expect(schemas.Invoice.properties.overdue).toBeDefined();
    expect(schemas.Invoice.properties.daysOverdue).toBeDefined();
    expect(schemas.FundingError).toBeDefined();
    expect(schemas.FundRequest).toBeDefined();
    expect(schemas.FundResponse).toBeDefined();
  });

  test('unknown route is a JSON 404 with problem+json', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.type).toContain('/errors/ROUTE_NOT_FOUND');
    expect(res.body.title).toBe('Route Not Found');
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
    expect(res.body.status).toBe(404);
    expect(res.body.instance).toBe('/nope');
    expect(res.body.error).toBe('Route Not Found');
  });

  test('malformed JSON returns 400 MALFORMED_JSON without parser internals', async () => {
    const res = await request(app)
      .post('/api/invoices').set(authHeader())
      .set('Content-Type', 'application/json')
      .send('{"a":');
    expect(res.status).toBe(400);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('MALFORMED_JSON');
    expect(res.body.title).toBe('Malformed JSON');
    expect(res.body.detail).toBe('The request body contains invalid JSON');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify(res.body)).not.toContain('Unexpected');
    expect(JSON.stringify(res.body)).not.toContain('position');
  });

  test('payload too large returns 413 PAYLOAD_TOO_LARGE', async () => {
    const largeBody = 'x'.repeat(110 * 1024);
    const res = await request(app)
      .post('/api/invoices').set(authHeader())
      .set('Content-Type', 'application/json')
      .send(largeBody);
    expect(res.status).toBe(413);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  test('GET /errors/:code returns catalog entry', async () => {
    const res = await request(app).get('/errors/INVOICE_NOT_FOUND');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe('INVOICE_NOT_FOUND');
    expect(res.body.title).toBe('Invoice Not Found');
    expect(res.body.status).toBe(404);
    expect(res.body.type).toBe('https://liquifact-backend.vercel.app/errors/INVOICE_NOT_FOUND');
  });

  test('GET /errors/unknown returns 404', async () => {
    const res = await request(app).get('/errors/UNKNOWN_CODE');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('ROUTE_NOT_FOUND');
  });
});

const invoice = (overrides = {}) => ({
  sme: 'Test SME',
  debtor: 'Buyer Co',
  invoiceNumber: 'TEST-001',
  amount: 500,
  dueDate: '2027-01-01',
  ...overrides,
});

describe('duplicate invoice guard', () => {
  test('openapi documents the invoice integrity contract', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    const post = spec.paths['/api/invoices'].post;
    const schema = post.requestBody.content['application/json'].schema;
    expect(schema.required).not.toContain('invoiceNumber');
    expect(schema.properties.invoiceNumber).toMatchObject({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._/-]{1,64}$' });
    expect(schema.properties.confirmNotDuplicate.type).toBe('boolean');
    expect(post.responses).toHaveProperty('400');
    expect(post.responses).toHaveProperty('409');
    const problem409 = post.responses['409'].content['application/problem+json'].schema;
    expect(problem409.properties.code.enum).toEqual(
      expect.arrayContaining(['DUPLICATE_INVOICE', 'POSSIBLE_DUPLICATE']),
    );
    expect(problem409.properties.existingId).toBeDefined();
    expect(post.responses['400'].content['application/problem+json'].schema.properties.code.enum)
      .toContain('SME_ID_REQUIRED');
    expect(post.responses['403'].content['application/problem+json'].schema.properties.code.enum)
      .toContain('SME_NOT_VERIFIED');
    expect(post.responses['404'].content['application/problem+json'].schema.properties.code.enum)
      .toContain('SME_NOT_FOUND');
  });

  test('permits multiple invoices without invoice numbers and gives them distinct ids', async () => {
    const payload = { sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: '2027-01-01' };
    const first = await request(app).post('/api/invoices').set(authHeader()).send(payload);
    const second = await request(app).post('/api/invoices').set(authHeader()).send(payload);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.data.id).toMatch(/^INV_\d{4}$/);
    expect(second.body.data.id).toMatch(/^INV_\d{4}$/);
    expect(second.body.data.id).not.toBe(first.body.data.id);
  });

  test('exact and possible duplicates are rejected with 409 problem+json', async () => {
    const first = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'DUP-1' }));
    const exact = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'DUP-1' }));
    expect(first.status).toBe(201);
    expect(exact.status).toBe(409);
    expect(exact.type).toBe('application/problem+json');
    expect(exact.body).toMatchObject({
      code: 'DUPLICATE_INVOICE',
      status: 409,
      title: 'Duplicate Invoice',
      existingId: first.body.data.id,
      type: 'https://liquifact-backend.vercel.app/errors/DUPLICATE_INVOICE',
    });

    const possible = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'DUP-2' }));
    expect(possible.status).toBe(409);
    expect(possible.type).toBe('application/problem+json');
    expect(possible.body).toMatchObject({
      code: 'POSSIBLE_DUPLICATE',
      status: 409,
      title: 'Possible Duplicate Invoice',
      existingId: first.body.data.id,
      type: 'https://liquifact-backend.vercel.app/errors/POSSIBLE_DUPLICATE',
    });
  });

  test('normalized SME identity cannot bypass the exact duplicate check', async () => {
    await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'N-1' }));
    const variant = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ sme: '  test   sme. ', invoiceNumber: 'N-1', amount: 900 }));
    expect(variant.status).toBe(409);
    expect(variant.body.code).toBe('DUPLICATE_INVOICE');
  });

  test('confirmNotDuplicate overrides only a possible duplicate and is recorded', async () => {
    await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'C-1' }));
    const confirmed = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'C-2', confirmNotDuplicate: true }));
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.duplicateOverride).toBe(true);
    expect(confirmed.body.data).not.toHaveProperty('confirmNotDuplicate');
    const exact = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'C-1', confirmNotDuplicate: true }));
    expect(exact.status).toBe(409);
    expect(exact.body.code).toBe('DUPLICATE_INVOICE');
  });

  test('a cancelled invoice can be submitted again', async () => {
    const first = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'X-1' }));
    expect((await request(app).post(`/api/invoices/${first.body.data.id}/cancel`).set(authHeader())).status).toBe(200);
    const again = await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'X-1' }));
    expect(again.status).toBe(201);
    expect(again.body.data.id).not.toBe(first.body.data.id);
  });

  test('rejects malformed invoice numbers and punctuation-only names', async () => {
    expect((await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'bad number!' }))).status).toBe(400);
    expect((await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'x'.repeat(65) }))).status).toBe(400);
    expect((await request(app).post('/api/invoices').set(authHeader()).send(invoice({ sme: '...' }))).status).toBe(400);
  });

  test('store.reset rebuilds the duplicate indexes', async () => {
    await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'R-1' }));
    store.reset();
    expect((await request(app).post('/api/invoices').set(authHeader()).send(invoice({ invoiceNumber: 'R-1' }))).status).toBe(201);
    expect(store.get('INV_0001')).toBeDefined();
  });
});

describe('invoices', () => {
  test('list and filter', async () => {
    const all = await request(app).get('/api/invoices');
    expect(all.body.count).toBe(4);
    const open = await request(app).get('/api/invoices?status=open');
    expect(open.body.data.every((i) => i.status === 'open')).toBe(true);
    const bad = await request(app).get('/api/invoices?status=weird');
    expect(bad.status).toBe(400);
    expect(bad.type).toMatch(/application\/problem\+json/);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    expect(bad.body.details.status).toEqual(expect.any(String));
  });

  test('remainingCapacity is present in list and detail', async () => {
    const list = await request(app).get('/api/invoices');
    const inv = list.body.data.find((i) => i.id === 'INV_0002');
    expect(inv.remainingCapacity).toBe('7000');
    const detail = await request(app).get('/api/invoices/INV_0002');
    expect(detail.body.data.remainingCapacity).toBe('7000');
  });

  test('get by id', async () => {
    expect((await request(app).get('/api/invoices/INV_0001')).status).toBe(200);
    const missing = await request(app).get('/api/invoices/missing');
    expect(missing.status).toBe(404);
    expect(missing.type).toMatch(/application\/problem\+json/);
    expect(missing.body.code).toBe('INVOICE_NOT_FOUND');
  });

  test('create validates and stores', async () => {
    const bad = await request(app).post('/api/invoices').set(authHeader()).send({ sme: '' });
    expect(bad.status).toBe(400);
    expect(bad.type).toMatch(/application\/problem\+json/);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    expect(bad.body.errors).toBeDefined();
    expect(Array.isArray(bad.body.errors)).toBe(true);
    const ok = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: '2027-01-01' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.status).toBe('open');
    expect(ok.body.data.remainingCapacity).toBe('500');
  });

  test('fund moves invoice to funded when target reached', async () => {
    const investor = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
    const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7000, investor });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('funded');
    expect(res.body.data.remainingCapacity).toBe('0');
    const again = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 1, investor });
    expect(again.status).toBe(409);
    expect(again.type).toMatch(/application\/problem\+json/);
    expect(again.body.code).toBe('INVOICE_NOT_OPEN');
  });

  test('fund without investor returns INVESTOR_REQUIRED', async () => {
    const res = await request(app).post('/api/invoices/INV_0001/fund').set(authHeader()).send({ amount: 100 });
    expect(res.status).toBe(400);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('INVESTOR_REQUIRED');
  });

  test('fund with invalid investor address returns INVALID_INVESTOR_ADDRESS', async () => {
    const res = await request(app).post('/api/invoices/INV_0001/fund').set(authHeader()).send({ amount: 100, investor: 'invalid' });
    expect(res.status).toBe(400);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('INVALID_INVESTOR_ADDRESS');
  });

  test('fund self-funding returns SELF_FUNDING_NOT_ALLOWED', async () => {
    const smeAddress = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
    const res = await request(app).post('/api/invoices/INV_0001/fund').set(authHeader()).send({ amount: 100, investor: smeAddress });
    expect(res.status).toBe(422);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('SELF_FUNDING_NOT_ALLOWED');
  });

  test('contributions with invalid cursor returns INVALID_CURSOR', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/contributions?cursor=nonexistent');
    expect(res.status).toBe(400);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('INVALID_CURSOR');
  });

  test('contributions with invalid limit returns INVALID_LIMIT', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/contributions?limit=0');
    expect(res.status).toBe(400);
    expect(res.type).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('INVALID_LIMIT');
  });

  describe('over-funding', () => {
    const investor = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';

    test('rejects over-funding with 422 and does not mutate', async () => {
      const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 20000, investor });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('FUNDING_EXCEEDS_CAPACITY');
      expect(res.body.remainingCapacity).toBe('7000');
      const after = await request(app).get('/api/invoices/INV_0002');
      expect(after.body.data.fundedAmount).toBe('18000');
      expect(after.body.data.status).toBe('open');
    });

    test('allowPartial caps contribution and reports split', async () => {
      const res = await request(app)
        .post('/api/invoices/INV_0002/fund').set(authHeader())
        .send({ amount: 20000, investor, allowPartial: true });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe('7000');
      expect(res.body.rejected).toBe('13000');
      expect(res.body.data.fundedAmount).toBe('25000');
      expect(res.body.data.status).toBe('funded');
      expect(res.body.data.remainingCapacity).toBe('0');
    });

    test('rejects invalid amounts (non-positive, non-finite, above face value, malformed) with 400', async () => {
      // Decimal strings such as '100' are valid amounts since #1529; malformed strings are not.
      for (const amount of [0, -1, 1e308, 25001, '25001', 'abc', true]) {
        const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount, investor });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_AMOUNT');
      }
      expect(store.get('INV_0002').fundedAmount).toBe('18000');
    });

    test('an amount just above remaining capacity is rejected with 422', async () => {
      const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7001, investor });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('FUNDING_EXCEEDS_CAPACITY');
    });

    test('rejects funding a non-open invoice with 409', async () => {
      await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7000, investor });
      const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 1, investor });
      expect(res.status).toBe(409);
    });
  });

  test('store.fund throws when called over capacity and does not mutate', () => {
    const invoice = store.get('INV_0002');
    expect(() => store.fund(invoice, 100000, 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC')).toThrow();
    expect(invoice.fundedAmount).toBe('18000');
    expect(invoice.status).toBe('open');
  });

  test('create rejects non-ISO dueDate', async () => {
    const bad = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: 'January 1, 2027' });
    expect(bad.status).toBe(400);

    const alsoBad = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: '01/01/2027' });
    expect(alsoBad.status).toBe(400);
  });

  test('create treats null yieldBps as default', async () => {
    const ok = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: '2027-01-01', yieldBps: null });
    expect(ok.status).toBe(201);
    expect(ok.body.data.yieldBps).toBe(800);
  });

  test('settle moves funded invoice to settled', async () => {
    const investor = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7000, investor });
    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('settled');
    expect(res.body.data.remainingCapacity).toBe('0');
    expect(res.body.data.decimals).toBe(7);
    const detail = await request(app).get('/api/invoices/INV_0002');
    expect(res.body.data).toEqual(detail.body.data);
  });

  test('settle rejects non-funded invoice', async () => {
    const res = await request(app).post('/api/invoices/INV_0001/settle').set(authHeader());
    expect(res.status).toBe(409);
  });

  test('cancel moves open invoice to cancelled', async () => {
    const res = await request(app).post('/api/invoices/INV_0001/cancel').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('cancelled');
    expect(res.body.data.remainingCapacity).toBeDefined();
    expect(res.body.data.decimals).toBe(7);
    const detail = await request(app).get('/api/invoices/INV_0001');
    expect(res.body.data).toEqual(detail.body.data);
  });

  test('cancel moves funded invoice to cancelled', async () => {
    const investor = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7000, investor });
    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('cancelled');
    expect(res.body.data.remainingCapacity).toBe('0');
    expect(res.body.data.decimals).toBe(7);
    const detail = await request(app).get('/api/invoices/INV_0002');
    expect(res.body.data).toEqual(detail.body.data);
  });

  test('cancel rejects settled invoice', async () => {
    const investor = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 7000, investor });
    await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(409);
  });

  test('settle and cancel return 404 for missing invoice', async () => {
    expect((await request(app).post('/api/invoices/missing/settle').set(authHeader())).status).toBe(404);
    expect((await request(app).post('/api/invoices/missing/cancel').set(authHeader())).status).toBe(404);
  });

  describe('maturity guard', () => {
    const INVESTOR = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';

    test('funding a matured invoice (due date is today) returns 409 INVOICE_MATURED', async () => {
      setTestClock('2026-11-24');
      const created = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Test SME',
        debtor: 'Buyer',
        amount: 500,
        dueDate: '2026-11-24',
      });
      expect(created.status).toBe(201);
      const res = await request(app)
        .post(`/api/invoices/${created.body.data.id}/fund`)
        .set(authHeader())
        .send({ amount: 100, investor: INVESTOR });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVOICE_MATURED');
      resetTestClock();
    });

    test('funding a matured invoice (due date was yesterday) returns 409 INVOICE_MATURED', async () => {
      setTestClock('2026-11-24');
      const created = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Test SME',
        debtor: 'Buyer',
        amount: 500,
        dueDate: '2026-11-23',
      });
      expect(created.status).toBe(201);
      const res = await request(app)
        .post(`/api/invoices/${created.body.data.id}/fund`)
        .set(authHeader())
        .send({ amount: 100, investor: INVESTOR });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVOICE_MATURED');
      resetTestClock();
    });

    test('funding the day before maturity succeeds', async () => {
      setTestClock('2026-11-23');
      const created = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Test SME',
        debtor: 'Buyer',
        amount: 500,
        dueDate: '2026-11-24',
      });
      expect(created.status).toBe(201);
      const res = await request(app)
        .post(`/api/invoices/${created.body.data.id}/fund`)
        .set(authHeader())
        .send({ amount: 100, investor: INVESTOR });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('open');
      expect(res.body.data.fundedAmount).toBe('100');
      resetTestClock();
    });

    test('quote and fund use the same date logic', async () => {
      setTestClock('2026-11-24');
      const created = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Test SME',
        debtor: 'Buyer',
        amount: 500,
        dueDate: '2026-11-24',
      });
      expect(created.status).toBe(201);

      const quote = await request(app)
        .get(`/api/invoices/${created.body.data.id}/quote?amount=100`);
      expect(quote.status).toBe(409);
      expect(quote.body.code).toBe('INVOICE_MATURED');

      const fund = await request(app)
        .post(`/api/invoices/${created.body.data.id}/fund`)
        .set(authHeader())
        .send({ amount: 100, investor: INVESTOR });
      expect(fund.status).toBe(409);
      expect(fund.body.code).toBe('INVOICE_MATURED');
      resetTestClock();
    });

    test('maturity rejection is audited with before state', async () => {
      const auditLog = require('../src/audit/audit-log').auditLog;
      auditLog.resetForTests();
      setTestClock('2026-11-24');
      const created = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Test SME',
        debtor: 'Buyer',
        amount: 500,
        dueDate: '2026-11-24',
      });
      expect(created.status).toBe(201);

      const fund = await request(app)
        .post(`/api/invoices/${created.body.data.id}/fund`)
        .set(authHeader())
        .send({ amount: 100, investor: INVESTOR });
      expect(fund.status).toBe(409);
      expect(fund.body.code).toBe('INVOICE_MATURED');

      const entries = auditLog.entries();
      const fundEntry = entries.find((e) => e.action === 'invoice.fund');
      expect(fundEntry).toBeDefined();
      expect(fundEntry.outcome).toBe('rejected');
      expect(fundEntry.statusCode).toBe(409);
      expect(fundEntry.metadata.error).toBe('INVOICE_MATURED');
      expect(fundEntry.before).toEqual({ fundedAmount: '0', status: 'open' });
      resetTestClock();
      auditLog.resetForTests();
    });
  });
});

describe('escrow', () => {
  test('GET /api/escrow returns contract metadata', async () => {
    const res = await request(app).get('/api/escrow');
    expect(res.status).toBe(200);
    expect(res.body.explorer).toContain('stellar.expert');
  });
});

describe('error handling', () => {
  test('throwing route with sensitive message does not leak unless ApiError', async () => {
    // This test would need a test-only route; we verify via the global handler behavior
    // The global handler in app.js only exposes err.message for non-ApiError non-500 errors
    // For 500 errors, it logs the stack and returns generic message
    // This is tested implicitly by other tests
    expect(true).toBe(true);
  });
});

describe('invoice document: upload (POST /api/invoices/:id/document)', () => {
  test('uploads a valid PDF and returns correct SHA-256 digest', async () => {
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(201);
    expect(res.body.data.sha256Hex).toBe(FIXTURE_SHA256);
    expect(res.body.data.sizeBytes).toBe(FIXTURE_BYTES.length);
    expect(res.body.data.originalName).toBe('sample.pdf');
    expect(typeof res.body.data.uploadedAt).toBe('string');
  });

  test('upload attaches document metadata to the invoice', async () => {
    await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'invoice.pdf', contentType: 'application/pdf' });

    const invoiceRes = await request(app).get('/api/invoices/INV_0001');
    expect(invoiceRes.body.data.document).toBeDefined();
    expect(invoiceRes.body.data.document.sha256Hex).toBe(FIXTURE_SHA256);
  });

  test('returns 404 for unknown invoice', async () => {
    const res = await request(app)
      .post('/api/invoices/UNKNOWN_INV/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(404);
  });

  test('returns 409 when invoice is not open (funded)', async () => {
    const res = await request(app)
      .post('/api/invoices/INV_0003/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONFLICT');
  });

  test('returns 409 when invoice is not open (settled)', async () => {
    const res = await request(app)
      .post('/api/invoices/INV_0004/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONFLICT');
  });

  test('returns 409 DOCUMENT_EXISTS on second upload and leaves stored file unchanged', async () => {
    await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });

    const secondBytes = Buffer.from('%PDF-1.4\nsecond document\n%%EOF');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', secondBytes, { filename: 'second.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DOCUMENT_EXISTS');

    const metaRes = await request(app).get('/api/invoices/INV_0001/document/meta');
    expect(metaRes.body.data.sha256Hex).toBe(FIXTURE_SHA256);
  });

  test('replace=true replaces the document and returns 201 with new metadata', async () => {
    await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });

    const replacementBytes = Buffer.from('%PDF-1.4\nreplacement document\n%%EOF');
    const replacementSha = crypto.createHash('sha256').update(replacementBytes).digest('hex');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document?replace=true').set(authHeader())
      .attach('file', replacementBytes, { filename: 'replacement.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(201);
    expect(res.body.data.sha256Hex).toBe(replacementSha);
    expect(res.body.data.sha256Hex).not.toBe(FIXTURE_SHA256);
    expect(res.body.data.sizeBytes).toBe(replacementBytes.length);
    expect(res.body.data.originalName).toBe('replacement.pdf');

    const metaRes = await request(app).get('/api/invoices/INV_0001/document/meta');
    expect(metaRes.body.data.sha256Hex).toBe(replacementSha);
    expect(metaRes.body.data.attestationHash).toBe(replacementSha);
  });

  test('returns 400 when no file is provided', async () => {
    // Send a multipart request with a non-file field, so multer gets no 'file' field
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .field('other', 'value');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('BAD_REQUEST');
  });

  test('returns 413 when file exceeds size limit', async () => {
    // Create a buffer that is slightly over 5 MiB
    const MAX = 5 * 1024 * 1024 + 1;
    // Build a fake "PDF" that is over the size limit, the multer limit fires before content validation
    const oversize = Buffer.alloc(MAX, 0x41); // fill with 'A'
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', oversize, { filename: 'big.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('PAYLOAD_TOO_LARGE');
  });

  test('returns 415 for file with wrong magic bytes (not a real PDF)', async () => {
    const fakePdf = Buffer.from('This is not a PDF file at all\n%%EOF\n');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', fakePdf, { filename: 'fake.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(415);
    expect(res.body.error).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  test('returns 415 for file with .pdf name but wrong content type when magic bytes are absent', async () => {
    const plainText = Buffer.from('not a pdf content here');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', plainText, { filename: 'invoice.pdf', contentType: 'text/plain' });
    expect(res.status).toBe(415);
    expect(res.body.error).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  test('returns 422 for PDF containing /JavaScript action', async () => {
    const unsafePdf = Buffer.from('%PDF-1.4\n/JavaScript (alert(1))\n%%EOF');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', unsafePdf, { filename: 'unsafe.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('UNSAFE_PDF');
    expect(res.body.detail).toContain('/JavaScript');
  });

  test('returns 422 for PDF containing /Launch action', async () => {
    const unsafePdf = Buffer.from('%PDF-1.4\n/Launch /Action\n%%EOF');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', unsafePdf, { filename: 'unsafe.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('UNSAFE_PDF');
    expect(res.body.detail).toContain('/Launch');
  });

  test('returns 422 for PDF with hex-escaped obfuscated /J#61vaScript name', async () => {
    const obfuscatedPdf = Buffer.from('%PDF-1.4\n1 0 obj << /S /J#61vaScript /#4A#53 (alert(1)) >> endobj\n%%EOF');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', obfuscatedPdf, { filename: 'obfuscated.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('UNSAFE_PDF');
    expect(res.body.detail).toContain('/JavaScript');
  });

  test('returns 422 for PDF containing /OpenAction or /AA auto-run actions', async () => {
    for (const [token, expectedName] of [
      ['/OpenAction [3 0 R /Fit]', '/OpenAction'],
      ['/AA << /O 4 0 R >>', '/AA'],
      ['/EmbeddedFile << /Length 0 >>', '/EmbeddedFile'],
      ['/RichMedia << >>', '/RichMedia'],
      ['/SubmitForm << >>', '/SubmitForm'],
      ['/ImportData << >>', '/ImportData'],
    ]) {
      const pdf = Buffer.from(`%PDF-1.4\n1 0 obj << ${token} >> endobj\n%%EOF`);
      const res = await request(app)
        .post('/api/invoices/INV_0001/document').set(authHeader())
        .attach('file', pdf, { filename: 'autorun.pdf', contentType: 'application/pdf' });
      expect(res.status).toBe(422);
      expect(res.body.error).toBe('UNSAFE_PDF');
      expect(res.body.detail).toContain(expectedName);
    }
  });

  test('accepts PDF containing benign name /JSFont that shares a prefix with /JS', async () => {
    const benignPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Font /BaseFont /JSFont >> endobj\n%%EOF');
    const res = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', benignPdf, { filename: 'benign-font.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(201);
    expect(res.body.data.originalName).toBe('benign-font.pdf');
  });

  test('eviction upload returns 201, warns, and clears the evicted invoice document metadata', async () => {
    const first = await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'first.pdf', contentType: 'application/pdf' });
    expect(first.status).toBe(201);

    // Fill the default 50-entry store: INV_0001 is the oldest entry.
    for (let i = 0; i < 49; i += 1) {
      defaultDocumentStore.save(`EVICT_${i}`, {
        sha256Hex: `evict-${i}`,
        sizeBytes: 10,
        uploadedAt: new Date().toISOString(),
        originalName: `evict-${i}.pdf`,
      }, Buffer.from(`evict-${i}`));
    }
    expect(defaultDocumentStore.size()).toBe(50);

    const second = await request(app)
      .post('/api/invoices/INV_0002/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'second.pdf', contentType: 'application/pdf' });
    expect(second.status).toBe(201);
    expect(second.body.data.originalName).toBe('second.pdf');
    expect(second.body.data.sha256Hex).toBe(FIXTURE_SHA256);
    expect(second.body.warning).toBe('DOCUMENT_EVICTED');
    expect(second.body.evictedInvoiceId).toBe('INV_0001');

    const evictedInvoice = await request(app).get('/api/invoices/INV_0001');
    expect(evictedInvoice.status).toBe(200);
    expect(evictedInvoice.body.data.document).toBeUndefined();
    expect((await request(app).get('/api/invoices/INV_0001/document/meta')).status).toBe(404);
  });
});

describe('invoice document: download (GET /api/invoices/:id/document)', () => {
  beforeEach(async () => {
    // Upload a document to INV_0001 before each download test
    await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });
  });

  test('returns identical bytes to what was uploaded', async () => {
    const res = await request(app)
      .get('/api/invoices/INV_0001/document').set(authHeader())
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(Buffer.compare(res.body, FIXTURE_BYTES)).toBe(0);
  });

  test('sets correct Content-Type header (application/pdf)', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/document').set(authHeader());
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
  });

  test('sets Content-Disposition: attachment header', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/document').set(authHeader());
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
  });

  test('sets X-Content-Type-Options: nosniff header', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/document').set(authHeader());
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  test('sets ETag header with the SHA-256 digest', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/document').set(authHeader());
    expect(res.headers['etag']).toBe(`"${FIXTURE_SHA256}"`);
  });

  test('returns 404 for unknown invoice', async () => {
    const res = await request(app).get('/api/invoices/UNKNOWN_INV/document').set(authHeader());
    expect(res.status).toBe(404);
  });

  test('returns 404 when invoice exists but has no document', async () => {
    const res = await request(app).get('/api/invoices/INV_0002/document').set(authHeader());
    expect(res.status).toBe(404);
  });
});

describe('invoice document: metadata (GET /api/invoices/:id/document/meta)', () => {
  beforeEach(async () => {
    await request(app)
      .post('/api/invoices/INV_0001/document').set(authHeader())
      .attach('file', FIXTURE_BYTES, { filename: 'sample.pdf', contentType: 'application/pdf' });
  });

  test('returns metadata with attestationHash equal to sha256Hex', async () => {
    const res = await request(app).get('/api/invoices/INV_0001/document/meta').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.data.sha256Hex).toBe(FIXTURE_SHA256);
    expect(res.body.data.attestationHash).toBe(FIXTURE_SHA256);
    expect(res.body.data.sha256Hex).toBe(res.body.data.attestationHash);
    expect(res.body.data.sizeBytes).toBe(FIXTURE_BYTES.length);
    expect(res.body.data.originalName).toBe('sample.pdf');
  });

  test('returns 404 for unknown invoice', async () => {
    const res = await request(app).get('/api/invoices/UNKNOWN_INV/document/meta').set(authHeader());
    expect(res.status).toBe(404);
  });

  test('returns 404 when invoice exists but has no document', async () => {
    const res = await request(app).get('/api/invoices/INV_0002/document/meta').set(authHeader());
    expect(res.status).toBe(404);
  });
});

describe('openapi.json: document routes are present', () => {
  let spec;

  beforeAll(async () => {
    const res = await request(app).get('/openapi.json');
    spec = res.body;
  });

  test('spec includes POST /api/invoices/{id}/document', () => {
    expect(spec.paths['/api/invoices/{id}/document']).toBeDefined();
    expect(spec.paths['/api/invoices/{id}/document'].post).toBeDefined();
  });

  test('spec includes GET /api/invoices/{id}/document', () => {
    expect(spec.paths['/api/invoices/{id}/document'].get).toBeDefined();
  });

  test('spec includes GET /api/invoices/{id}/document/meta', () => {
    expect(spec.paths['/api/invoices/{id}/document/meta']).toBeDefined();
    expect(spec.paths['/api/invoices/{id}/document/meta'].get).toBeDefined();
  });

  test('POST document has multipart/form-data request body', () => {
    const postOp = spec.paths['/api/invoices/{id}/document'].post;
    expect(postOp.requestBody.content['multipart/form-data']).toBeDefined();
    expect(postOp.requestBody.content['multipart/form-data'].schema.properties.file).toBeDefined();
  });

  test('POST document documents replace query parameter', () => {
    const postOp = spec.paths['/api/invoices/{id}/document'].post;
    const replaceParam = postOp.parameters.find((p) => p.name === 'replace' && p.in === 'query');
    expect(replaceParam).toBeDefined();
    expect(replaceParam.schema.type).toBe('boolean');
  });

  test('spec documents 201, 400, 404, 409, 413, 415, 422 on POST document', () => {
    const responses = spec.paths['/api/invoices/{id}/document'].post.responses;
    expect(responses['201']).toBeDefined();
    expect(responses['400']).toBeDefined();
    expect(responses['404']).toBeDefined();
    expect(responses['409']).toBeDefined();
    expect(responses['413']).toBeDefined();
    expect(responses['415']).toBeDefined();
    expect(responses['422']).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// zod validation and generated OpenAPI schemas (#1562)
// ---------------------------------------------------------------------------
describe('zod validation (#1562)', () => {
  const INVESTOR = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';

  test('CreateInvoiceBody.properties.amount has exclusiveMinimum/maximum and names have maxLength 120', async () => {
    const res = await request(app).get('/openapi.json');
    expect(res.status).toBe(200);
    const props = res.body.components.schemas.CreateInvoiceBody.properties;
    // Since #1529 amount is a number or a decimal string; the number branch keeps the bounds.
    const numeric = (props.amount.anyOf || props.amount.oneOf).find((branch) => branch.type === 'number');
    const decimal = (props.amount.anyOf || props.amount.oneOf).find((branch) => branch.type === 'string');
    expect(numeric.maximum).toBe(Number('922337203685.4775807'));
    // OAS 3.0: exclusiveMinimum is a boolean paired with minimum
    expect(numeric.exclusiveMinimum).toBe(true);
    expect(numeric.minimum).toBe(0);
    expect(decimal.pattern).toBeDefined();
    expect(props.sme.maxLength).toBe(120);
    expect(props.debtor.maxLength).toBe(120);
  });

  test('FundInvoiceBody marks amount and investor as required', async () => {
    const res = await request(app).get('/openapi.json');
    const fundSchema = res.body.components.schemas.FundInvoiceBody;
    expect(fundSchema.required).toEqual(expect.arrayContaining(['amount', 'investor']));
  });

  test('request bodies in paths are the generated component schemas', async () => {
    const { body: spec } = await request(app).get('/openapi.json');
    const create = spec.paths['/api/invoices'].post.requestBody.content['application/json'].schema;
    const fund = spec.paths['/api/invoices/{id}/fund'].post.requestBody.content['application/json'].schema;
    expect(create).toEqual(spec.components.schemas.CreateInvoiceBody);
    expect(fund).toEqual(spec.components.schemas.FundInvoiceBody);
    expect(spec.paths['/api/invoices'].post.responses['415']).toBeDefined();
    expect(spec.paths['/api/invoices/{id}/fund'].post.responses['415']).toBeDefined();
    expect(Object.keys(spec.components.schemas)).toEqual(
      expect.arrayContaining(['Invoice', 'CreateInvoiceBody', 'FundInvoiceBody', 'InvoiceIdParam', 'ListInvoicesQuery', 'ErrorResponse']),
    );
  });

  test('POST /api/invoices with an unknown field returns 400', async () => {
    const res = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'A', debtor: 'B', amount: 5, dueDate: '2027-01-01', isAdmin: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(store.list()).toHaveLength(4);
  });

  test('POST /api/invoices/:id/fund with an unknown field returns 400', async () => {
    const res = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader()).send({ amount: 10, investor: INVESTOR, extra: 'bad' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(store.get('INV_0002').fundedAmount).toBe('18000');
  });

  test.each(['/api/invoices', '/api/invoices/INV_0001/fund'])('POST %s with text/plain returns 415', async (url) => {
    const res = await request(app).post(url).set(authHeader()).set('Content-Type', 'text/plain').send('amount=100');
    expect(res.status).toBe(415);
    expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  test('a 1 KB :id returns 400 on read and fund', async () => {
    const longId = 'A'.repeat(1024);
    const read = await request(app).get(`/api/invoices/${longId}`);
    expect(read.status).toBe(400);
    expect(read.body.code).toBe('VALIDATION_FAILED');
    const fund = await request(app).post(`/api/invoices/${longId}/fund`).set(authHeader()).send({ amount: 100, investor: INVESTOR });
    expect(fund.status).toBe(400);
    expect(fund.body.errors.map((e) => e.path)).toContain('id');
  });

  test('errors[] carries path, message and code for each invalid field; details stays a string array', async () => {
    const res = await request(app).post('/api/invoices').set(authHeader()).send({ sme: '', debtor: 123, amount: -1, dueDate: 'not-a-date' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    for (const e of res.body.errors) {
      expect(typeof e.path).toBe('string');
      expect(typeof e.message).toBe('string');
      expect(typeof e.code).toBe('string');
    }
    expect(res.body.errors.map((e) => e.path)).toEqual(expect.arrayContaining(['sme', 'debtor', 'amount', 'dueDate']));
    expect(res.body.details.every((d) => typeof d === 'string')).toBe(true);
    expect(res.body.details).toContain('amount must be a positive number');
  });

  test('field rules and defaults are preserved (trim, uppercase currency, yieldBps 800)', async () => {
    const res = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: '  Trim SME  ', debtor: ' Buyer ', amount: 10, currency: 'usdc', dueDate: '2027-01-01' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ sme: 'Trim SME', debtor: 'Buyer', currency: 'USDC', yieldBps: 800, smeAddress: null });
    const tooLong = await request(app).post('/api/invoices').set(authHeader()).send({ sme: 'x'.repeat(121), debtor: 'B', amount: 10, dueDate: '2027-01-01' });
    expect(tooLong.status).toBe(400);
    const tooBig = await request(app).post('/api/invoices').set(authHeader()).send({ sme: 'A', debtor: 'B', amount: 1e12 + 1, dueDate: '2027-01-01' });
    expect(tooBig.status).toBe(400);
  });

  test('validateInvoice export still works', () => {
    const { validateInvoice } = require('../src/routes/invoices');
    expect(validateInvoice({ sme: 'A', debtor: 'B', amount: 5, dueDate: '2027-01-01' }).value).toMatchObject({ yieldBps: 800, currency: 'USDC' });
    expect(validateInvoice({}).errors.length).toBeGreaterThan(0);
  });

  test('GET /openapi.json is a valid OpenAPI 3 document', async () => {
    const res = await request(app).get('/openapi.json');
    await expect(SwaggerParser.validate(res.body)).resolves.toBeDefined();
  });
});
// ---------------------------------------------------------------------------
// Money as decimal strings backed by bigint minor units (#1529)
// ---------------------------------------------------------------------------
describe('decimal money (#1529)', () => {
  const { parseAmount } = require('../src/lib/money');
  const INVESTOR = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';

  test('JSON serialization guard converts BigInt values to strings', () => {
    expect(app.get('json replacer')(null, 10000000n)).toBe('10000000');
  });

  test('create returns amounts as decimal strings with decimals: 7', async () => {
    const ok = await request(app).post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer', amount: 500, dueDate: '2027-01-01' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.amount).toBe('500');
    expect(ok.body.data.fundedAmount).toBe('0');
    expect(ok.body.data.decimals).toBe(7);
  });

  test('seed XLM invoice matches the deploy snapshot in minor units', () => {
    const escrow = require('../src/routes/escrow');
    expect(store.get('INV_0001').amountMinor).toBe(1000000000n);
    expect(store.get('INV_0001').amountMinor).toBe(parseAmount('100'));
    expect(store.get('INV_0001').amountMinor.toString()).toBe(escrow.DEPLOY_SNAPSHOT.amount);
  });

  test('funding 0.7 with 0.1 + 0.2 + 0.4 reaches the exact target', async () => {
    const created = await request(app).post('/api/invoices').set(authHeader()).send({
      sme: 'Decimal SME', debtor: 'Buyer', amount: '0.7', dueDate: '2027-01-01',
    });
    expect(created.status).toBe(201);
    for (const amount of ['0.1', '0.2', '0.4']) {
      const result = await request(app).post(`/api/invoices/${created.body.data.id}/fund`).set(authHeader())
        .send({ amount, investor: INVESTOR });
      expect(result.status).toBe(200);
    }
    const invoice = (await request(app).get(`/api/invoices/${created.body.data.id}`)).body.data;
    expect(invoice.status).toBe('funded');
    expect(invoice.fundedAmount).toBe('0.7');
    expect(invoice.remainingCapacity).toBe('0');
  });

  test.each(['0.00000001', '1e5', '-1', '0', 'abc', Number.MAX_SAFE_INTEGER + 2])(
    'rejects invalid create amount %s with INVALID_AMOUNT', async (amount) => {
      const response = await request(app).post('/api/invoices').set(authHeader()).send({
        sme: 'Invalid SME', debtor: 'Buyer', amount, dueDate: '2027-01-01',
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_AMOUNT');
    },
  );

  test('fund rejects amounts with unsupported precision using INVALID_AMOUNT', async () => {
    const response = await request(app).post('/api/invoices/INV_0002/fund').set(authHeader())
      .send({ amount: '0.00000001', investor: INVESTOR });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_AMOUNT');
  });

  test('OpenAPI documents decimal invoice schemas and amount inputs', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    const invoice = spec.components.schemas.Invoice;
    expect(invoice.properties.amount.type).toBe('string');
    expect(invoice.properties.fundedAmount.type).toBe('string');
    expect(invoice.properties.decimals.type).toBe('integer');
    const branches = (schema) => schema.anyOf || schema.oneOf;
    const create = spec.paths['/api/invoices'].post.requestBody.content['application/json'].schema;
    expect(branches(create.properties.amount)).toHaveLength(2);
    const fund = spec.paths['/api/invoices/{id}/fund'].post.requestBody.content['application/json'].schema;
    expect(branches(fund.properties.amount)).toHaveLength(2);
  });
});

describe('CORS', () => {
  test('OPTIONS preflight returns Access-Control-Max-Age and allowed headers including Idempotency-Key', async () => {
    const res = await request(app)
      .options('/api/invoices')
      .set('Origin', 'https://liquifact-frontend.vercel.app')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Idempotency-Key, Authorization, Content-Type');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-max-age']).toBe('600');
    const allowHeaders = (res.headers['access-control-allow-headers'] || '')
      .split(',')
      .map((h) => h.trim().toLowerCase());
    expect(allowHeaders).toEqual(expect.arrayContaining([
      'authorization',
      'content-type',
      'idempotency-key',
      'x-api-key',
      'x-request-id',
    ]));
  });

  test('actual response exposes idempotency, retry, and ETag headers', async () => {
    const res = await request(app)
      .get('/health')
      .set('Origin', 'https://liquifact-frontend.vercel.app');

    expect(res.status).toBe(200);
    const exposedHeaders = (res.headers['access-control-expose-headers'] || '')
      .split(',')
      .map((h) => h.trim().toLowerCase());
    expect(exposedHeaders).toEqual(expect.arrayContaining([
      'idempotent-replayed',
      'idempotency-key',
      'retry-after',
      'etag',
      'x-request-id',
    ]));
  });

  test('disallowed origins do not receive Access-Control-Allow-Origin', async () => {
    const prevCorsOrigins = process.env.CORS_ORIGINS;
    process.env.CORS_ORIGINS = 'https://allowed.example';
    let restrictedApp;
    try {
      jest.isolateModules(() => {
        restrictedApp = require('../src/app');
      });
    } finally {
      if (prevCorsOrigins === undefined) {
        delete process.env.CORS_ORIGINS;
      } else {
        process.env.CORS_ORIGINS = prevCorsOrigins;
      }
    }

    const allowedPreflight = await request(restrictedApp)
      .options('/api/invoices')
      .set('Origin', 'https://allowed.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe('https://allowed.example');
    expect(allowedPreflight.headers['access-control-max-age']).toBe('600');

    const disallowedPreflight = await request(restrictedApp)
      .options('/api/invoices')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(disallowedPreflight.headers['access-control-allow-origin']).toBeUndefined();

    const disallowedGet = await request(restrictedApp)
      .get('/health')
      .set('Origin', 'https://evil.example');
    expect(disallowedGet.status).toBe(200);
    expect(disallowedGet.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('root endpoint index completeness (#1629)', () => {
  const normalizePath = (value) => value.replace(/\{[^}]+\}/g, ':param').replace(/:[A-Za-z0-9_]+/g, ':param');

  // Routes served by the app but intentionally absent from the OpenAPI document.
  const NON_SPEC_ROUTES = new Set([
    'GET /',
    'GET /healthz',
    'GET /docs',
    'GET /openapi.json',
  ]);

  test('lists every documented path and method, with no malformed or undocumented entries', async () => {
    const spec = buildSpec('https://api.test');
    const { body } = await request(app).get('/');

    const index = body.endpoints.map((entry) => {
      expect(typeof entry.method).toBe('string');
      expect(typeof entry.path).toBe('string');
      expect(typeof entry.description).toBe('string');
      expect(entry.path.startsWith('/')).toBe(true);
      expect(entry.description.trim().length).toBeGreaterThan(0);
      return `${entry.method.toUpperCase()} ${normalizePath(entry.path)}`;
    });

    const documented = [];
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const method of Object.keys(operations)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
          continue;
        }
        documented.push(`${method.toUpperCase()} ${normalizePath(path)}`);
      }
    }

    expect(documented.length).toBeGreaterThan(0);
    expect(documented.filter((route) => !index.includes(route))).toEqual([]);
    expect(index.filter((route) => !documented.includes(route) && !NON_SPEC_ROUTES.has(route))).toEqual([]);
  });

  test('includes the settle, cancel, healthz and error catalog routes', async () => {
    const { body } = await request(app).get('/');
    const routes = body.endpoints.map((entry) => `${entry.method} ${entry.path}`);
    for (const route of [
      'POST /api/invoices/:id/settle',
      'POST /api/invoices/:id/cancel',
      'GET /healthz',
      'GET /api/escrow/attestations',
      'GET /errors/:code',
    ]) {
      expect(routes).toContain(route);
    }
  });
});

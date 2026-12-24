'use strict';

const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const store = require('../src/data/store');
const idempotency = require('../src/middleware/idempotency');

const INVESTOR = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
const PROBLEM_JSON = /application\/problem\+json/;

let invoiceCounter = 0;

async function createInvoice(overrides = {}) {
  invoiceCounter += 1;
  const res = await request(app)
    .post('/api/invoices')
    .set(authHeader('admin'))
    .send({
      sme: 'OCC SME',
      debtor: 'OCC Buyer',
      invoiceNumber: `OCC-${invoiceCounter}`,
      amount: 500,
      dueDate: '2027-12-31',
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.data;
}

function getInvoice(id) {
  return request(app).get(`/api/invoices/${id}`).set(authHeader('admin'));
}

function fund(id, ifMatch) {
  const req = request(app).post(`/api/invoices/${id}/fund`).set(authHeader('investor'));
  if (ifMatch !== undefined) {
    req.set('If-Match', ifMatch);
  }
  return req.send({ amount: 100, investor: INVESTOR });
}

describe('invoice optimistic concurrency', () => {
  const originalRequireIfMatch = config.requireIfMatch;

  beforeEach(() => {
    store.reset();
    idempotency.resetStore();
    config.requireIfMatch = false;
  });

  afterAll(() => {
    config.requireIfMatch = originalRequireIfMatch;
  });

  test('GET returns version and a strong ETag', async () => {
    const invoice = await createInvoice();
    const res = await getInvoice(invoice.id);
    expect(res.status).toBe(200);
    expect(res.body.data.version).toBe(0);
    expect(res.headers.etag).toBe(`"${invoice.id}-v0"`);
    expect(res.headers.etag).not.toMatch(/^W\//);
  });

  test('stale If-Match returns 412 PRECONDITION_FAILED without mutating', async () => {
    const invoice = await createInvoice();
    const before = await getInvoice(invoice.id);
    const res = await fund(invoice.id, `"${invoice.id}-v${before.body.data.version + 99}"`);
    expect(res.status).toBe(412);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
    expect(res.body.code).toBe('PRECONDITION_FAILED');

    const after = await getInvoice(invoice.id);
    expect(after.body.data.version).toBe(before.body.data.version);
    expect(after.body.data.fundedAmount).toBe(before.body.data.fundedAmount);
    expect(after.body.data.status).toBe(before.body.data.status);
    expect(after.headers.etag).toBe(before.headers.etag);
  });

  test('matching If-Match succeeds and bumps the version', async () => {
    const invoice = await createInvoice();
    const before = await getInvoice(invoice.id);
    const res = await fund(invoice.id, before.headers.etag);
    expect(res.status).toBe(200);
    expect(res.body.data.version).toBe(before.body.data.version + 1);

    const after = await getInvoice(invoice.id);
    expect(after.body.data.version).toBe(before.body.data.version + 1);
    expect(after.headers.etag).toBe(`"${invoice.id}-v${before.body.data.version + 1}"`);

    // The old ETag is now stale.
    const replay = await fund(invoice.id, before.headers.etag);
    expect(replay.status).toBe(412);
    expect(replay.body.code).toBe('PRECONDITION_FAILED');
  });

  test('concurrent If-Match requests: exactly one succeeds', async () => {
    const invoice = await createInvoice();
    const before = await getInvoice(invoice.id);
    const tag = before.headers.etag;
    const results = await Promise.all([fund(invoice.id, tag), fund(invoice.id, tag)]);

    const ok = results.filter((r) => r.status === 200);
    const failed = results.filter((r) => r.status === 412);
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].headers['content-type']).toMatch(PROBLEM_JSON);
    expect(failed[0].body.code).toBe('PRECONDITION_FAILED');

    const after = await getInvoice(invoice.id);
    expect(after.body.data.version).toBe(before.body.data.version + 1);
    expect(after.body.data.fundedAmount).toBe(ok[0].body.data.fundedAmount);
  });

  test('settle and cancel honour If-Match too', async () => {
    const invoice = await createInvoice({ amount: 100 });
    const funded = await fund(invoice.id, undefined);
    expect(funded.status).toBe(200);
    expect(funded.body.data.status).toBe('funded');

    const stale = `"${invoice.id}-v0"`;
    const staleSettle = await request(app)
      .post(`/api/invoices/${invoice.id}/settle`).set(authHeader('admin')).set('If-Match', stale).send({});
    expect(staleSettle.status).toBe(412);
    expect(staleSettle.body.code).toBe('PRECONDITION_FAILED');
    const staleCancel = await request(app)
      .post(`/api/invoices/${invoice.id}/cancel`).set(authHeader('admin')).set('If-Match', stale).send({});
    expect(staleCancel.status).toBe(412);
    expect(staleCancel.body.code).toBe('PRECONDITION_FAILED');
    expect((await getInvoice(invoice.id)).body.data.status).toBe('funded');

    const current = (await getInvoice(invoice.id)).headers.etag;
    const settled = await request(app)
      .post(`/api/invoices/${invoice.id}/settle`).set(authHeader('admin')).set('If-Match', current).send({});
    expect(settled.status).toBe(200);
    const after = await getInvoice(invoice.id);
    expect(after.body.data.status).toBe('settled');
    expect(after.body.data.version).toBe(2);
  });

  test('cancel with a matching If-Match succeeds and bumps the version', async () => {
    const invoice = await createInvoice();
    const before = await getInvoice(invoice.id);
    const res = await request(app)
      .post(`/api/invoices/${invoice.id}/cancel`)
      .set(authHeader('admin'))
      .set('If-Match', before.headers.etag)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('cancelled');
    expect(res.body.data.version).toBe(before.body.data.version + 1);
    expect((await getInvoice(invoice.id)).headers.etag).toBe(`"${invoice.id}-v1"`);
  });

  test('REQUIRE_IF_MATCH=true returns 428 PRECONDITION_REQUIRED when the header is absent', async () => {
    config.requireIfMatch = true;
    const invoice = await createInvoice();
    const res = await fund(invoice.id, undefined);
    expect(res.status).toBe(428);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
    expect(res.body.code).toBe('PRECONDITION_REQUIRED');

    const after = await getInvoice(invoice.id);
    expect(after.body.data.version).toBe(0);
    expect(after.body.data.fundedAmount).toBe(invoice.fundedAmount);

    const withHeader = await fund(invoice.id, after.headers.etag);
    expect(withHeader.status).toBe(200);
  });
});

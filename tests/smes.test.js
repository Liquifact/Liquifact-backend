'use strict';

const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const app = require('../src/app');
const store = require('../src/data/store');
const { createSme, resetSmes } = require('../src/data/smes');
const { auditLog } = require('../src/audit/audit-log');

const VALID_ADDRESS = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
const OTHER_ADDRESS = 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC';
const TOKEN = 'test-admin-token';
const validSme = {
  legalName: 'Acme Components Ltd',
  registrationNumber: '12345',
  country: 'GB',
  stellarAddress: VALID_ADDRESS,
  contactEmail: 'ops@acme.test',
};
const validInvoice = {
  sme: 'Acme Components Ltd',
  debtor: 'Buyer Ltd',
  amount: 1500,
  dueDate: '2027-12-31',
};

describe('SME onboarding and invoice verification (#1557)', () => {
  const originalAdminToken = process.env.ADMIN_API_TOKEN;
  const originalVerificationFlag = process.env.REQUIRE_SME_VERIFICATION;

  beforeEach(() => {
    resetSmes();
    store.reset();
    auditLog.resetForTests();
    delete process.env.ADMIN_API_TOKEN;
    delete process.env.REQUIRE_SME_VERIFICATION;
  });

  afterAll(() => {
    if (originalAdminToken === undefined) {
      delete process.env.ADMIN_API_TOKEN;
    } else {
      process.env.ADMIN_API_TOKEN = originalAdminToken;
    }
    if (originalVerificationFlag === undefined) {
      delete process.env.REQUIRE_SME_VERIFICATION;
    } else {
      process.env.REQUIRE_SME_VERIFICATION = originalVerificationFlag;
    }
  });

  const createRecord = (overrides = {}) => request(app).post('/api/smes').set(authHeader()).send({ ...validSme, ...overrides });
  const review = (id, decision, note, token = TOKEN) =>
    request(app).post(`/api/smes/${id}/review`).set('Authorization', `Bearer ${token}`).send({ decision, note });

  describe('POST /api/smes', () => {
    test('creates a pending SME without echoing PII to anonymous callers', async () => {
      const response = await createRecord();
      expect(response.status).toBe(201);
      expect(response.body.data).toMatchObject({
        legalName: validSme.legalName,
        country: validSme.country,
        stellarAddress: validSme.stellarAddress,
        id: expect.stringMatching(/^SME_/),
        status: 'pending',
        reviewHistory: [],
      });
      expect(response.body.data.contactEmail).toBeUndefined();
      expect(response.body.data.registrationNumber).toBeUndefined();
    });

    test.each([
      ['legalName', { legalName: 'A' }],
      ['legalName', { legalName: 'x'.repeat(201) }],
      ['registrationNumber', { registrationNumber: 'not@allowed' }],
      ['registrationNumber', { registrationNumber: '1'.repeat(65) }],
      ['country', { country: 'ZZ' }],
      ['country', { country: 'GBR' }],
      ['stellarAddress', { stellarAddress: 'GINVALID' }],
      ['stellarAddress', { stellarAddress: 'CDQCKR2YU6IVQ4GYPBMXBPZ4FGFQB5H25AI7ZSETHS2CZ5ZRCWQDSO6P' }],
      ['contactEmail', { contactEmail: 'not-an-email' }],
    ])('rejects an invalid %s', async (field, overrides) => {
      const response = await createRecord(overrides);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(response.body.errors.map((e) => e.path)).toContain(field);
    });

    test.each(['legalName', 'registrationNumber', 'country', 'stellarAddress', 'contactEmail'])('requires %s', async (field) => {
      const payload = { ...validSme };
      delete payload[field];
      const response = await request(app).post('/api/smes').set(authHeader()).send(payload);
      expect(response.status).toBe(400);
      expect(response.body.errors.map((e) => e.path)).toContain(field);
    });

    test('rejects unknown fields such as a self-assigned status', async () => {
      const response = await createRecord({ status: 'verified' });
      expect(response.status).toBe(400);
    });

    test('returns 409 for duplicate country and registration number (case-insensitive)', async () => {
      expect((await createRecord()).status).toBe(201);
      const duplicate = await createRecord({ country: 'gb', stellarAddress: OTHER_ADDRESS });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.code).toBe('SME_DUPLICATE');
    });

    test('returns 409 for a duplicate Stellar address', async () => {
      expect((await createRecord()).status).toBe(201);
      const duplicate = await createRecord({ registrationNumber: 'unique-2' });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.code).toBe('SME_DUPLICATE');
    });
  });

  describe('GET /api/smes/:id', () => {
    test('omits contact email and registration number for anonymous and wrong-token reads', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const created = await createRecord();
      for (const auth of [undefined, 'Bearer wrong']) {
        const req = request(app).get(`/api/smes/${created.body.data.id}`);
        const response = await (auth ? req.set('Authorization', auth) : req);
        expect(response.status).toBe(200);
        expect(response.body.data.contactEmail).toBeUndefined();
        expect(response.body.data.registrationNumber).toBeUndefined();
      }
    });

    test('returns PII only when an admin token is presented', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const created = await createRecord();
      const response = await request(app)
        .get(`/api/smes/${created.body.data.id}`)
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(response.body.data.contactEmail).toBe(validSme.contactEmail);
      expect(response.body.data.registrationNumber).toBe(validSme.registrationNumber);
    });

    test('unknown SME is 404', async () => {
      const response = await request(app).get('/api/smes/SME_missing');
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('SME_NOT_FOUND');
    });
  });

  describe('POST /api/smes/:id/review', () => {
    test('requires admin access and reports missing configuration', async () => {
      const created = await createRecord();
      const unconfigured = await request(app).post(`/api/smes/${created.body.data.id}/review`).send({ decision: 'verify' });
      expect(unconfigured.status).toBe(503);

      process.env.ADMIN_API_TOKEN = TOKEN;
      const unauthorized = await request(app).post(`/api/smes/${created.body.data.id}/review`).send({ decision: 'verify' });
      expect(unauthorized.status).toBe(401);
      expect((await review(created.body.data.id, 'verify', 'x', 'invalid-token')).status).toBe(401);
      expect((await review(created.body.data.id, 'verify', 'Reviewed')).status).toBe(200);
    });

    test('enforces pending → verified/rejected and verified → suspended transitions', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const pending = (await createRecord()).body.data;
      expect((await review(pending.id, 'suspend')).status).toBe(409);
      const verified = await review(pending.id, 'verify', 'KYB complete');
      expect(verified.body.data.status).toBe('verified');
      expect(verified.body.data.reviewHistory).toHaveLength(1);
      expect(verified.body.data.reviewHistory[0]).toMatchObject({ decision: 'verify', note: 'KYB complete' });
      expect((await review(pending.id, 'verify')).body.code).toBe('INVALID_TRANSITION');
      expect((await review(pending.id, 'reject')).body.code).toBe('INVALID_TRANSITION');
      const suspended = await review(pending.id, 'suspend');
      expect(suspended.body.data.status).toBe('suspended');
      expect(suspended.body.data.reviewHistory).toHaveLength(2);
      for (const decision of ['verify', 'reject', 'suspend']) {
        expect((await review(pending.id, decision)).status).toBe(409);
      }

      const rejected = (await createRecord({ registrationNumber: 'reject-me', stellarAddress: OTHER_ADDRESS })).body.data;
      expect((await review(rejected.id, 'reject')).body.data.status).toBe('rejected');
      for (const decision of ['verify', 'reject', 'suspend']) {
        expect((await review(rejected.id, decision)).status).toBe(409);
      }
    });

    test('rejects malformed decisions and notes over 500 characters', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const created = (await createRecord()).body.data;
      expect((await review(created.id, 'approve')).status).toBe(400);
      expect((await review(created.id, 'verify', 'x'.repeat(501))).status).toBe(400);
      expect((await review('SME_missing', 'verify')).status).toBe(404);
    });
  });

  describe('POST /api/invoices with REQUIRE_SME_VERIFICATION=true', () => {
    const addresses = [
      VALID_ADDRESS,
      OTHER_ADDRESS,
      'GBVBHCYGDUIUKPEYDCBAS47E55NQHGUHGNRVUIZJPI34IH2436XZFZNV',
    ];

    beforeEach(() => {
      process.env.REQUIRE_SME_VERIFICATION = 'true';
      process.env.ADMIN_API_TOKEN = TOKEN;
    });

    test('requires smeId', async () => {
      const response = await request(app).post('/api/invoices').set(authHeader()).send(validInvoice);
      expect(response.status).toBe(400);
      expect(response.type).toBe('application/problem+json');
      expect(response.body.code).toBe('SME_ID_REQUIRED');
    });

    test('rejects pending, rejected and suspended SMEs', async () => {
      const pending = (await createRecord()).body.data;
      const rejected = (await createRecord({ registrationNumber: 'rejected', stellarAddress: addresses[1] })).body.data;
      const suspended = (await createRecord({ registrationNumber: 'suspended', stellarAddress: addresses[2] })).body.data;
      await review(rejected.id, 'reject');
      await review(suspended.id, 'verify');
      await review(suspended.id, 'suspend');

      for (const id of [pending.id, rejected.id, suspended.id]) {
        const response = await request(app).post('/api/invoices').set(authHeader()).send({ ...validInvoice, smeId: id });
        expect(response.status).toBe(403);
        expect(response.type).toBe('application/problem+json');
        expect(response.body.code).toBe('SME_NOT_VERIFIED');
      }
      expect(store.list()).toHaveLength(4);
    });

    test('accepts verified SMEs and overrides client-supplied identity values', async () => {
      const created = (await createRecord()).body.data;
      await review(created.id, 'verify');
      const response = await request(app).post('/api/invoices').set(authHeader()).send({
        ...validInvoice,
        smeId: created.id,
        sme: 'Impersonated Company',
        smeAddress: OTHER_ADDRESS,
      });
      expect(response.status).toBe(201);
      expect(response.body.data).toMatchObject({
        smeId: created.id,
        sme: validSme.legalName,
        smeAddress: VALID_ADDRESS,
      });
    });

    test('a verified smeId alone is enough (sme comes from the record)', async () => {
      const created = (await createRecord()).body.data;
      await review(created.id, 'verify');
      const withoutSme = { ...validInvoice };
      delete withoutSme.sme;
      const response = await request(app).post('/api/invoices').set(authHeader()).send({ ...withoutSme, smeId: created.id });
      expect(response.status).toBe(201);
      expect(response.body.data.sme).toBe(validSme.legalName);
    });

    test('returns not found for an unknown smeId', async () => {
      const response = await request(app).post('/api/invoices').set(authHeader()).send({ ...validInvoice, smeId: 'SME_missing' });
      expect(response.status).toBe(404);
      expect(response.type).toBe('application/problem+json');
      expect(response.body.code).toBe('SME_NOT_FOUND');
    });
  });

  describe('funding invoices linked to suspended or rejected SMEs', () => {
    const prepareInvoice = async (decision) => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const created = (await createRecord()).body.data;
      if (decision === 'suspend') {
        await review(created.id, 'verify');
      }
      const invoice = await request(app)
        .post('/api/invoices')
        .set(authHeader('sme'))
        .send({ ...validInvoice, smeId: created.id });
      expect(invoice.status).toBe(201);
      expect((await review(created.id, decision)).status).toBe(200);
      return invoice.body.data;
    };

    test.each(['suspend', 'reject'])('fund and quote reject a %s SME with SME_SUSPENDED', async (decision) => {
      const invoice = await prepareInvoice(decision);
      const fund = await request(app)
        .post(`/api/invoices/${invoice.id}/fund`)
        .set(authHeader('investor'))
        .send({ amount: 10, investor: OTHER_ADDRESS });
      expect(fund.status).toBe(409);
      expect(fund.type).toMatch(/application\/problem\+json/);
      expect(fund.body.code).toBe('SME_SUSPENDED');
      expect(fund.body.status).toBe(409);
      expect(auditLog.query({ action: 'invoice.fund', outcome: 'rejected' }).data).toEqual(
        expect.arrayContaining([expect.objectContaining({
          resourceId: invoice.id,
          statusCode: 409,
          metadata: expect.objectContaining({ error: 'SME_SUSPENDED' }),
        })]),
      );

      const quote = await request(app).get(`/api/invoices/${invoice.id}/quote?amount=10`);
      expect(quote.status).toBe(409);
      expect(quote.type).toMatch(/application\/problem\+json/);
      expect(quote.body.code).toBe('SME_SUSPENDED');
    });

    test('leaves invoices without smeId fundable', async () => {
      await prepareInvoice('suspend');
      const fund = await request(app)
        .post('/api/invoices/INV_0001/fund')
        .set(authHeader('investor'))
        .send({ amount: 1, investor: OTHER_ADDRESS });
      expect(fund.status).toBe(200);
    });
  });

  test('keeps invoice creation unchanged when verification is disabled', async () => {
    const response = await request(app).post('/api/invoices').set(authHeader()).send(validInvoice);
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ sme: validInvoice.sme, status: 'open' });
    expect(response.body.data.smeId).toBeUndefined();

    const missingSme = await request(app).post('/api/invoices').set(authHeader()).send({ debtor: 'B', amount: 5, dueDate: '2027-01-01' });
    expect(missingSme.status).toBe(400);
    expect(missingSme.body.errors.map((e) => e.path)).toContain('sme');
  });

  test('serves an OpenAPI document containing the SME routes and schemas', async () => {
    const { body: spec } = await request(app).get('/openapi.json');
    expect(spec.paths['/api/smes'].post.requestBody.content['application/json'].schema.$ref)
      .toBe('#/components/schemas/CreateSmeRequest');
    expect(spec.paths['/api/smes'].post.responses['409']).toBeDefined();
    expect(spec.paths['/api/smes/{id}'].get).toBeDefined();
    expect(spec.paths['/api/smes/{id}/review'].post.responses['409']).toBeDefined();
    expect(spec.paths['/api/smes/{id}/review'].post.security).toEqual([{ adminBearer: [] }]);
    expect(spec.paths['/api/invoices'].post.responses['403']).toBeDefined();
    expect(spec.components.schemas.CreateInvoiceBody.properties.smeId).toBeDefined();
    expect(spec.components.schemas.CreateSmeRequest.required).toEqual([
      'legalName',
      'registrationNumber',
      'country',
      'stellarAddress',
      'contactEmail',
    ]);
    expect(spec.components.schemas.ReviewSmeRequest.properties.decision.enum).toEqual(['verify', 'reject', 'suspend']);
    expect(spec.components.schemas.SmeRecord.properties.contactEmail.description).toContain('PII');
  });

  describe('SME data store uniqueness indexes', () => {
    test('detects case-insensitive registration and Stellar address duplicates across 2000 records', () => {
      for (let i = 0; i < 2000; i += 1) {
        createSme({
          legalName: `SME ${i} Ltd`,
          registrationNumber: `REG-${i}`,
          country: 'GB',
          stellarAddress: `G${String(i).padStart(55, 'A')}`,
          contactEmail: `ops-${i}@acme.test`,
        });
      }

      expect(() =>
        createSme({
          legalName: 'Duplicate Case Ltd',
          registrationNumber: 'reg-1000',
          country: 'GB',
          stellarAddress: `G${'9'.padStart(55, 'B')}`,
          contactEmail: 'dup-reg@acme.test',
        })
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));

      expect(() =>
        createSme({
          legalName: 'Duplicate Address Ltd',
          registrationNumber: 'REG-UNIQUE',
          country: 'GB',
          stellarAddress: `G${String(1500).padStart(55, 'A')}`,
          contactEmail: 'dup-addr@acme.test',
        })
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));
    });

    test('resetSmes clears uniqueness indexes so records can be recreated', () => {
      createSme(validSme);
      resetSmes();
      const recreated = createSme(validSme);
      expect(recreated.id).toMatch(/^SME_/);
      expect(recreated.stellarAddress).toBe(validSme.stellarAddress);
    });

    test('listSmes returns detached copies so caller mutations do not leak', () => {
      createSme(validSme);
      const { listSmes } = require('../src/data/smes');
      const listed = listSmes();
      expect(listed.data).toHaveLength(1);
      listed.data[0].legalName = 'Hacked Name';
      listed.data[0].reviewHistory.push({ decision: 'tampered' });

      const rechecked = listSmes();
      expect(rechecked.data[0].legalName).toBe(validSme.legalName);
      expect(rechecked.data[0].reviewHistory).toHaveLength(0);
    });
  });

  describe('GET /api/smes (admin list with filtering and pagination)', () => {
    test('requires admin access and reports 503 if unconfigured, 401 if unauthorized', async () => {
      delete process.env.ADMIN_API_TOKEN;
      const unconfigured = await request(app).get('/api/smes');
      expect(unconfigured.status).toBe(503);

      process.env.ADMIN_API_TOKEN = TOKEN;
      const unauthorized = await request(app).get('/api/smes');
      expect(unauthorized.status).toBe(401);

      const wrongToken = await request(app).get('/api/smes').set('Authorization', 'Bearer wrong-token');
      expect(wrongToken.status).toBe(401);

      const authorized = await request(app).get('/api/smes').set('Authorization', `Bearer ${TOKEN}`);
      expect(authorized.status).toBe(200);
      expect(authorized.body.data).toEqual([]);
      expect(authorized.body.nextCursor).toBeNull();
    });

    test('lists SMEs in creation order with PII included for admins', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const sme1 = (await createRecord({ registrationNumber: 'reg-1', stellarAddress: VALID_ADDRESS })).body.data;
      const sme2 = (await createRecord({ registrationNumber: 'reg-2', stellarAddress: OTHER_ADDRESS })).body.data;

      const res = await request(app).get('/api/smes').set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0].id).toBe(sme1.id);
      expect(res.body.data[1].id).toBe(sme2.id);
      expect(res.body.data[0].contactEmail).toBe(validSme.contactEmail);
      expect(res.body.data[0].registrationNumber).toBe('reg-1');
      expect(res.body.nextCursor).toBeNull();
    });

    test('filters SMEs by status', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const pendingSme = (await createRecord({ registrationNumber: 'reg-p', stellarAddress: VALID_ADDRESS })).body.data;
      const verifiedSme = (await createRecord({ registrationNumber: 'reg-v', stellarAddress: OTHER_ADDRESS })).body.data;
      await review(verifiedSme.id, 'verify', 'KYB verified');

      const pendingRes = await request(app)
        .get('/api/smes?status=pending')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(pendingRes.status).toBe(200);
      expect(pendingRes.body.data).toHaveLength(1);
      expect(pendingRes.body.data[0].id).toBe(pendingSme.id);

      const verifiedRes = await request(app)
        .get('/api/smes?status=verified')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(verifiedRes.status).toBe(200);
      expect(verifiedRes.body.data).toHaveLength(1);
      expect(verifiedRes.body.data[0].id).toBe(verifiedSme.id);

      const rejectedRes = await request(app)
        .get('/api/smes?status=rejected')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(rejectedRes.status).toBe(200);
      expect(rejectedRes.body.data).toHaveLength(0);
    });

    test('rejects invalid status filter with 400', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const res = await request(app)
        .get('/api/smes?status=unknown')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_STATUS');
    });

    test('paginates using limit and cursor', async () => {
      const { Keypair } = require('@stellar/stellar-sdk');
      process.env.ADMIN_API_TOKEN = TOKEN;
      const ids = [];
      for (let i = 1; i <= 5; i++) {
        const res = await createRecord({
          registrationNumber: `reg-${i}`,
          stellarAddress: Keypair.random().publicKey(),
        });
        expect(res.status).toBe(201);
        ids.push(res.body.data.id);
      }

      // Page 1: limit 2
      const page1 = await request(app)
        .get('/api/smes?limit=2')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(page1.status).toBe(200);
      expect(page1.body.data).toHaveLength(2);
      expect(page1.body.data.map((s) => s.id)).toEqual([ids[0], ids[1]]);
      expect(page1.body.nextCursor).toBe(ids[1]);

      // Page 2: after page 1 cursor
      const page2 = await request(app)
        .get(`/api/smes?limit=2&cursor=${page1.body.nextCursor}`)
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(page2.status).toBe(200);
      expect(page2.body.data).toHaveLength(2);
      expect(page2.body.data.map((s) => s.id)).toEqual([ids[2], ids[3]]);
      expect(page2.body.nextCursor).toBe(ids[3]);

      // Page 3: last item
      const page3 = await request(app)
        .get(`/api/smes?limit=2&cursor=${page2.body.nextCursor}`)
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(page3.status).toBe(200);
      expect(page3.body.data).toHaveLength(1);
      expect(page3.body.data[0].id).toBe(ids[4]);
      expect(page3.body.nextCursor).toBeNull();
    });

    test.each(['0', '101', '-5', 'abc'])(
      'rejects invalid limit=%s with 400',
      async (badLimit) => {
        process.env.ADMIN_API_TOKEN = TOKEN;
        const res = await request(app)
          .get(`/api/smes?limit=${badLimit}`)
          .set('Authorization', `Bearer ${TOKEN}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_LIMIT');
      },
    );

    test('rejects unknown cursor with 400', async () => {
      process.env.ADMIN_API_TOKEN = TOKEN;
      const res = await request(app)
        .get('/api/smes?cursor=SME_nonexistent')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_CURSOR');
    });

    test('appears in root index and OpenAPI paths', async () => {
      const rootRes = await request(app).get('/');
      expect(rootRes.status).toBe(200);
      const rootEndpoint = rootRes.body.endpoints.find(
        (ep) => ep.path === '/api/smes' && ep.method === 'GET',
      );
      expect(rootEndpoint).toBeDefined();

      const openapiRes = await request(app).get('/openapi.json');
      expect(openapiRes.status).toBe(200);
      expect(openapiRes.body.paths['/api/smes'].get).toBeDefined();
    });
  });
});

describe('SME audit entries (#1748)', () => {
  const PII_EMAIL = 'kyb-private-contact@acme.test';
  const PII_REGISTRATION = 'REG-PRIVATE-98765';
  const NOTE = 'Director background issue: private-note-pii@example.test';
  const previousAdminToken = process.env.ADMIN_API_TOKEN;

  const createRecord = (overrides = {}) => request(app).post('/api/smes').set(authHeader()).send({ ...validSme, ...overrides });
  const review = (id, decision, note) =>
    request(app).post(`/api/smes/${id}/review`).set('Authorization', `Bearer ${TOKEN}`).send({ decision, note });

  beforeEach(() => {
    resetSmes();
    store.reset();
    auditLog.resetForTests();
    process.env.ADMIN_API_TOKEN = TOKEN;
  });

  afterAll(() => {
    if (previousAdminToken === undefined) {
      delete process.env.ADMIN_API_TOKEN;
    } else {
      process.env.ADMIN_API_TOKEN = previousAdminToken;
    }
  });

  test('records a successful registration without storing PII', async () => {
    const res = await createRecord({ contactEmail: PII_EMAIL, registrationNumber: PII_REGISTRATION });
    expect(res.status).toBe(201);

    const entries = auditLog.entries();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      action: 'sme.create',
      resourceType: 'sme',
      resourceId: res.body.data.id,
      actor: 'test-admin',
      outcome: 'success',
      statusCode: 201,
      before: null,
      after: { status: 'pending' },
    });
    expect(entry.after).toEqual({ status: 'pending' });
    expect(JSON.stringify(entries)).not.toContain(PII_EMAIL);
    expect(JSON.stringify(entries)).not.toContain(PII_REGISTRATION);
    expect(auditLog.verify()).toEqual({ valid: true, entries: 1 });
  });

  test('records a duplicate registration as a rejected sme.create entry', async () => {
    expect((await createRecord({ contactEmail: PII_EMAIL, registrationNumber: PII_REGISTRATION })).status).toBe(201);
    const duplicate = await createRecord({
      country: 'gb',
      registrationNumber: PII_REGISTRATION.toLowerCase(),
      stellarAddress: OTHER_ADDRESS,
      contactEmail: PII_EMAIL,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('SME_DUPLICATE');

    const entries = auditLog.entries();
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      action: 'sme.create',
      resourceType: 'sme',
      resourceId: null,
      outcome: 'rejected',
      statusCode: 409,
      metadata: { code: 'SME_DUPLICATE' },
    });
    expect(JSON.stringify(entries)).not.toContain(PII_EMAIL);
    expect(JSON.stringify(entries)).not.toContain(PII_REGISTRATION);
  });

  test('records successful review transitions with before/after status, decision and note length only', async () => {
    const created = await createRecord().then((res) => res.body.data);
    const verified = await review(created.id, 'verify', NOTE);
    expect(verified.status).toBe(200);
    expect(verified.body.data.status).toBe('verified');

    const entries = auditLog.entries();
    expect(entries).toHaveLength(2);
    const entry = entries[1];
    expect(entry).toMatchObject({
      action: 'sme.review',
      resourceType: 'sme',
      resourceId: created.id,
      outcome: 'success',
      statusCode: 200,
      before: { status: 'pending' },
      after: { status: 'verified' },
      metadata: { decision: 'verify', noteLength: NOTE.length },
    });
    expect(entry.metadata.note).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain(NOTE);
    expect(JSON.stringify(entry)).not.toContain('private-note-pii@example.test');

    const listed = await request(app)
      .get('/api/audit?action=sme.review')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(1);
    expect(listed.body.data[0]).toMatchObject({
      action: 'sme.review',
      resourceId: created.id,
      before: { status: 'pending' },
      after: { status: 'verified' },
      metadata: { decision: 'verify', noteLength: NOTE.length },
    });
  });

  test('records invalid review transitions as rejected with the existing status', async () => {
    const created = await createRecord().then((res) => res.body.data);
    const rejected = await review(created.id, 'suspend', NOTE);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('INVALID_TRANSITION');

    const entries = auditLog.entries();
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      action: 'sme.review',
      resourceType: 'sme',
      resourceId: created.id,
      outcome: 'rejected',
      statusCode: 409,
      before: { status: 'pending' },
      after: null,
      metadata: { code: 'INVALID_TRANSITION', decision: 'suspend', noteLength: NOTE.length },
    });
    expect(JSON.stringify(entries[1])).not.toContain(NOTE);
  });

  test('records a review of a missing SME as rejected without losing the chain', async () => {
    const missing = await review('SME_missing', 'verify', NOTE);
    expect(missing.status).toBe(404);

    const [entry] = auditLog.entries();
    expect(entry).toMatchObject({
      action: 'sme.review',
      resourceType: 'sme',
      resourceId: 'SME_missing',
      outcome: 'rejected',
      statusCode: 404,
      before: null,
      metadata: { code: 'SME_NOT_FOUND', decision: 'verify', noteLength: NOTE.length },
    });
    expect(JSON.stringify(entry)).not.toContain(NOTE);
    expect(auditLog.verify()).toEqual({ valid: true, entries: 1 });
  });
});

describe('SME registration idempotency (#1632)', () => {
  const idempotency = require('../src/middleware/idempotency');

  const idempotentCreate = (key, payload = validSme) =>
    request(app).post('/api/smes').set(authHeader()).set('Idempotency-Key', key).send(payload);

  beforeEach(() => {
    resetSmes();
    store.reset();
    idempotency.resetStore();
  });

  test('same key and same payload replays the original 201 without creating a duplicate', async () => {
    const key = 'sme-replay-key-1';
    const first = await idempotentCreate(key);
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-key']).toBe(key);
    expect(first.headers['idempotent-replayed']).toBeUndefined();

    const second = await idempotentCreate(key);
    expect(second.status).toBe(201);
    expect(second.headers['idempotency-key']).toBe(key);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);

    const read = await request(app).get(`/api/smes/${first.body.data.id}`).set(authHeader());
    expect(read.status).toBe(200);
    expect(read.body.data.legalName).toBe(validSme.legalName);
  });

  test('same key with a different payload returns 422 problem+json and leaves the SME unchanged', async () => {
    const key = 'sme-reuse-key-1';
    const first = await idempotentCreate(key);
    expect(first.status).toBe(201);

    const second = await idempotentCreate(key, { ...validSme, legalName: 'Different Company Ltd' });
    expect(second.status).toBe(422);
    expect(second.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(second.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(second.body.error).toBe('IDEMPOTENCY_KEY_REUSED');

    const read = await request(app).get(`/api/smes/${first.body.data.id}`).set(authHeader());
    expect(read.body.data.legalName).toBe(validSme.legalName);
  });

  test('requests without an Idempotency-Key keep the existing non-idempotent behavior', async () => {
    const response = await request(app).post('/api/smes').set(authHeader()).send(validSme);
    expect(response.status).toBe(201);
    expect(response.headers['idempotency-key']).toBeUndefined();
    expect(response.headers['idempotent-replayed']).toBeUndefined();
  });

  test('authorization runs before idempotency and cannot be bypassed by replay', async () => {
    const key = 'sme-auth-key-1';
    const unauthorized = await request(app).post('/api/smes').set('Idempotency-Key', key).send(validSme);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body.code).toBe('UNAUTHENTICATED');

    const wrongRole = await request(app).post('/api/smes').set(authHeader('investor')).set('Idempotency-Key', key).send(validSme);
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.body.code).toBe('FORBIDDEN');

    const authorized = await idempotentCreate(key);
    expect(authorized.status).toBe(201);
    expect(authorized.headers['idempotent-replayed']).toBeUndefined();

    const replay = await idempotentCreate(key);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });

  test('openapi documents the Idempotency-Key header, replay and error responses', async () => {
    const { body: spec } = await request(app).get('/openapi.json');
    const operation = spec.paths['/api/smes'].post;
    const param = operation.parameters.find((p) => p.name === 'Idempotency-Key');
    expect(param).toBeDefined();
    expect(param.in).toBe('header');
    expect(operation.responses['201'].headers['Idempotent-Replayed']).toBeDefined();
    expect(operation.responses['201'].headers['Idempotency-Key']).toBeDefined();
    expect(operation.responses['400']).toBeDefined();
    expect(operation.responses['409']).toBeDefined();
    expect(operation.responses['422'].content['application/problem+json']).toBeDefined();
  });
});

describe('SME persistence across JsonFileAdapter reload', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { JsonFileAdapter } = require('../src/data/json-file-adapter');
  const { getSme, updateSmeReview } = require('../src/data/smes');

  let tmpDir;
  let tmpFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-smes-'));
    tmpFile = path.join(tmpDir, 'data.json');
  });

  afterEach(() => {
    store.resetAdapter();
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('SME records, review history, and duplicate detection survive adapter reload', async () => {
    const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
    store.setAdapter(adapter1);

    const created = createSme(validSme);
    updateSmeReview(created.id, 'verified', {
      decision: 'verify',
      note: 'Persisted KYB check',
      reviewedAt: '2026-12-01T00:00:00.000Z',
    });
    await store.flush();

    const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
    store.setAdapter(adapter2);

    const reloaded = getSme(created.id);
    expect(reloaded).toMatchObject({
      id: created.id,
      legalName: validSme.legalName,
      status: 'verified',
      reviewHistory: [
        { decision: 'verify', note: 'Persisted KYB check', reviewedAt: '2026-12-01T00:00:00.000Z' },
      ],
    });

    expect(() =>
      createSme({ ...validSme, stellarAddress: OTHER_ADDRESS }),
    ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));

    expect(() =>
      createSme({ ...validSme, registrationNumber: 'unique-after-reload' }),
    ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));
  });
});

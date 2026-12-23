'use strict';

const request = require('supertest');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const SME_OWNER = 'lf_owner_key';
const SME_OTHER = 'lf_other_sme_key';
const ADMIN_KEY = 'lf_admin_key';
const INVESTOR_KEY = 'lf_investor_key';

process.env.API_KEYS = [
  `owner:sme:${sha256(SME_OWNER)}`,
  `other-sme:sme:${sha256(SME_OTHER)}`,
  `admin:admin:${sha256(ADMIN_KEY)}`,
  `investor:investor:${sha256(INVESTOR_KEY)}`,
].join(',');

const app = require('../src/app');
const config = require('../src/config');
const store = require('../src/data/store');
const { defaultDocumentStore } = require('../src/data/documentStore');
const { auditLog } = require('../src/audit/audit-log');
const smes = require('../src/data/smes');
const { JsonFileAdapter } = require('../src/data/json-file-adapter');

const bearer = (key) => ({ authorization: `Bearer ${key}` });
const invoiceBody = {
  sme: 'Owner Company',
  debtor: 'Buyer Company',
  amount: 100,
  dueDate: '2027-01-01',
};
const pdf = Buffer.from('%PDF-1.4\n%%EOF');

async function createOwnedInvoice() {
  return request(app).post('/api/invoices').set(bearer(SME_OWNER)).send(invoiceBody);
}

describe('SME invoice ownership', () => {
  beforeEach(() => {
    store.reset();
    defaultDocumentStore.clear();
    auditLog.resetForTests();
  });

  test('different SME and seeded SME invoices cannot cancel', async () => {
    const created = await createOwnedInvoice();
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const other = await request(app).post(`/api/invoices/${id}/cancel`).set(bearer(SME_OTHER)).send();
    expect(other.status).toBe(403);
    expect(other.headers['content-type']).toMatch(/^application\/problem\+json\b/);
    expect(other.body.code).toBe('NOT_INVOICE_OWNER');

    const seed = await request(app).post('/api/invoices/INV_0001/cancel').set(bearer(SME_OWNER)).send();
    expect(seed.status).toBe(403);
    expect(seed.body.code).toBe('NOT_INVOICE_OWNER');

    const audit = auditLog.query({ action: 'invoice.cancel' }).data;
    expect(audit.filter((entry) => entry.outcome === 'rejected' && entry.metadata.code === 'NOT_INVOICE_OWNER')).toHaveLength(2);
  });

  test('owner and admin can cancel; investor remains forbidden', async () => {
    const ownerInvoice = await createOwnedInvoice();
    expect(ownerInvoice.status).toBe(201);
    const ownerId = ownerInvoice.body.data.id;
    expect((await request(app).post(`/api/invoices/${ownerId}/cancel`).set(bearer(SME_OWNER))).status).toBe(200);

    const adminInvoice = await createOwnedInvoice();
    expect(adminInvoice.status).toBe(201);
    const adminId = adminInvoice.body.data.id;
    expect((await request(app).post(`/api/invoices/${adminId}/cancel`).set(bearer(ADMIN_KEY))).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${adminId}/cancel`).set(bearer(INVESTOR_KEY))).status).toBe(403);
  });

  test('different SME and seeded SME invoices cannot upload documents', async () => {
    const created = await createOwnedInvoice();
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const other = await request(app)
      .post(`/api/invoices/${id}/document`)
      .set(bearer(SME_OTHER))
      .attach('file', pdf, 'invoice.pdf');
    expect(other.status).toBe(403);
    expect(other.headers['content-type']).toMatch(/^application\/problem\+json\b/);
    expect(other.body.code).toBe('NOT_INVOICE_OWNER');

    const seed = await request(app)
      .post('/api/invoices/INV_0001/document')
      .set(bearer(SME_OWNER))
      .attach('file', pdf, 'invoice.pdf');
    expect(seed.status).toBe(403);
    expect(seed.body.code).toBe('NOT_INVOICE_OWNER');

    const audit = auditLog.query({ action: 'invoice.document.upload' }).data;
    expect(audit.filter((entry) => entry.outcome === 'rejected' && entry.metadata.code === 'NOT_INVOICE_OWNER')).toHaveLength(2);
  });

  test('owner and admin can upload; investor remains forbidden', async () => {
    const ownerInvoice = await createOwnedInvoice();
    const ownerId = ownerInvoice.body.data.id;
    expect((await request(app)
      .post(`/api/invoices/${ownerId}/document`)
      .set(bearer(SME_OWNER))
      .attach('file', pdf, 'owner.pdf')).status).toBe(201);

    const adminInvoice = await createOwnedInvoice();
    const adminId = adminInvoice.body.data.id;
    expect((await request(app)
      .post(`/api/invoices/${adminId}/document`)
      .set(bearer(ADMIN_KEY))
      .attach('file', pdf, 'admin.pdf')).status).toBe(201);
    expect((await request(app)
      .post(`/api/invoices/${adminId}/document`)
      .set(bearer(INVESTOR_KEY))
      .attach('file', pdf, 'investor.pdf')).status).toBe(403);
  });

  test('owner can still cancel after the JSON file adapter reloads createdBy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-ownership-'));
    const file = path.join(dir, 'data.json');
    try {
      const adapter1 = new JsonFileAdapter({ filePath: file });
      store.setAdapter(adapter1);

      const created = await createOwnedInvoice();
      expect(created.status).toBe(201);
      const id = created.body.data.id;
      expect(store.get(id).createdBy).toBe('owner');

      await adapter1.flush();

      const adapter2 = new JsonFileAdapter({ filePath: file });
      store.setAdapter(adapter2);
      expect(store.get(id).createdBy).toBe('owner');

      const cancelled = await request(app).post(`/api/invoices/${id}/cancel`).set(bearer(SME_OWNER)).send();
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.data.status).toBe('cancelled');
    } finally {
      store.resetAdapter();
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('OpenAPI documents NOT_INVOICE_OWNER on cancel and document upload', async () => {
    const spec = (await request(app).get('/openapi.json')).body;
    for (const path of ['/api/invoices/{id}/cancel', '/api/invoices/{id}/document']) {
      const response = spec.paths[path].post.responses['403'];
      expect(response.content['application/problem+json']).toBeDefined();
      expect(response.content['application/problem+json'].schema.properties.code.enum).toContain('NOT_INVOICE_OWNER');
    }
  });
});

describe('SME key binding ownership (#1789)', () => {
  const BOUND_KEY_A = 'lf_bound_key_a';
  const BOUND_KEY_B = 'lf_bound_key_b';
  const SME_ADDRESS = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
  let boundEntries = [];
  let boundSmeId;

  beforeEach(() => {
    store.reset();
    smes.resetSmes();
    auditLog.resetForTests();
    const sme = smes.createSme({
      legalName: 'Bound Company',
      registrationNumber: 'BOUND-OWN',
      country: 'GB',
      stellarAddress: SME_ADDRESS,
      contactEmail: 'bound@acme.test',
    });
    boundSmeId = sme.id;
    boundEntries = [
      { id: 'bound-a', role: 'sme', hash: sha256(BOUND_KEY_A), smeId: sme.id },
      { id: 'bound-b', role: 'sme', hash: sha256(BOUND_KEY_B), smeId: sme.id },
    ];
    config.apiKeys.push(...boundEntries);
  });

  afterEach(() => {
    config.apiKeys.splice(config.apiKeys.length - boundEntries.length, boundEntries.length);
    boundEntries = [];
    smes.resetSmes();
  });

  test('a bound key without smeId creates an invoice for its own SME', async () => {
    const res = await request(app).post('/api/invoices').set(bearer(BOUND_KEY_A)).send(invoiceBody);
    expect(res.status).toBe(201);
    expect(res.body.data.createdBy).toBe('bound-a');
    expect(res.body.data.smeId).toBe(boundSmeId);
  });

  test('a bound key creating an invoice for another smeId gets 403 SME_KEY_MISMATCH', async () => {
    const res = await request(app)
      .post('/api/invoices')
      .set(bearer(BOUND_KEY_A))
      .send({ ...invoiceBody, smeId: 'SME_another-company' });
    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json\b/);
    expect(res.body.code).toBe('SME_KEY_MISMATCH');
  });

  test('a key bound to the invoice smeId can cancel even with a different key id', async () => {
    const created = await request(app).post('/api/invoices').set(bearer(BOUND_KEY_A)).send(invoiceBody);
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const other = await request(app).post(`/api/invoices/${id}/cancel`).set(bearer(SME_OTHER)).send();
    expect(other.status).toBe(403);
    expect(other.body.code).toBe('NOT_INVOICE_OWNER');

    const sibling = await request(app).post(`/api/invoices/${id}/cancel`).set(bearer(BOUND_KEY_B)).send();
    expect(sibling.status).toBe(200);
  });
});

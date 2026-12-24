'use strict';

const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const { StrKey } = require('@stellar/stellar-sdk');
const app = require('../src/app');
const store = require('../src/data/store');
const escrowReader = require('../src/routes/escrow');
const { auditLog } = require('../src/audit/audit-log');
const contractReader = require('../src/stellar/contract-reader');
const { exactStroops, clearAllowlistCache } = require('../src/routes/invoices');

const INVESTOR_A = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 11));
const INVESTOR_B = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 12));

const CONTRACT_A = StrKey.encodeContract(Buffer.alloc(32, 5));
const CONTRACT_B = StrKey.encodeContract(Buffer.alloc(32, 6));
const CONTRACT_C = StrKey.encodeContract(Buffer.alloc(32, 7));
const token = 'integration-test-secret';
const auth = { Authorization: 'Bearer ' + token };
const base = '/api/invoices/INV_0002/escrow';
const terms = (overrides = {}) => ({
  invoice_id: 'INV_0002',
  amount: '250000000000',
  sme_address: 'GBNORTHWINDDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  yield_bps: 650,
  status: 0,
  ...overrides,
});

let read;
beforeEach(() => {
  store.reset();
  auditLog.resetForTests();
  process.env.ADMIN_API_TOKEN = token;
  read = jest.spyOn(escrowReader, 'readEscrowOnChain').mockResolvedValue({ native: terms() });
});
afterEach(() => {
  read.mockRestore();
  delete process.env.ADMIN_API_TOKEN;
});

describe('verified invoice escrow linking (#1553)', () => {
  test('success verifies the requested contract, and GET reads that same contract', async () => {
    const linked = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(linked.status).toBe(200);
    expect(linked.body.data).toMatchObject({ escrowContractId: CONTRACT_A, onChain: true });
    expect(read).toHaveBeenCalledWith(CONTRACT_A);
    const fetched = await request(app).get(base);
    expect(fetched.status).toBe(200);
    expect(fetched.body).toEqual({ contractId: CONTRACT_A, escrow: terms() });
    expect(read).toHaveBeenLastCalledWith(CONTRACT_A);
  });

  test.each([
    ['invoice_id', { invoice_id: 'INV_WRONG' }],
    ['amount', { amount: '250000000001' }],
    ['sme_address', { sme_address: 'GOTHER' }],
    ['yield_bps', { yield_bps: 700 }],
    ['status', { status: 4 }],
  ])('rejects %s mismatch', async (field, change) => {
    read.mockResolvedValue({ native: terms(change) });
    const res = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(res.status).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('ESCROW_TERMS_MISMATCH');
    expect(res.body.mismatches).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
    expect(store.get('INV_0002').onChain).toBe(false);
  });

  test('unreadable or non-escrow contracts are not linked', async () => {
    read.mockRejectedValueOnce(new Error('Contract does not exist')).mockResolvedValueOnce({ native: null });
    for (const contractId of [CONTRACT_A, CONTRACT_B]) {
      const res = await request(app).post(base).set(auth).send({ contractId });
      expect(res.status).toBe(422);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.body.code).toBe('ESCROW_NOT_FOUND');
    }
  });

  test('same contract is idempotent; different contract is ALREADY_LINKED', async () => {
    expect((await request(app).post(base).set(auth).send({ contractId: CONTRACT_A })).status).toBe(200);
    read.mockClear();
    const same = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(same.status).toBe(200);
    expect(read).not.toHaveBeenCalled();
    const different = await request(app).post(base).set(auth).send({ contractId: CONTRACT_B });
    expect(different.status).toBe(409);
    expect(different.headers['content-type']).toContain('application/problem+json');
    expect(different.body.code).toBe('ALREADY_LINKED');
  });

  test('cannot reuse contract linked to another invoice', async () => {
    store.linkEscrow(store.get('INV_0003'), CONTRACT_A);
    const res = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('CONTRACT_IN_USE');
    expect(read).not.toHaveBeenCalled();
  });

  test('invalid contract ID and missing invoice', async () => {
    const invalid = await request(app).post(base).set(auth).send({ contractId: 'CINVALID' });
    expect(invalid.status).toBe(400);
    expect(invalid.headers['content-type']).toContain('application/problem+json');
    expect(invalid.body.code).toBe('INVALID_CONTRACT_ID');
    const missing = await request(app).post('/api/invoices/missing/escrow').set(auth).send({ contractId: CONTRACT_A });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('INVOICE_NOT_FOUND');
  });

  test('missing, wrong or unset admin token rejects without simulation', async () => {
    const missing = await request(app).post(base).send({ contractId: CONTRACT_A });
    expect(missing.status).toBe(401);
    const wrong = await request(app).post(base).set('Authorization', 'Bearer wrong').send({ contractId: CONTRACT_A });
    expect(wrong.status).toBe(401);
    delete process.env.ADMIN_API_TOKEN;
    const unset = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(unset.status).toBe(503);
    expect(unset.body.code).toBe('ADMIN_TOKEN_NOT_CONFIGURED');
    expect(read).not.toHaveBeenCalled();
  });

  test('GET unlinked invoice returns NOT_LINKED', async () => {
    const res = await request(app).get(base);
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('NOT_LINKED');
  });

  test('every rejected escrow link is audited with its catalog code, including RPC failures', async () => {
    read.mockRejectedValueOnce(new Error('private RPC details'));
    const invalid = await request(app).post(base).set(auth).send({ contractId: 'CINVALID' });
    const rpc = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    read.mockResolvedValueOnce({ native: terms({ yield_bps: 700 }) });
    const mismatch = await request(app).post(base).set(auth).send({ contractId: CONTRACT_B });
    expect(invalid.status).toBe(400);
    expect(rpc.status).toBe(422);
    expect(rpc.text).not.toContain('private RPC details');
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.mismatches).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'yield_bps' })]));

    const entries = auditLog.entries().filter((entry) => entry.action === 'invoice.escrow.link');
    expect(entries.map((entry) => [entry.outcome, entry.statusCode, entry.metadata.code])).toEqual([
      ['rejected', 400, 'INVALID_CONTRACT_ID'],
      ['rejected', 422, 'ESCROW_NOT_FOUND'],
      ['rejected', 422, 'ESCROW_TERMS_MISMATCH'],
    ]);
  });

  test('newly created invoice can become onChain after verification', async () => {
    const created = await request(app).post('/api/invoices').set(authHeader()).send({
      sme: 'Fresh SME', debtor: 'Buyer', amount: 100, dueDate: '2027-01-01', yieldBps: 800,
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ escrowContractId: null, onChain: false });
    read.mockResolvedValue({ native: { invoice_id: created.body.data.id, amount: '1000000000', yield_bps: 800, status: 0 } });
    const linked = await request(app).post('/api/invoices/' + created.body.data.id + '/escrow').set(auth).send({ contractId: CONTRACT_C });
    expect(linked.status).toBe(200);
    expect(linked.body.data).toMatchObject({ escrowContractId: CONTRACT_C, onChain: true });
  });

  test('amount conversion is exact at seven decimals', async () => {
    expect(exactStroops(100)).toBe('1000000000');
    expect(exactStroops(100.0000001)).toBe('1000000001');
    expect(exactStroops(0.00000001)).toBeNull();
    const invoice = store.create({ sme: 'A', debtor: 'B', amount: 100.0000001, yieldBps: 800, smeAddress: null });
    read.mockResolvedValue({ native: { invoice_id: invoice.id, amount: '1000000000', yield_bps: 800, status: 0 } });
    const res = await request(app).post('/api/invoices/' + invoice.id + '/escrow').set(auth).send({ contractId: CONTRACT_C });
    expect(res.status).toBe(422);
    expect(res.body.mismatches).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'amount' })]));
  });

  test('OpenAPI includes routes, schemas, request body, and errors', async () => {
    const res = await request(app).get('/openapi.json');
    const paths = res.body.paths['/api/invoices/{id}/escrow'];
    expect(paths.post.requestBody.content['application/json'].schema.properties.contractId).toBeDefined();
    expect(paths.post.security).toEqual([{ adminBearer: [] }]);
    for (const status of ['200', '400', '401', '404', '409', '412', '422', '428', '503']) {
      expect(paths.post.responses[status]).toBeDefined();
    }
    for (const status of ['200', '404', '422']) { expect(paths.get.responses[status]).toBeDefined(); }
    expect(paths.post.responses['422'].content['application/problem+json']).toBeDefined();
    expect(paths.get.responses['404'].content['application/problem+json']).toBeDefined();
    expect(res.body.components.schemas).toHaveProperty('Invoice');
    expect(res.body.components.schemas).toHaveProperty('Escrow');
    expect(res.body.components.schemas).toHaveProperty('LinkError');
    expect(res.body.components.schemas.Invoice.properties).toHaveProperty('escrowContractId');
  });
});

describe('escrow allowlist gate on off-chain funding', () => {
  let sim;
  beforeEach(() => {
    store.reset();
    clearAllowlistCache();
    auditLog.resetForTests();
    delete process.env.ALLOWLIST_CHECK;
    sim = jest.spyOn(contractReader, 'simulateRead');
  });
  afterEach(() => {
    sim.mockRestore();
    delete process.env.ALLOWLIST_CHECK;
  });

  test('non-allowlisted investor gets 403 INVESTOR_NOT_ALLOWLISTED and is audited', async () => {
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    sim.mockImplementation(async (method) => (method === 'is_allowlist_active' ? true : false));

    const res = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('INVESTOR_NOT_ALLOWLISTED');
    expect(sim).toHaveBeenCalledWith('is_allowlist_active', [], expect.objectContaining({ contractId: CONTRACT_A }));
    expect(sim).toHaveBeenCalledWith('is_investor_allowlisted', expect.any(Array), expect.objectContaining({ contractId: CONTRACT_A }));
    expect(store.get('INV_0002').fundedAmount).toBe('18000');

    const entries = auditLog.query({ action: 'invoice.fund', resourceId: 'INV_0002' }).data;
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]).toMatchObject({ outcome: 'rejected', statusCode: 403 });
  });

  test('allowlisted investor succeeds and is audited', async () => {
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    sim.mockImplementation(async () => true);

    const res = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(res.status).toBe(200);
    expect(res.body.data.fundedAmount).toBe('18100');

    const entries = auditLog.query({ action: 'invoice.fund', resourceId: 'INV_0002' }).data;
    expect(entries[0]).toMatchObject({ outcome: 'success', statusCode: 200 });
    expect(entries[0].metadata).toMatchObject({ allowlistChecked: true, allowlistActive: true, allowlistEligible: true });
  });

  test('allowlist inactive on-chain allows any investor without calling is_investor_allowlisted', async () => {
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    sim.mockResolvedValue(false);

    const res = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(res.status).toBe(200);
    expect(sim).toHaveBeenCalledTimes(1);
    expect(sim).toHaveBeenCalledWith('is_allowlist_active', [], expect.objectContaining({ contractId: CONTRACT_A }));
  });

  test('RPC failure returns 503 ALLOWLIST_UNAVAILABLE unless ALLOWLIST_CHECK=off', async () => {
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    sim.mockRejectedValue(new Error('RPC down'));

    const failRes = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(failRes.status).toBe(503);
    expect(failRes.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(failRes.body.code).toBe('ALLOWLIST_UNAVAILABLE');

    process.env.ALLOWLIST_CHECK = 'off';
    const bypassRes = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(bypassRes.status).toBe(200);
  });

  test('off-chain-only invoices skip the allowlist check', async () => {
    const res = await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: '100', investor: INVESTOR_A });

    expect(res.status).toBe(200);
    expect(sim).not.toHaveBeenCalled();
  });

  test('results are cached per contract and investor', async () => {
    const second = store.create({ sme: 'B', debtor: 'C', amount: 1000, yieldBps: 800, dueDate: '2027-06-01', smeAddress: null });
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    store.linkEscrow(second, CONTRACT_B);
    sim.mockImplementation(async () => true);

    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader('investor')).send({ amount: '50', investor: INVESTOR_A });
    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader('investor')).send({ amount: '50', investor: INVESTOR_A });
    // Second call for same (CONTRACT_A, INVESTOR_A) hits cache: only 2 RPC calls total
    expect(sim).toHaveBeenCalledTimes(2);

    // Different investor on same contract triggers a fresh check
    await request(app).post('/api/invoices/INV_0002/fund').set(authHeader('investor')).send({ amount: '50', investor: INVESTOR_B });
    expect(sim).toHaveBeenCalledTimes(4);

    // Same investor on different contract triggers a fresh check
    await request(app).post('/api/invoices/' + second.id + '/fund').set(authHeader('investor')).send({ amount: '50', investor: INVESTOR_A });
    expect(sim).toHaveBeenCalledTimes(6);
  });

  test('quote endpoint reports eligibility when investor query param is provided', async () => {
    store.linkEscrow(store.get('INV_0002'), CONTRACT_A);
    sim.mockImplementation(async (method) => (method === 'is_allowlist_active' ? true : false));

    const res = await request(app)
      .get('/api/invoices/INV_0002/quote')
      .query({ amount: '100', investor: INVESTOR_A });

    expect(res.status).toBe(200);
    expect(res.body.eligibility).toEqual({
      checked: true,
      active: true,
      allowlisted: false,
      eligible: false,
    });
  });

  test('OpenAPI documents 403 and 503 on fund and eligibility on quote', async () => {
    const res = await request(app).get('/openapi.json');
    const fundResponses = res.body.paths['/api/invoices/{id}/fund'].post.responses;
    expect(fundResponses['403']).toBeDefined();
    expect(fundResponses['503']).toBeDefined();
    const quoteParams = res.body.paths['/api/invoices/{id}/quote'].get.parameters;
    expect(quoteParams.some((p) => p.name === 'investor')).toBe(true);
  });
});

describe('on-chain escrow state check on settle and cancel (#1799)', () => {
  beforeEach(() => {
    store.reset();
    auditLog.resetForTests();
    process.env.ADMIN_API_TOKEN = token;
    delete process.env.ALLOWLIST_CHECK;
    read.mockResolvedValue({ native: escrowRecord() });
  });
  afterEach(() => {
    delete process.env.ADMIN_API_TOKEN;
    delete process.env.ALLOWLIST_CHECK;
  });

  /** A complete raw `get_escrow` record that `decodeEscrow` accepts. */
  function escrowRecord(overrides = {}) {
    return {
      invoice_id: 'INV_0002',
      admin: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
      sme_address: 'GBNORTHWINDDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      amount: '250000000000',
      funding_target: '250000000000',
      funded_amount: '0',
      yield_bps: 650,
      maturity: 1800132005,
      status: 0,
      ...overrides,
    };
  }

  /** Fund INV_0002 to its face value so it reaches `funded` status. */
  async function fundToFunded() {
    await request(app)
      .post('/api/invoices/INV_0002/fund')
      .set(authHeader('investor'))
      .send({ amount: 7000, investor: INVESTOR_A });
  }

  /** Link INV_0002 to CONTRACT_A using the default `escrowRecord()` mock (open escrow). */
  async function linkEscrow() {
    const res = await request(app).post(base).set(auth).send({ contractId: CONTRACT_A });
    expect(res.status).toBe(200);
  }

  /** Set the on-chain escrow status code (0 open, 1 funded, 2 settled, 4 cancelled). */
  function escrowStatus(code, fundedAmount = '0') {
    read.mockResolvedValue({ native: escrowRecord({ status: code, funded_amount: fundedAmount }) });
  }

  test('unlinked invoice settles normally without any on-chain read', async () => {
    await fundToFunded();
    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('settled');
    expect(read).not.toHaveBeenCalled();
  });

  test('unlinked invoice cancels normally without any on-chain read', async () => {
    await fundToFunded();
    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('cancelled');
    expect(read).not.toHaveBeenCalled();
  });

  test('settling a linked invoice whose escrow is still funded returns 409 ESCROW_STATE_MISMATCH', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(1); // funded on-chain

    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('ESCROW_STATE_MISMATCH');
    expect(res.body.escrowStatus).toBe('funded');
    expect(store.get('INV_0002').status).toBe('funded');
  });

  test('settling after on-chain settlement succeeds', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(2); // settled on-chain

    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('settled');
  });

  test('force with reason succeeds and is audited with the on-chain status', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(1); // still funded on-chain, bypassed by force

    const res = await request(app)
      .post('/api/invoices/INV_0002/settle')
      .set(authHeader())
      .send({ force: true, reason: 'chain settlement delayed, investor needs funds' });
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('settled');

    const entries = auditLog.entries().filter((e) => e.action === 'invoice.settle' && e.resourceId === 'INV_0002');
    const success = entries.find((e) => e.outcome === 'success');
    expect(success).toBeDefined();
    expect(success.metadata).toMatchObject({ force: true, reason: 'chain settlement delayed, investor needs funds', escrowStatus: 'funded' });
  });

  test('force without a reason is rejected', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(1);

    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader()).send({ force: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ESCROW_STATE_MISMATCH');
    expect(store.get('INV_0002').status).toBe('funded');
  });

  test('cancelling a linked invoice whose escrow is funded returns 409 ESCROW_STATE_MISMATCH', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(1, '1000000000'); // funded on-chain with funds

    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ESCROW_STATE_MISMATCH');
    expect(store.get('INV_0002').status).toBe('funded');
  });

  test('cancelling when the escrow is open with zero funded amount succeeds', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(0, '0'); // open and unfunded on-chain

    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('cancelled');
  });

  test('cancelling when the escrow is already cancelled on-chain succeeds', async () => {
    await fundToFunded();
    await linkEscrow();
    escrowStatus(4, '0'); // cancelled on-chain

    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(200);
    expect(store.get('INV_0002').status).toBe('cancelled');
  });

  test('RPC failure on settle returns 503 ESCROW_READ_FAILED', async () => {
    await fundToFunded();
    await linkEscrow();
    read.mockRejectedValueOnce(new Error('RPC down'));

    const res = await request(app).post('/api/invoices/INV_0002/settle').set(authHeader());
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
    expect(store.get('INV_0002').status).toBe('funded');
  });

  test('RPC failure on cancel returns 503 ESCROW_READ_FAILED', async () => {
    await fundToFunded();
    await linkEscrow();
    read.mockRejectedValueOnce(new Error('RPC down'));

    const res = await request(app).post('/api/invoices/INV_0002/cancel').set(authHeader());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
    expect(store.get('INV_0002').status).toBe('funded');
  });

  test('OpenAPI documents 409 and 503 on settle and cancel', async () => {
    const res = await request(app).get('/openapi.json');
    const settle = res.body.paths['/api/invoices/{id}/settle'].post;
    const cancel = res.body.paths['/api/invoices/{id}/cancel'].post;
    expect(settle.responses['409']).toBeDefined();
    expect(settle.responses['503']).toBeDefined();
    expect(cancel.responses['409']).toBeDefined();
    expect(cancel.responses['503']).toBeDefined();
    expect(settle.requestBody).toBeDefined();
    expect(cancel.requestBody).toBeDefined();
  });
});

describe('on-chain escrow verification on settle and cancel (#1799)', () => {
  const fullEscrow = (overrides = {}) => ({
    invoice_id: 'INV_0001',
    admin: 'GADMINXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    sme_address: 'GBNORTHWINDDEMOADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    amount: '1000000000',
    funding_target: '1000000000',
    funded_amount: '1000000000',
    yield_bps: 650,
    maturity: 1893456000,
    status: 1,
    ...overrides,
  });

  function fundedLinkedInvoice() {
    const inv = store.create({ sme: 'SME', debtor: 'Buyer', amount: 100, yieldBps: 650, smeAddress: null });
    store.fund(inv, '100.0000000', 'GINVESTORXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX');
    store.linkEscrow(inv, CONTRACT_A);
    return store.get(inv.id);
  }

  test('settling a linked invoice whose escrow is still funded returns 409 ESCROW_STATE_MISMATCH', async () => {
    const inv = fundedLinkedInvoice();
    read.mockResolvedValue({ native: fullEscrow({ invoice_id: inv.id, status: 1 }) });
    const res = await request(app).post(`/api/invoices/${inv.id}/settle`).set(authHeader('admin')).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ESCROW_STATE_MISMATCH');
    expect(res.body.onChainStatus).toBe('funded');
    expect(store.get(inv.id).status).toBe('funded');
  });

  test('settling a linked invoice succeeds after on-chain settlement', async () => {
    const inv = fundedLinkedInvoice();
    read.mockResolvedValue({ native: fullEscrow({ invoice_id: inv.id, status: 2 }) });
    const res = await request(app).post(`/api/invoices/${inv.id}/settle`).set(authHeader('admin')).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('settled');
  });

  test('admin force override with reason succeeds on mismatch', async () => {
    const inv = fundedLinkedInvoice();
    read.mockResolvedValue({ native: fullEscrow({ invoice_id: inv.id, status: 1 }) });
    const res = await request(app)
      .post(`/api/invoices/${inv.id}/settle`)
      .set(authHeader('admin'))
      .send({ force: true, reason: 'Manual treasury reconciliation confirmed' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('settled');
  });

  test('cancelling a linked invoice succeeds when escrow is open with zero funded amount and rejects when funded', async () => {
    const inv = fundedLinkedInvoice();
    read.mockResolvedValueOnce({ native: fullEscrow({ invoice_id: inv.id, status: 1, funded_amount: '50000000' }) });
    const blocked = await request(app).post(`/api/invoices/${inv.id}/cancel`).set(authHeader('admin')).send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('ESCROW_STATE_MISMATCH');

    read.mockResolvedValueOnce({ native: fullEscrow({ invoice_id: inv.id, status: 0, funded_amount: '0' }) });
    const allowed = await request(app).post(`/api/invoices/${inv.id}/cancel`).set(authHeader('admin')).send({});
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.status).toBe('cancelled');
  });

  test('unlinked invoice keeps existing settle behavior without RPC read', async () => {
    const inv = store.create({ sme: 'SME', debtor: 'Buyer', amount: 100, yieldBps: 650, smeAddress: null });
    store.fund(inv, '100.0000000', 'GINVESTORXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX');
    read.mockClear();
    const res = await request(app).post(`/api/invoices/${inv.id}/settle`).set(authHeader('admin')).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('settled');
    expect(read).not.toHaveBeenCalled();
  });

  test('RPC failure returns 503 ESCROW_READ_FAILED', async () => {
    const inv = fundedLinkedInvoice();
    read.mockRejectedValueOnce(new Error('Soroban RPC timeout'));
    const res = await request(app).post(`/api/invoices/${inv.id}/settle`).set(authHeader('admin')).send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
    expect(store.get(inv.id).status).toBe('funded');
  });
});

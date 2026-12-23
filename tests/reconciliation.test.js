'use strict';

const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const { Address, Keypair, rpc, StrKey, xdr } = require('@stellar/stellar-sdk');
const app = require('../src/app');
const store = require('../src/data/store');
const contributions = require('../src/data/contributions');
const { reconcileInvoice, reconcileInvestors, toStroops } = require('../src/services/reconciliation');
const { DEPLOY_SNAPSHOT } = require('../src/routes/escrow');
const contractReader = require('../src/stellar/contract-reader');
const config = require('../src/config');
const logger = require('../src/logger');
const reconciliationRoute = require('../src/routes/reconciliation');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal invoice that is in_sync with DEPLOY_SNAPSHOT. */
function syncedInvoice() {
  return {
    id: 'INV_0001',
    smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
    amount: 100,        // 100 XLM = 1 000 000 000 stroops
    fundedAmount: 0,
    yieldBps: 800,
    dueDate: '2027-01-17',  // 2027-01-17 maps to unix 1800172800; DEPLOY_SNAPSHOT maturity 1800132005 is ~11 h diff (< 1 day)
    status: 'open',
    onChain: true,
    _resolvedContractId: config.contractId,
  };
}

// ---------------------------------------------------------------------------
// Pure-function unit tests
// ---------------------------------------------------------------------------

describe('reconcileInvoice — pure function', () => {

  test('in_sync: seed INV_0001 vs DEPLOY_SNAPSHOT', () => {
    // Acceptance criterion: proves unit conversion (100 XLM ↔ "1000000000" stroops).
    const result = reconcileInvoice(syncedInvoice(), DEPLOY_SNAPSHOT);
    expect(result.status).toBe('in_sync');
    expect(result.mismatches).toHaveLength(0);
  });

  test('amount drift: off-chain 200 XLM ≠ on-chain 1 000 000 000 stroops', () => {
    const inv = { ...syncedInvoice(), amount: 200 };
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'amount');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
    expect(m.offChain).toBe(toStroops(200).toString());
    expect(m.onChain).toBe('1000000000');
  });

  test('fundedAmount drift: off-chain fund call not reflected on-chain', () => {
    // Exact scenario from the issue: POST /fund increments off-chain fundedAmount
    // but on-chain funded_amount stays 0.
    const inv = { ...syncedInvoice(), fundedAmount: 10 }; // 10 XLM funded off-chain
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'fundedAmount');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
    expect(m.offChain).toBe(toStroops(10).toString()); // 100000000
    expect(m.onChain).toBe('0');
  });

  test('status 3 (withdrawn) is compatible with off-chain "funded"', () => {
    const inv = { ...syncedInvoice(), status: 'funded' };
    const escrow = { ...DEPLOY_SNAPSHOT, status: 3 };
    const result = reconcileInvoice(inv, escrow);
    // status 3 maps to compatible with "funded" — should NOT produce a mismatch
    const statusMismatch = result.mismatches.find((x) => x.field === 'status');
    expect(statusMismatch).toBeUndefined();
  });

  test('status mismatch: off-chain "open" vs on-chain 1 (funded)', () => {
    const inv = { ...syncedInvoice(), status: 'open' };
    const escrow = { ...DEPLOY_SNAPSHOT, status: 1 };
    const result = reconcileInvoice(inv, escrow);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'status');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
    expect(m.offChain).toBe('open');
    expect(m.onChain).toBe(1);
  });

  test('smeAddress mismatch is critical', () => {
    const inv = { ...syncedInvoice(), smeAddress: 'GDIFFERENTADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' };
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'smeAddress');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
  });

  test('maturity within ±1 day tolerance: no mismatch', () => {
    // DEPLOY_SNAPSHOT.maturity = 1800132005 → ~2027-01-15T22:40:05Z
    // dueDate '2027-01-16' → within 24 h
    const inv = { ...syncedInvoice(), dueDate: '2027-01-16' };
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    const m = result.mismatches.find((x) => x.field === 'dueDate');
    expect(m).toBeUndefined();
  });

  test('maturity outside ±1 day tolerance: warning mismatch', () => {
    // dueDate '2027-02-01' is clearly > 1 day from maturity
    const inv = { ...syncedInvoice(), dueDate: '2027-02-01' };
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'dueDate');
    expect(m).toBeDefined();
    expect(m.severity).toBe('warning');
  });

  test('invoice_id mismatch is critical', () => {
    const inv = { ...syncedInvoice(), id: 'INV_9999' };
    const result = reconcileInvoice(inv, DEPLOY_SNAPSHOT);
    expect(result.status).toBe('drift');
    const m = result.mismatches.find((x) => x.field === 'invoice_id');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
    expect(m.offChain).toBe('INV_9999');
    expect(m.onChain).toBe('INV_0001');
  });

  test('missing_on_chain when escrow is null', () => {
    const result = reconcileInvoice(syncedInvoice(), null);
    expect(result.status).toBe('missing_on_chain');
    expect(result.mismatches).toHaveLength(0);
  });

});

describe('reconcileInvestors — per-investor comparison', () => {
  test('detects swapped investor amounts when the invoice total still matches', async () => {
    const invoice = { ...syncedInvoice(), escrowContractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC' };
    const investorA = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    const investorB = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWHF';
    const rows = [
      { invoiceId: invoice.id, investor: investorA, amountMinor: 6000000n },
      { invoiceId: invoice.id, investor: investorA, amountMinor: 4000000n },
      { invoiceId: invoice.id, investor: investorB, amountMinor: 20000000n },
    ];
    const actualByInvestor = new Map([
      [investorA, '20000000'],
      [investorB, '10000000'],
    ]);
    const readContribution = jest.fn(async (_contractId, investor) => actualByInvestor.get(investor));

    const mismatches = await reconcileInvestors(invoice, rows, readContribution);

    expect(readContribution).toHaveBeenCalledTimes(2);
    expect(readContribution).toHaveBeenCalledWith(invoice.escrowContractId, investorA);
    expect(readContribution).toHaveBeenCalledWith(invoice.escrowContractId, investorB);
    expect(mismatches).toEqual([
      {
        field: 'investorContribution',
        investor: investorA,
        expected: '10000000',
        actual: '20000000',
        severity: 'critical',
      },
      {
        field: 'investorContribution',
        investor: investorB,
        expected: '20000000',
        actual: '10000000',
        severity: 'critical',
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// HTTP integration tests (RPC mocked via jest.mock)
// ---------------------------------------------------------------------------

// Mock readEscrowOnChain at module level so it is intercepted before any
// require() in the reconciliation route resolves the real Soroban SDK.
// The mock preserves the actual router (so app.use('/api/escrow', ...) still
// receives a function) and the DEPLOY_SNAPSHOT constant, replacing only
// readEscrowOnChain with a jest.fn().
jest.mock('../src/routes/escrow', () => {
  const actual = jest.requireActual('../src/routes/escrow');
  // actual is the Express router function with DEPLOY_SNAPSHOT and
  // readEscrowOnChain attached as own properties.
  actual.readEscrowOnChain = jest.fn();
  return actual;
});

// Import the mocked module so tests can configure return values.
const escrowRoute = require('../src/routes/escrow');

describe('GET /api/reconciliation', () => {
  let investorRead;

  beforeEach(() => {
    store.reset();
    // Default: return the deploy snapshot (in-sync).
    escrowRoute.readEscrowOnChain.mockResolvedValue({ native: { ...DEPLOY_SNAPSHOT }, latestLedger: 123456 });
    investorRead = jest.spyOn(contractReader, 'simulateRead').mockResolvedValue('0');
  });

  afterEach(() => {
    jest.clearAllMocks();
    investorRead.mockRestore();
  });

  test('fund INV_0001 off-chain then GET /api/reconciliation/INV_0001 reports fundedAmount drift', async () => {
    // Fund off-chain only.
    await request(app).post('/api/invoices/INV_0001/fund').set(authHeader()).send({ amount: 10, investor: 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC' });

    // RPC still returns funded_amount: "0" (deploy snapshot).
    escrowRoute.readEscrowOnChain.mockResolvedValue({ native: { ...DEPLOY_SNAPSHOT }, latestLedger: 123456 });

    const res = await request(app).get('/api/reconciliation/INV_0001');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('drift');
    const m = res.body.mismatches.find((x) => x.field === 'fundedAmount');
    expect(m).toBeDefined();
    expect(m.severity).toBe('critical');
    expect(m.onChain).toBe('0');
  });

  test('RPC failure → invoice reported as error, overall endpoint still 200', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    escrowRoute.readEscrowOnChain.mockRejectedValue(new Error('simulated RPC timeout'));

    const res = await request(app).get('/api/reconciliation');
    expect(res.status).toBe(200);
    expect(res.body.summary).toBeDefined();
    expect(res.body.results.length).toBeGreaterThan(0);
    const errResult = res.body.results.find((r) => r.status === 'error');
    expect(errResult).toBeDefined();
    expect(errResult.code).toBe('RPC_ERROR');
    expect(errResult.detail).toBe('RPC_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('simulated RPC timeout');
    errorSpy.mockRestore();
  });

  describe('RPC failure handling', () => {
    const RAW_MESSAGE = 'connect ECONNREFUSED 10.0.0.7:8000 (secret-rpc.internal)';
    let errorSpy;

    beforeEach(() => {
      errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    test('GET /api/reconciliation result never contains the raw RPC message', async () => {
      escrowRoute.readEscrowOnChain.mockRejectedValue(new Error(RAW_MESSAGE));

      const res = await request(app).get('/api/reconciliation');
      expect(res.status).toBe(200);
      const errResult = res.body.results.find((r) => r.status === 'error');
      expect(errResult).toBeDefined();
      expect(errResult.code).toBe('RPC_ERROR');
      expect(errResult.detail).toBe('RPC_ERROR');
      expect(JSON.stringify(res.body)).not.toContain(RAW_MESSAGE);
      expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    });

    test('GET /api/reconciliation/:invoiceId result never contains the raw RPC message', async () => {
      escrowRoute.readEscrowOnChain.mockRejectedValue(new Error(RAW_MESSAGE));

      const res = await request(app).get('/api/reconciliation/INV_0001');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('error');
      expect(res.body.code).toBe('RPC_ERROR');
      expect(res.body.detail).toBe('RPC_ERROR');
      expect(JSON.stringify(res.body)).not.toContain(RAW_MESSAGE);
    });

    test('the raw RPC error is logged through the structured logger', async () => {
      const rawError = new Error(RAW_MESSAGE);
      escrowRoute.readEscrowOnChain.mockRejectedValue(rawError);

      await request(app).get('/api/reconciliation/INV_0001');

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [message, meta] = errorSpy.mock.calls[0];
      expect(message).toBe('Reconciliation escrow read failed');
      expect(meta.err).toBe(rawError);
      expect(meta.code).toBe('RPC_ERROR');
      expect(meta.contractId).toBe(store.get('INV_0001').escrowContractId || config.contractId);
    });

    test('RPC timeout from readEscrowOnChain is reported as RPC_TIMEOUT', async () => {
      escrowRoute.readEscrowOnChain.mockRejectedValue(new Error('RPC timeout'));

      const res = await request(app).get('/api/reconciliation/INV_0001');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('error');
      expect(res.body.detail).toBe('RPC_TIMEOUT');
      expect(errorSpy.mock.calls[0][1].code).toBe('RPC_TIMEOUT');
    });

    test.each([
      ['TIMEOUT code', Object.assign(new Error('upstream slow'), { code: 'TIMEOUT' })],
      ['TimeoutError name', Object.assign(new Error('aborted'), { name: 'TimeoutError' })],
    ])('%s is reported as RPC_TIMEOUT', async (_label, err) => {
      escrowRoute.readEscrowOnChain.mockRejectedValue(err);

      const res = await request(app).get('/api/reconciliation');
      const errResult = res.body.results.find((r) => r.status === 'error');
      expect(errResult.detail).toBe('RPC_TIMEOUT');
      expect(JSON.stringify(res.body)).not.toContain(err.message);
    });

    test('non-Error rejection is reported as RPC_ERROR', async () => {
      escrowRoute.readEscrowOnChain.mockRejectedValue('socket hang up');

      const res = await request(app).get('/api/reconciliation/INV_0001');
      expect(res.body.detail).toBe('RPC_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('socket hang up');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  test('seed INV_0001 vs DEPLOY_SNAPSHOT is in_sync (proves unit conversion)', async () => {
    escrowRoute.readEscrowOnChain.mockResolvedValue({ native: { ...DEPLOY_SNAPSHOT }, latestLedger: 123456 });

    const res = await request(app).get('/api/reconciliation/INV_0001');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('in_sync');
    expect(res.body.mismatches).toHaveLength(0);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledWith(store.get('INV_0001').escrowContractId);
    expect(investorRead).not.toHaveBeenCalled();
  });

  test('investors=true reports expected and actual stroops against the invoice contract', async () => {
    const investor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11)).publicKey();
    contributions.record({ invoiceId: 'INV_0001', investor, amountMinor: 10000000n });
    investorRead.mockResolvedValue('9000000');

    const res = await request(app).get('/api/reconciliation/INV_0001?investors=true');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('drift');
    expect(res.body.mismatches).toContainEqual({
      field: 'investorContribution',
      investor,
      expected: '10000000',
      actual: '9000000',
      severity: 'critical',
    });
    expect(investorRead).toHaveBeenCalledWith(
      'get_contribution',
      [expect.anything()],
      { contractId: store.get('INV_0001').escrowContractId, timeoutMs: 5000 },
    );
    expect(Address.fromScVal(investorRead.mock.calls[0][1][0]).toString()).toBe(investor);
  });

  test('scheduled reconciliation bounds concurrent investor reads to four', async () => {
    for (let i = 1; i <= 8; i++) {
      const investor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, i + 20)).publicKey();
      contributions.record({ invoiceId: 'INV_0001', investor, amountMinor: 1n });
    }

    let activeReads = 0;
    let maxActiveReads = 0;
    investorRead.mockImplementation(async () => {
      activeReads++;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeReads--;
      return '0';
    });

    const res = await request(app).get('/api/reconciliation');

    expect(res.status).toBe(200);
    expect(investorRead).toHaveBeenCalledTimes(8);
    expect(maxActiveReads).toBeGreaterThan(1);
    expect(maxActiveReads).toBeLessThanOrEqual(4);
    expect(res.body.results[0].status).toBe('drift');
    expect(res.body.results[0].mismatches).toHaveLength(8);
  });

  test('passes each invoice contract id and calls once for invoices sharing a contract', async () => {
    const sharedContract = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC';
    store.get('INV_0001').escrowContractId = sharedContract;
    store.get('INV_0002').escrowContractId = sharedContract;
    escrowRoute.readEscrowOnChain.mockResolvedValue({
      native: { ...DEPLOY_SNAPSHOT },
      latestLedger: 123456,
    });

    const res = await request(app).get('/api/reconciliation');
    expect(res.status).toBe(200);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledTimes(1);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledWith(sharedContract);
  });

  test('fetches each invoice contract independently', async () => {
    const contractA = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1';
    const contractB = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2';
    store.get('INV_0001').escrowContractId = contractA;
    store.get('INV_0002').escrowContractId = contractB;
    escrowRoute.readEscrowOnChain.mockImplementation(async (contractId) => ({
      native: { ...DEPLOY_SNAPSHOT },
      latestLedger: contractId === contractA ? 111 : 222,
    }));

    const res = await request(app).get('/api/reconciliation');
    expect(res.status).toBe(200);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledTimes(2);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledWith(contractA);
    expect(escrowRoute.readEscrowOnChain).toHaveBeenCalledWith(contractB);
  });

  test('GET /api/reconciliation/INV_0002 → 409 problem+json NOT_ON_CHAIN (onChain: false)', async () => {
    const res = await request(app).get('/api/reconciliation/INV_0002');
    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body.code).toBe('NOT_ON_CHAIN');
    expect(res.body.status).toBe(409);
    expect(res.body.type).toMatch(/\/errors\/NOT_ON_CHAIN$/);
    expect(res.body.instance).toBe('/api/reconciliation/INV_0002');
    expect(escrowRoute.readEscrowOnChain).not.toHaveBeenCalled();
  });

  test('GET /api/reconciliation/UNKNOWN → 404 problem+json INVOICE_NOT_FOUND', async () => {
    const res = await request(app).get('/api/reconciliation/UNKNOWN');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body.code).toBe('INVOICE_NOT_FOUND');
    expect(res.body.status).toBe(404);
    expect(res.body.type).toMatch(/\/errors\/INVOICE_NOT_FOUND$/);
    expect(res.body.instance).toBe('/api/reconciliation/UNKNOWN');
  });

  test('GET /api/reconciliation returns summary with expected shape', async () => {
    escrowRoute.readEscrowOnChain.mockResolvedValue({ native: { ...DEPLOY_SNAPSHOT }, latestLedger: 123456 });

    const res = await request(app).get('/api/reconciliation');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('checkedAt');
    expect(res.body).toHaveProperty('summary');
    expect(res.body).toHaveProperty('results');
    const s = res.body.summary;
    expect(typeof s.inSync).toBe('number');
    expect(typeof s.drift).toBe('number');
    expect(typeof s.missing).toBe('number');
    expect(typeof s.error).toBe('number');
    // Only INV_0001 is onChain: true in seed data.
    expect(res.body.results).toHaveLength(1);
  });

});

describe('GET /api/reconciliation/latest', () => {
  const ADMIN_TOKEN = 'reconciliation-latest-admin-token';
  let originalAdminToken;

  beforeEach(() => {
    originalAdminToken = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    reconciliationRoute.resetLatestReport();
  });

  afterEach(() => {
    reconciliationRoute.resetLatestReport();
    if (originalAdminToken === undefined) {
      delete process.env.ADMIN_API_TOKEN;
    } else {
      process.env.ADMIN_API_TOKEN = originalAdminToken;
    }
  });

  test('returns 404 problem+json RECONCILIATION_REPORT_NOT_FOUND when no report is cached', async () => {
    const res = await request(app)
      .get('/api/reconciliation/latest')
      .set({ Authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body.code).toBe('RECONCILIATION_REPORT_NOT_FOUND');
    expect(res.body.status).toBe(404);
    expect(res.body.type).toMatch(/\/errors\/RECONCILIATION_REPORT_NOT_FOUND$/);
    expect(res.body.instance).toBe('/api/reconciliation/latest');
  });
});

// ---------------------------------------------------------------------------
// OpenAPI schema assertions
// ---------------------------------------------------------------------------

describe('GET /openapi.json — reconciliation paths and schemas', () => {

  test('new reconciliation paths are present', async () => {
    const res = await request(app).get('/openapi.json');
    expect(res.status).toBe(200);
    const paths = Object.keys(res.body.paths);
    expect(paths).toContain('/api/reconciliation');
    expect(paths).toContain('/api/reconciliation/{invoiceId}');
  });

  describe('contract reader contract selection', () => {
    test('simulateRead uses the supplied contractId', async () => {
      const contractId = StrKey.encodeContract(Buffer.alloc(32, 99));
      const simulate = jest.spyOn(rpc.Server.prototype, 'simulateTransaction').mockImplementation(async (transaction) => {
        const contractAddress = transaction.operations[0].func._value.contractAddress().value();
        expect(StrKey.encodeContract(contractAddress)).toBe(contractId);
        return { result: { retval: xdr.ScVal.scvVoid() } };
      });

      try {
        await expect(contractReader.simulateRead('get_contribution', [], { contractId })).resolves.toBeNull();
      } finally {
        simulate.mockRestore();
      }
    });
  });

  test('/api/reconciliation has 200 response with ReconciliationReport schema', async () => {
    const res = await request(app).get('/openapi.json');
    const op = res.body.paths['/api/reconciliation'].get;
    expect(op).toBeDefined();
    const schema = op.responses['200'].content['application/json'].schema;
    expect(schema.properties).toHaveProperty('checkedAt');
    expect(schema.properties).toHaveProperty('summary');
    expect(schema.properties).toHaveProperty('results');
  });

  test('/api/reconciliation/{invoiceId} has 200, 404, and 409 responses', async () => {
    const res = await request(app).get('/openapi.json');
    const op = res.body.paths['/api/reconciliation/{invoiceId}'].get;
    expect(op).toBeDefined();
    expect(op.responses).toHaveProperty('200');
    expect(op.responses).toHaveProperty('404');
    expect(op.responses).toHaveProperty('409');
  });

  test('reconciliation 404/409 responses are documented as problem+json', async () => {
    const res = await request(app).get('/openapi.json');
    const byId = res.body.paths['/api/reconciliation/{invoiceId}'].get.responses;
    const latest = res.body.paths['/api/reconciliation/latest'].get.responses;
    for (const response of [byId['404'], byId['409'], latest['404']]) {
      expect(response.content).toHaveProperty('application/problem+json');
      expect(response.content).not.toHaveProperty('application/json');
      expect(response.content['application/problem+json'].schema.$ref).toBe('#/components/schemas/Problem');
    }
    expect(byId['404'].description).toContain('INVOICE_NOT_FOUND');
    expect(byId['409'].description).toContain('NOT_ON_CHAIN');
    expect(latest['404'].description).toContain('RECONCILIATION_REPORT_NOT_FOUND');
  });

  test('ReconciliationResult.detail documents only short RPC codes', async () => {
    const res = await request(app).get('/openapi.json');
    const schema = res.body.paths['/api/reconciliation/{invoiceId}'].get.responses['200'].content['application/json'].schema;
    expect(schema.properties.detail.enum).toEqual(['RPC_TIMEOUT', 'RPC_ERROR']);
  });

  test('ReconciliationResult schema includes mismatches array with severity enum', async () => {
    const res = await request(app).get('/openapi.json');
    const op = res.body.paths['/api/reconciliation/{invoiceId}'].get;
    const schema = op.responses['200'].content['application/json'].schema;
    expect(schema.properties).toHaveProperty('mismatches');
    const mismatchItem = schema.properties.mismatches.items;
    expect(mismatchItem.properties.severity.enum).toEqual(expect.arrayContaining(['critical', 'warning']));
  });

  test('Reconciliation tag is present', async () => {
    const res = await request(app).get('/openapi.json');
    const tagNames = res.body.tags.map((t) => t.name);
    expect(tagNames).toContain('Reconciliation');
  });

});

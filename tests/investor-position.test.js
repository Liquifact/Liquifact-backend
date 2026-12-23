'use strict';

const request = require('supertest');
const { Address, Keypair, StrKey, xdr, nativeToScVal } = require('@stellar/stellar-sdk');
const app = require('../src/app');
const reader = require('../src/stellar/contract-reader');
const escrowRouter = require('../src/routes/escrow');
const config = require('../src/config');
const { setRpcServer, resetRpcServer } = require('../src/stellar/rpc');

const investor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const url = '/api/escrow/investors/' + investor;
const methods = [
  'get_contribution', 'get_claimable_payout', 'is_investor_claimed',
  'get_investor_yield_bps', 'get_investor_claim_not_before',
  'is_allowlist_active', 'is_investor_allowlisted',
];
const answers = {
  get_contribution: '1000000000',
  get_claimable_payout: '1050000000',
  is_investor_claimed: false,
  get_investor_yield_bps: '800',
  get_investor_claim_not_before: '0',
  is_allowlist_active: true,
  is_investor_allowlisted: false,
};

let server;
let answerMethod;

function methodFromTransaction(tx) {
  const invocation = tx.operations[0].func.invokeContract();
  return {
    method: invocation.functionName().toString('utf8'),
    args: invocation.args(),
  };
}

function encodeAnswer(value) {
  if (value instanceof xdr.ScVal) return value;
  if (typeof value === 'boolean') return nativeToScVal(value, { type: 'bool' });
  return nativeToScVal(BigInt(value), { type: 'i128' });
}

beforeEach(() => {
  escrowRouter.clearPositionCache();
  answerMethod = async (method) => answers[method];
  server = {
    simulateTransaction: jest.fn(async (tx) => {
      const { method, args } = methodFromTransaction(tx);
      return { result: { retval: encodeAnswer(await answerMethod(method, args, tx)) } };
    }),
    getLatestLedger: jest.fn().mockResolvedValue({ sequence: 5274165 }),
  };
  setRpcServer(server);
});

afterEach(() => {
  resetRpcServer();
});

test('returns a decoded position and sends all reads through the injected shared client', async () => {
  const res = await request(app).get(url);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    investor, contractId: config.contractId,
    contribution: '1000000000', contributionDecimal: '100',
    claimablePayout: '1050000000', claimablePayoutDecimal: '105',
    claimed: false, effectiveYieldBps: 800,
    claimNotBefore: 0, claimNotBeforeIso: null,
    allowlist: { active: true, allowlisted: false, eligible: false },
    latestLedger: 5274165,
  });
  const calls = server.simulateTransaction.mock.calls.map(([tx]) => methodFromTransaction(tx));
  expect(calls.map(({ method }) => method)).toEqual(methods);
  for (const { method, args } of calls) {
    if (method === 'is_allowlist_active') {
      expect(args).toEqual([]);
    } else {
      expect(args).toHaveLength(1);
      expect(args[0]).toBeInstanceOf(xdr.ScVal);
      expect(Address.fromScVal(args[0]).toString()).toBe(investor);
    }
  }
  expect(server.getLatestLedger).toHaveBeenCalledTimes(1);
});

test('allowlist inactive makes any investor eligible; date becomes ISO', async () => {
  answerMethod = async (method) => {
    if (method === 'is_allowlist_active') return false;
    if (method === 'get_investor_claim_not_before') return '1700000000';
    return answers[method];
  };
  const res = await request(app).get(url);
  expect(res.body.allowlist).toEqual({ active: false, allowlisted: false, eligible: true });
  expect(res.body.claimNotBeforeIso).toBe(new Date(1700000000 * 1000).toISOString());
});

test.each(['invalid', StrKey.encodeMed25519PublicKey(Buffer.concat([Buffer.alloc(32, 3), Buffer.alloc(8)]))])(
  'rejects invalid or muxed address: %s', async (address) => {
    const res = await request(app).get('/api/escrow/investors/' + address);
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('INVALID_INVESTOR_ADDRESS');
    expect(server.simulateTransaction).not.toHaveBeenCalled();
  },
);

test.each(methods)('fails atomically when %s simulation fails', async (failureMethod) => {
  answerMethod = async (method) => {
    if (method === failureMethod) throw new Error('private upstream detail');
    return answers[method];
  };
  const res = await request(app).get(url);
  expect(res.status).toBe(502);
  expect(res.headers['content-type']).toContain('application/problem+json');
  expect(res.body.code).toBe('ESCROW_READ_FAILED');
  expect(res.body.method).toBe(failureMethod);
  expect(JSON.stringify(res.body)).not.toContain('private upstream detail');
});

test('returns 502 for latest-ledger lookup errors as problem+json', async () => {
  server.getLatestLedger.mockRejectedValue(new Error('private RPC error'));
  const res = await request(app).get(url);
  expect(res.status).toBe(502);
  expect(res.headers['content-type']).toContain('application/problem+json');
  expect(res.body.code).toBe('ESCROW_READ_FAILED');
  expect(res.body.method).toBe('latestLedger');
  expect(JSON.stringify(res.body)).not.toContain('private RPC error');
});

test('ten concurrent requests share one set of reads (single-flight)', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  simulate.mockImplementation(async (method) => {
    await gate;
    return answers[method];
  });
  ledger.mockImplementation(async () => {
    await gate;
    return 5274165;
  });
  const requests = Array.from({ length: 10 }, () => request(app).get(url));
  const responsePromises = requests.map((req) =>
    new Promise((resolve) => req.end((err, res) => resolve(res))),
  );
  // Wait for the first handler to register the single fan-out (7 simulate calls),
  // then give the remaining handlers a tick to join as coalesced waiters.
  for (let i = 0; i < 200 && simulate.mock.calls.length < 7; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 100));
  expect(simulate).toHaveBeenCalledTimes(7);
  expect(ledger).toHaveBeenCalledTimes(1);
  release();
  const responses = await Promise.all(responsePromises);
  const caches = responses.map((r) => r.headers['x-cache']);
  expect(caches.filter((c) => c === 'miss')).toHaveLength(1);
  expect(caches.filter((c) => c === 'coalesced')).toHaveLength(9);
  for (const res of responses) {
    expect(res.status).toBe(200);
    expect(res.body.contribution).toBe('1000000000');
  }
});

test('failed read is shared by waiters and not cached', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  simulate.mockImplementation(async (method) => {
    await gate;
    if (method === 'get_contribution') { throw new Error('private upstream detail'); }
    return answers[method];
  });
  ledger.mockImplementation(async () => {
    await gate;
    return 5274165;
  });
  const requests = Array.from({ length: 5 }, () => request(app).get(url));
  const responsePromises = requests.map((req) =>
    new Promise((resolve) => req.end((err, res) => resolve(res))),
  );
  for (let i = 0; i < 200 && simulate.mock.calls.length < 7; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 100));
  expect(simulate).toHaveBeenCalledTimes(7);
  release();
  const responses = await Promise.all(responsePromises);
  for (const res of responses) {
    expect(res.status).toBe(502);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
    expect(res.body.method).toBe('get_contribution');
    expect(JSON.stringify(res.body)).not.toContain('private upstream detail');
  }
  // Not cached: a subsequent request retries the read instead of serving the failure.
  const res = await request(app).get(url);
  expect(res.status).toBe(502);
  expect(res.body.method).toBe('get_contribution');
  expect(simulate).toHaveBeenCalledTimes(14);
});

test('caches repeated requests for five seconds without re-simulating', async () => {
  const first = await request(app).get(url);
  expect(first.status).toBe(200);
  expect(first.headers['x-cache']).toBe('miss');
  const second = await request(app).get(url);
  expect(second.status).toBe(200);
  expect(second.headers['x-cache']).toBe('hit');
  expect(server.simulateTransaction).toHaveBeenCalledTimes(7);
  expect(server.getLatestLedger).toHaveBeenCalledTimes(1);
});

test('GET /openapi.json includes endpoint and InvestorPosition schema', async () => {
  const res = await request(app).get('/openapi.json');
  expect(res.status).toBe(200);
  const endpoint = res.body.paths['/api/escrow/investors/{address}'].get;
  expect(endpoint.parameters[0].required).toBe(true);
  for (const status of ['200', '400', '502']) { expect(endpoint.responses[status]).toBeDefined(); }
  expect(endpoint.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/InvestorPosition');
  expect(res.body.components.schemas.InvestorPosition.properties.allowlist.properties.eligible.type).toBe('boolean');
});

test('simulation reader clears its timeout and uses the configured source account', async () => {
  const source = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
  const previousSource = config.simulationSourceAccount;
  config.simulationSourceAccount = source;
  server.simulateTransaction.mockResolvedValue({ result: { retval: nativeToScVal(1n, { type: 'i128' }) } });
  jest.useFakeTimers();
  try {
    const result = await reader.simulateRead('get_contribution', [], { timeoutMs: 1000 });
    expect(result).toBe('1');
    const [tx] = server.simulateTransaction.mock.calls[0];
    const sourceKey = tx.toEnvelope().v1().tx().sourceAccount().ed25519();
    expect(StrKey.encodeEd25519PublicKey(sourceKey)).toBe(source);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    config.simulationSourceAccount = previousSource;
    jest.useRealTimers();
  }
});

test('simulation reader enforces its per-read timeout through the injected client', async () => {
  server.simulateTransaction.mockImplementation(() => new Promise(() => {}));
  await expect(reader.simulateRead('get_contribution', [], { timeoutMs: 10 })).rejects.toThrow('RPC timeout');
});

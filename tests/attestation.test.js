'use strict';

/**
 * Tests for attestation endpoints:
 *   GET  /api/escrow/attestations
 *   POST /api/escrow/attestations/verify
 *
 * All Soroban RPC calls are intercepted so no real network access is required.
 * Fixtures use xdr.ScVal.scvBytes(Buffer) as directed by the issue spec.
 */

const request = require('supertest');
const crypto = require('crypto');
const { xdr, scValToNative, Keypair, StrKey } = require('@stellar/stellar-sdk');

// Mutating routes require an API key (issue #1534). Configure a single admin
// key before the app (and its config) is loaded (the app require is below, once
// the SDK mock is in place).
const ADMIN_KEY = 'lf_test_admin_key';
process.env.API_KEYS = `test-admin:admin:${crypto.createHash('sha256').update(ADMIN_KEY).digest('hex')}`;

/** Authenticated POST helper (mutating routes require an API key). */
const authedPost = (url) => request(app).post(url).set('authorization', `Bearer ${ADMIN_KEY}`);

// ---------------------------------------------------------------------------
// Shared RPC client fixture. Tests inject one fake client through the same
// seam used by all production Soroban reads.
// ---------------------------------------------------------------------------

global.__simResponder = null;
const server = {
  simulateTransaction: jest.fn((tx) => {
    if (!global.__simResponder) {
      throw new Error('no mock sim responder configured');
    }
    return global.__simResponder(tx);
  }),
};

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/**
 * Builds an ScVal (Option<BytesN<32>>) from a 64-char hex string or null.
 *
 * @param {string|null} hex
 * @returns {import('@stellar/stellar-sdk').xdr.ScVal}
 */
function makeOptionalHashScVal(hex) {
  if (hex === null) {
    return xdr.ScVal.scvVoid();
  }
  return xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
}

/**
 * Builds an ScVal (Vec<AttestationDigest>) from an array of { digest, revoked }.
 *
 * Each struct is encoded as an scvMap with keys 'digest' (scvBytes) and
 * 'revoked' (scvBool), which is what scValToNative will decode to a plain
 * object with .digest (Buffer) and .revoked (boolean).
 *
 * @param {{ digest: string, revoked: boolean }[]} entries
 * @returns {import('@stellar/stellar-sdk').xdr.ScVal}
 */
function makeDigestVecScVal(entries) {
  const items = entries.map((e) =>
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('digest'),
        val: xdr.ScVal.scvBytes(Buffer.from(e.digest, 'hex')),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('revoked'),
        val: xdr.ScVal.scvBool(e.revoked),
      }),
    ]),
  );
  return xdr.ScVal.scvVec(items);
}

/**
 * Wires up global.__simResponder so that:
 *   get_primary_attestation_hash → primaryHex (or null via scvVoid)
 *   get_attestation_digests      → paginated slice of logEntries
 *
 * @param {string|null} primaryHex
 * @param {{ digest: string, revoked: boolean }[]} logEntries full log
 */
function setMockResponder(primaryHex, logEntries) {
  global.__simResponder = (tx) => {
    const op = tx.operations[0];
    // Access the InvokeContractArgs via the HostFunction XDR union
    const ic = op.func.invokeContract();
    const methodName = ic.functionName().toString('utf8');

    if (methodName === 'get_primary_attestation_hash') {
      return { result: { retval: makeOptionalHashScVal(primaryHex) } };
    }

    if (methodName === 'get_attestation_digests') {
      const args = ic.args();
      const start = Number(scValToNative(args[0]));
      const limit = Number(scValToNative(args[1]));
      const page = logEntries.slice(start, start + limit);
      return { result: { retval: makeDigestVecScVal(page) } };
    }

    throw new Error(`unexpected contract call: ${methodName}`);
  };
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const PRIMARY_DIGEST       = 'a'.repeat(64);
const LOG_DIGEST_0         = 'b'.repeat(64);
const LOG_DIGEST_1         = 'c'.repeat(64);
const LOG_DIGEST_2_REVOKED = 'd'.repeat(64);
const UNKNOWN_DIGEST       = 'e'.repeat(64);

/** Standard 3-entry log: two normal entries, one revoked. */
const THREE_ENTRY_LOG = [
  { digest: LOG_DIGEST_0,         revoked: false },
  { digest: LOG_DIGEST_1,         revoked: false },
  { digest: LOG_DIGEST_2_REVOKED, revoked: true  },
];

/** 25-entry log for pagination tests (two pages: 20 + 5). */
const TWENTY_FIVE_ENTRY_LOG = Array.from({ length: 25 }, (_, i) => ({
  digest: Buffer.alloc(32, i + 1).toString('hex'),
  revoked: false,
}));

// ---------------------------------------------------------------------------
// Load app AFTER mocks are configured so require() picks up the mock SDK
// ---------------------------------------------------------------------------

const app = require('../src/app');
const {
  clearCache,
  _cache,
  _CACHE_MAX_ENTRIES,
} = require('../src/routes/attestation');
const { setRpcServer, resetRpcServer } = require('../src/stellar/rpc');
const config = require('../src/config');

beforeEach(() => {
  clearCache();
  global.__simResponder = null;
  server.simulateTransaction.mockClear();
  setRpcServer(server);
});

afterEach(() => {
  resetRpcServer();
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// Convenience wrapper
// ---------------------------------------------------------------------------

async function verifyDigest(sha256) {
  return authedPost('/api/escrow/attestations/verify')
    .set('content-type', 'application/json')
    .send({ sha256 });
}

// ===========================================================================
// GET /api/escrow/attestations
// ===========================================================================

describe('GET /api/escrow/attestations', () => {
  test('returns primary hash and 3-entry log', async () => {
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    const res = await request(app).get('/api/escrow/attestations');
    expect(res.status).toBe(200);
    expect(res.body.primary).toBe(PRIMARY_DIGEST);
    expect(res.body.log).toHaveLength(3);
    expect(res.body.log[0]).toMatchObject({ index: 0, digest: LOG_DIGEST_0,         revoked: false });
    expect(res.body.log[1]).toMatchObject({ index: 1, digest: LOG_DIGEST_1,         revoked: false });
    expect(res.body.log[2]).toMatchObject({ index: 2, digest: LOG_DIGEST_2_REVOKED, revoked: true  });
    // 3 entries < 20 → no next page
    expect(res.body.nextCursor).toBeNull();
  });

  test('handles null primary hash', async () => {
    setMockResponder(null, THREE_ENTRY_LOG);
    const res = await request(app).get('/api/escrow/attestations');
    expect(res.status).toBe(200);
    expect(res.body.primary).toBeNull();
  });

  test('pagination: first page of 25-entry log (limit=20)', async () => {
    setMockResponder(null, TWENTY_FIVE_ENTRY_LOG);
    const res = await request(app).get('/api/escrow/attestations?cursor=0&limit=20');
    expect(res.status).toBe(200);
    expect(res.body.log).toHaveLength(20);
    expect(res.body.log[0].index).toBe(0);
    expect(res.body.log[19].index).toBe(19);
    expect(res.body.nextCursor).toBe(20);
  });

  test('pagination: second page of 25-entry log (cursor=20)', async () => {
    setMockResponder(null, TWENTY_FIVE_ENTRY_LOG);
    const res = await request(app).get('/api/escrow/attestations?cursor=20&limit=20');
    expect(res.status).toBe(200);
    expect(res.body.log).toHaveLength(5);
    expect(res.body.log[0].index).toBe(20);
    expect(res.body.log[4].index).toBe(24);
    expect(res.body.nextCursor).toBeNull();
  });

  test('returns 400 for invalid cursor', async () => {
    const res = await request(app).get('/api/escrow/attestations?cursor=-1');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CURSOR');
  });

  test.each(['5abc', '1.5', '', ' 1', '0x10'])(
    'returns 400 INVALID_CURSOR for cursor=%p',
    async (cursor) => {
      const res = await request(app).get(`/api/escrow/attestations?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_CURSOR');
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    },
  );

  test.each(['3.9', '5abc', '0', ''])(
    'returns 400 INVALID_LIMIT for limit=%p',
    async (limit) => {
      const res = await request(app).get(`/api/escrow/attestations?limit=${encodeURIComponent(limit)}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_LIMIT');
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    },
  );

  test('returns 502 on RPC failure', async () => {
    global.__simResponder = () => { throw new Error('network error'); };
    const res = await request(app).get('/api/escrow/attestations');
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
  });
});

// ===========================================================================
// Attestation cache bounds
// ===========================================================================

describe('attestation cache', () => {
  test('never exceeds the cap after many distinct cursors and evicts oldest first', async () => {
    setMockResponder(null, []);
    const count = _CACHE_MAX_ENTRIES + 5;
    for (let cursor = 0; cursor < count; cursor++) {
      const res = await request(app).get(`/api/escrow/attestations?cursor=${cursor}&limit=20`);
      expect(res.status).toBe(200);
    }
    expect(_CACHE_MAX_ENTRIES).toBe(500);
    expect(_cache.size).toBeLessThanOrEqual(_CACHE_MAX_ENTRIES);
    expect(_cache.has('log:0:20')).toBe(false);
    expect(_cache.has(`log:${count - 1}:20`)).toBe(true);
  }, 30000);

  test('drops expired entries on write', async () => {
    setMockResponder(null, []);
    _cache.set('stale', { value: [], ts: Date.now() - 20_000 });
    const res = await request(app).get('/api/escrow/attestations?cursor=0&limit=20');
    expect(res.status).toBe(200);
    expect(_cache.has('stale')).toBe(false);
  });
});

// ===========================================================================
// POST /api/escrow/attestations/verify — JSON digest
// ===========================================================================

describe('POST /api/escrow/attestations/verify (JSON)', () => {
  beforeEach(() => setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG));

  test('primary match: verified=true', async () => {
    const res = await verifyDigest(PRIMARY_DIGEST);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sha256: PRIMARY_DIGEST,
      match: 'primary',
      revoked: false,
      verified: true,
    });
    expect(res.body.index).toBeUndefined();
  });

  test('log match (non-revoked): verified=true', async () => {
    const res = await verifyDigest(LOG_DIGEST_1);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sha256: LOG_DIGEST_1,
      match: 'log',
      index: 1,
      revoked: false,
      verified: true,
    });
  });

  test('log match (revoked): verified=false', async () => {
    const res = await verifyDigest(LOG_DIGEST_2_REVOKED);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sha256: LOG_DIGEST_2_REVOKED,
      match: 'log',
      index: 2,
      revoked: true,
      verified: false,
    });
  });

  test('no match: verified=false', async () => {
    const res = await verifyDigest(UNKNOWN_DIGEST);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sha256: UNKNOWN_DIGEST,
      match: 'none',
      revoked: false,
      verified: false,
    });
  });

  test('null primary is not matched against', async () => {
    clearCache();
    setMockResponder(null, []);
    const res = await verifyDigest('a'.repeat(64));
    expect(res.status).toBe(200);
    expect(res.body.match).toBe('none');
  });
});

// ===========================================================================
// POST /api/escrow/attestations/verify — input validation
// ===========================================================================

describe('POST /api/escrow/attestations/verify — validation', () => {
  test('400 when sha256 field is missing', async () => {
    const res = await authedPost('/api/escrow/attestations/verify')
      .set('content-type', 'application/json')
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_DIGEST');
  });

  test('400 when sha256 is too short', async () => {
    const res = await verifyDigest('abc123');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_DIGEST');
  });

  test('400 when sha256 contains non-hex characters', async () => {
    const res = await verifyDigest('z'.repeat(64));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_DIGEST');
  });

  test('400 when sha256 is 65 chars (wrong length)', async () => {
    const res = await verifyDigest('a'.repeat(65));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_DIGEST');
  });

  test('digest is normalised to lowercase before matching', async () => {
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    // Send uppercase letters — should still match the lowercase primary
    const res = await verifyDigest(PRIMARY_DIGEST.toUpperCase());
    expect(res.status).toBe(200);
    expect(res.body.sha256).toBe(PRIMARY_DIGEST.toLowerCase());
    expect(res.body.match).toBe('primary');
  });
});

// ===========================================================================
// POST /api/escrow/attestations/verify — file upload
// ===========================================================================

describe('POST /api/escrow/attestations/verify (multipart file upload)', () => {
  const crypto = require('crypto');
  const KNOWN_CONTENT = 'hello attestation world';
  const KNOWN_SHA256 = crypto.createHash('sha256').update(KNOWN_CONTENT).digest('hex');

  test('file upload: primary match when hash equals primary digest', async () => {
    setMockResponder(KNOWN_SHA256, []);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', Buffer.from(KNOWN_CONTENT), 'invoice.pdf');
    expect(res.status).toBe(200);
    expect(res.body.sha256).toBe(KNOWN_SHA256);
    expect(res.body.match).toBe('primary');
    expect(res.body.verified).toBe(true);
  });

  test('file upload: log match', async () => {
    setMockResponder(null, [{ digest: KNOWN_SHA256, revoked: false }]);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', Buffer.from(KNOWN_CONTENT), 'invoice.pdf');
    expect(res.status).toBe(200);
    expect(res.body.match).toBe('log');
    expect(res.body.revoked).toBe(false);
    expect(res.body.verified).toBe(true);
  });

  test('file upload: no match', async () => {
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', Buffer.from('completely different content'), 'other.pdf');
    expect(res.status).toBe(200);
    expect(res.body.match).toBe('none');
  });

  test('413 when file exceeds 5 MiB', async () => {
    // 5 MiB + 1 byte
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0x41);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', oversized, 'big.pdf');
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('FILE_TOO_LARGE');
  });

  test('a file of exactly 5 MiB is accepted (limit is inclusive)', async () => {
    const exact = Buffer.alloc(5 * 1024 * 1024, 0x42);
    const exactSha = crypto.createHash('sha256').update(exact).digest('hex');
    setMockResponder(exactSha, []);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', exact, 'exact.pdf');
    expect(res.status).toBe(200);
    expect(res.body.sha256).toBe(exactSha);
    expect(res.body.match).toBe('primary');
  });

  test('400 NO_FILE when multipart body has no file field', async () => {
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    // multipart/form-data with only a text field — multer parses it, but no
    // file is present, so the endpoint must answer NO_FILE.
    const res = await authedPost('/api/escrow/attestations/verify')
      .field('note', 'no file here');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NO_FILE');
  });

  test('400 UPLOAD_ERROR when a second file field is supplied', async () => {
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', Buffer.from(KNOWN_CONTENT), 'invoice.pdf')
      .attach('extra', Buffer.from(KNOWN_CONTENT), 'extra.pdf');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('UPLOAD_ERROR');
  });

  test('hashes exact uploaded bytes (binary content incl. CRLF-like sequences)', async () => {
    const binary = Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x25, 0x2d, 0x2d, 0x00, 0x41]);
    const binarySha = crypto.createHash('sha256').update(binary).digest('hex');
    setMockResponder(binarySha, []);
    const res = await authedPost('/api/escrow/attestations/verify')
      .attach('file', binary, 'blob.bin');
    expect(res.status).toBe(200);
    expect(res.body.sha256).toBe(binarySha);
    expect(res.body.match).toBe('primary');
  });
});

// ===========================================================================
// Upload parser hygiene (issue #1744): the multipart path must not depend on
// formidable, which is only a transitive dev dependency of supertest.
// ===========================================================================

describe('POST /api/escrow/attestations/verify — parser hygiene', () => {
  const fs = require('fs');
  const path = require('path');

  test('src/ contains no formidable reference', () => {
    const srcDir = path.join(__dirname, '..', 'src');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.js')) { continue; }
        if (fs.readFileSync(full, 'utf8').includes('formidable')) { offenders.push(full); }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });

  test('multer is declared as a production dependency', () => {
    const pkg = require('../package.json');
    expect(pkg.dependencies.multer).toBeDefined();
    expect(pkg.dependencies.formidable).toBeUndefined();
  });
});

// ===========================================================================
// RPC failure during verify
// ===========================================================================

describe('POST /api/escrow/attestations/verify — RPC failure', () => {
  test('502 on RPC failure during verify', async () => {
    global.__simResponder = () => { throw new Error('rpc down'); };
    const res = await verifyDigest('a'.repeat(64));
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('ESCROW_READ_FAILED');
  });
});

// ===========================================================================
// OpenAPI document includes new routes
// ===========================================================================

describe('shared RPC simulation setup', () => {
  test('uses the configured source account and clears its timeout after success', async () => {
    const previousSource = config.simulationSourceAccount;
    const configuredSource = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
    config.simulationSourceAccount = configuredSource;
    setMockResponder(PRIMARY_DIGEST, THREE_ENTRY_LOG);
    jest.useFakeTimers();

    try {
      const { _simulateCall } = require('../src/routes/attestation');
      await _simulateCall('get_primary_attestation_hash');

      expect(jest.getTimerCount()).toBe(0);
      const tx = server.simulateTransaction.mock.calls[0][0];
      const sourceKey = tx.toEnvelope().v1().tx().sourceAccount().ed25519();
      expect(StrKey.encodeEd25519PublicKey(sourceKey)).toBe(configuredSource);
    } finally {
      config.simulationSourceAccount = previousSource;
      jest.useRealTimers();
    }
  });
});

describe('OpenAPI document', () => {
  test('GET /openapi.json includes /api/escrow/attestations paths and schemas', async () => {
    const res = await request(app).get('/openapi.json');
    expect(res.status).toBe(200);

    const paths = Object.keys(res.body.paths);
    expect(paths).toContain('/api/escrow/attestations');
    expect(paths).toContain('/api/escrow/attestations/verify');

    // GET /api/escrow/attestations — response and error codes
    const getOp = res.body.paths['/api/escrow/attestations'].get;
    expect(getOp).toBeDefined();
    expect(getOp.responses['200']).toBeDefined();
    expect(getOp.responses['400']).toBeDefined();
    expect(getOp.responses['502']).toBeDefined();

    // POST /api/escrow/attestations/verify — request body content types
    const postOp = res.body.paths['/api/escrow/attestations/verify'].post;
    expect(postOp).toBeDefined();
    expect(postOp.requestBody.content['application/json']).toBeDefined();
    expect(postOp.requestBody.content['multipart/form-data']).toBeDefined();
    // Response codes
    expect(postOp.responses['200']).toBeDefined();
    expect(postOp.responses['400']).toBeDefined();
    expect(postOp.responses['413']).toBeDefined();
    expect(postOp.responses['502']).toBeDefined();
  });
});

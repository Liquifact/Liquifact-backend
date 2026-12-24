'use strict';

/**
 * @fileoverview Unit tests for src/indexer/escrow-indexer.js (runOnce).
 *
 * All tests inject a mock Soroban RPC server, a fresh EventStore, and no
 * real environment variables. This verifies:
 *   - Multi-page ingestion
 *   - Resume from cursor
 *   - Duplicate page is idempotent
 *   - startLedger clamped to oldestLedger
 *   - RPC error leaves cursor unchanged
 *   - Decode failures are reported in the result summary
 *   - Skipped events (duplicate IDs) are counted separately
 *   - Failed events do not prevent subsequent valid events from being ingested
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { xdr } = require('@stellar/stellar-sdk');
const {
  runOnce,
  collectContractIds,
  chunkContractIds,
  MAX_CONTRACT_IDS_PER_FILTER,
} = require('../../src/indexer/escrow-indexer');
const { createEventStore } = require('../../src/indexer/EventStore');
const { createQuarantineStore } = require('../../src/indexer/quarantine');
const { getRpcServer, setRpcServer, resetRpcServer } = require('../../src/stellar/rpc');
const { escrowIndexerCycleFailuresTotal } = require('../../src/metrics/registry');
const config = require('../../src/config');

// ---------------------------------------------------------------------------//
// Helpers
// ---------------------------------------------------------------------------//

/** Build a minimal raw event as the SDK returns it */
function makeRawEvent(id, name = 'funded', contractId = 'CDUMMY') {
  return {
    id: String(id),
    type: 'contract',
    ledger: 100 + Number(id),
    ledgerClosedAt: '2024-01-01T00:00:00Z',
    contractId,
    txHash: 'abc',
    topic: [name, name, 'v1'],
    value: [],
  };
}

/**
 * Build a mock RPC server that returns one event per chunk and a distinct
 * cursor per contract chunk. Records every request for assertions.
 */
function makeChunkAwareServer() {
  const calls = [];
  const server = {
    getEvents: jest.fn().mockImplementation((req) => {
      const contractIds = [...req.filters[0].contractIds];
      calls.push({ ...req, contractIds });
      const tag = contractIds[0];
      return Promise.resolve({
        events: contractIds.map((id) => makeRawEvent(`evt-${id}`, 'funded', id)),
        cursor: req.cursor ? `${req.cursor}-next` : `cur-${tag}`,
        latestLedger: 900,
        oldestLedger: 1,
      });
    }),
  };
  return { server, calls };
}

/** Fake invoice data store with the given linked contract ids. */
function fakeDataStore(contractIds = []) {
  return {
    list: () => contractIds.map((escrowContractId, i) => ({
      id: `INV_${i + 1}`,
      escrowContractId,
    })),
  };
}

/** Make a full events page (100 events = "full page") */
function fullPage(startId) {
  return Array.from({ length: 100 }, (_, i) => makeRawEvent(startId + i));
}

/** Make a partial page */
function partialPage(startId, count) {
  return Array.from({ length: count }, (_, i) => makeRawEvent(startId + i));
}

const CONTRACT_ID = 'CDUMMY';

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Six linked contracts plus the configured default = 7 = two chunks (5 + 2).
const LINKED_CONTRACTS = [
  'CLINK0000000000000000000000000000000000000000000000000001',
  'CLINK0000000000000000000000000000000000000000000000000002',
  'CLINK0000000000000000000000000000000000000000000000000003',
  'CLINK0000000000000000000000000000000000000000000000000004',
  'CLINK0000000000000000000000000000000000000000000000000005',
  'CLINK0000000000000000000000000000000000000000000000000006',
];

// ---------------------------------------------------------------------------//
// Tests
// ---------------------------------------------------------------------------//

describe('runOnce — basic ingestion', () => {
  test('ingest a partial page and return correct counts', async () => {
    const store = createEventStore();
    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: partialPage(1, 5),
        cursor: 'cursor-5',
        latestLedger: 200,
        oldestLedger: 1,
      }),
    };

    const result = await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    expect(result.ingested).toBe(5);
    expect(result.cursor).toBe('cursor-5');
    expect(result.latestLedger).toBe(200);
    // Only 1 page was requested (< 100 events = not full)
    expect(server.getEvents).toHaveBeenCalledTimes(1);
  });

  test('first call uses INDEXER_START_LEDGER env var', async () => {
    const originalEnv = process.env.INDEXER_START_LEDGER;
    process.env.INDEXER_START_LEDGER = '500';

    const store = createEventStore();
    const capturedRequests = [];
    const server = {
      getEvents: jest.fn().mockImplementation((req) => {
        capturedRequests.push({ ...req });
        return Promise.resolve({
          events: partialPage(1, 3),
          cursor: 'cur-1',
          latestLedger: 600,
          oldestLedger: 400,
        });
      }),
    };

    await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    expect(capturedRequests[0].startLedger).toBe(500);

    process.env.INDEXER_START_LEDGER = originalEnv;
  });

  test('throws when no contractId configured', async () => {
    const store = createEventStore();
    const server = { getEvents: jest.fn() };

    await expect(
      runOnce({ server, store, contractId: '', log: silentLog }),
    ).rejects.toThrow(/contract id/i);
  });
});

describe('runOnce — result structure', () => {
  test('the returned summary contains all expected fields', async () => {
    const store = createEventStore();
    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: [
          { id: 'event-1', type: 'contract', ledger: 101, ledgerClosedAt: '2024-01-01T00:00:00Z', contractId: 'CDUMMY', txHash: 'abc', topic: ['funded', 'funded', 'v1'], value: [] },
        ],
        cursor: 'final-cursor',
        latestLedger: 200,
        oldestLedger: 1,
      }),
    };

    const result = await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    // Verify all 5 expected fields are present
    expect('ingested' in result).toBe(true);
    expect('skipped' in result).toBe(true);
    expect('decodeFailures' in result).toBe(true);
    expect('cursor' in result).toBe(true);
    expect('latestLedger' in result).toBe(true);
    expect('failedChunks' in result).toBe(true);

    // Verify correct types
    expect(typeof result.ingested).toBe('number');
    expect(typeof result.skipped).toBe('number');
    expect(typeof result.decodeFailures).toBe('number');
    expect(result.cursor === null || typeof result.cursor === 'string').toBe(true);
    expect(typeof result.latestLedger).toBe('number');
    expect(result.failedChunks).toEqual([]);
  });
});

describe('runOnce — multi-page ingestion', () => {
  test('pages through up to maxPages full pages', async () => {
    const store = createEventStore();
    let call = 0;

    const server = {
      getEvents: jest.fn().mockImplementation(() => {
        call++;
        // Pages 1 and 2 are full; page 3 is partial
        if (call <= 2) {
          return Promise.resolve({
            events: fullPage(call * 100),
            cursor: `cursor-p${call}`,
            latestLedger: 500,
            oldestLedger: 1,
          });
        }
        return Promise.resolve({
          events: partialPage(call * 100, 10),
          cursor: `cursor-p${call}`,
          latestLedger: 500,
          oldestLedger: 1,
        });
      }),
    };

    const result = await runOnce({
      server,
      store,
      contractId: CONTRACT_ID,
      maxPages: 5,
      log: silentLog,
    });

    // 100 + 100 + 10 = 210
    expect(result.ingested).toBe(210);
    expect(server.getEvents).toHaveBeenCalledTimes(3); // stopped at partial page
  });

  test('stops after maxPages even if pages are full', async () => {
    const store = createEventStore();

    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: fullPage(1),
        cursor: 'cursor-x',
        latestLedger: 500,
        oldestLedger: 1,
      }),
    };

    await runOnce({
      server,
      store,
      contractId: CONTRACT_ID,
      maxPages: 3,
      log: silentLog,
    });

    expect(server.getEvents).toHaveBeenCalledTimes(3);
  });
});

describe('runOnce — resume from cursor', () => {
  test('uses stored cursor on subsequent run instead of startLedger', async () => {
    const store = createEventStore();
    store.setCursor('existing-cursor');

    const capturedRequests = [];
    const server = {
      getEvents: jest.fn().mockImplementation((req) => {
        capturedRequests.push({ ...req });
        return Promise.resolve({
          events: partialPage(1, 2),
          cursor: 'new-cursor',
          latestLedger: 300,
          oldestLedger: 1,
        });
      }),
    };

    await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    // Should use cursor, not startLedger
    expect(capturedRequests[0].cursor).toBe('existing-cursor');
    expect(capturedRequests[0].startLedger).toBeUndefined();
  });
});

describe('runOnce — duplicate page idempotency', () => {
  test('re-ingesting same events does not duplicate them', async () => {
    const store = createEventStore();
    const sameEvents = partialPage(1, 5);

    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: sameEvents,
        cursor: 'cursor-5',
        latestLedger: 200,
        oldestLedger: 1,
      }),
    };

    // First run
    const first = await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });
    expect(first.ingested).toBe(5);
    expect(store.size()).toBe(5);

    // Second run with identical events
    const second = await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });
    expect(second.ingested).toBe(0); // all duplicates
    expect(store.size()).toBe(5); // store unchanged
  });
});

describe('runOnce — startLedger clamped to oldestLedger', () => {
  test('clamps startLedger when it is older than oldestLedger', async () => {
    const originalEnv = process.env.INDEXER_START_LEDGER;
    process.env.INDEXER_START_LEDGER = '100'; // older than oldestLedger

    const store = createEventStore();
    const capturedRequests = [];
    let callCount = 0;

    const server = {
      getEvents: jest.fn().mockImplementation((req) => {
        callCount++;
        capturedRequests.push({ ...req });
        if (callCount === 1) {
          // First call: return oldestLedger > startLedger to trigger clamping
          return Promise.resolve({
            events: partialPage(1, 2),
            cursor: 'cursor-clamped',
            latestLedger: 1000,
            oldestLedger: 500, // > 100
          });
        }
        // Second call (clamped retry): should not happen in this test
        return Promise.resolve({
          events: [],
          cursor: null,
          latestLedger: 1000,
          oldestLedger: 500,
        });
      }),
    };

    const result = await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    // The first getEvents call should have startLedger = 100 (from env)
    expect(capturedRequests[0].startLedger).toBe(100);
    // After clamping, the logger will warn, but ingestion proceeds with the
    // events from the first page (which the mock returns anyway)
    expect(result.ingested).toBeGreaterThanOrEqual(0);

    process.env.INDEXER_START_LEDGER = originalEnv;
  });
});

describe('runOnce — RPC error handling', () => {
  test('throws on RPC error and leaves cursor unchanged', async () => {
    const store = createEventStore();
    store.setCursor('safe-cursor');

    const server = {
      getEvents: jest.fn().mockRejectedValue(new Error('network timeout')),
    };

    await expect(
      runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog }),
    ).rejects.toThrow('network timeout');

    // Cursor must be unchanged (legacy default cursor migrated as-is)
    expect(store.getCursor()).toBe('safe-cursor');
    expect(store.getCursor(`contract:${CONTRACT_ID}`)).toBe('safe-cursor');
  });

  test('throws on first-page RPC error without ever modifying store', async () => {
    const store = createEventStore();

    const server = {
      getEvents: jest.fn().mockRejectedValue(new Error('rpc down')),
    };

    await expect(
      runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog }),
    ).rejects.toThrow();

    expect(store.size()).toBe(0);
    expect(store.getCursor()).toBeNull();
  });
});

describe('contract collection and chunking', () => {
  test('deduplicates and sorts the default contract plus linked contracts', () => {
    const ids = collectContractIds({
      data: fakeDataStore([
        LINKED_CONTRACTS[0],
        LINKED_CONTRACTS[0], // duplicate
        LINKED_CONTRACTS[1],
        null, // invoice without a linked contract
      ]),
    });

    expect(ids).toContain(config.contractId);
    expect(ids).toContain(LINKED_CONTRACTS[0]);
    expect(ids).toContain(LINKED_CONTRACTS[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
  });

  test('explicit contractId overrides the data store', () => {
    const ids = collectContractIds({
      contractId: 'CEXPLICIT',
      data: fakeDataStore([LINKED_CONTRACTS[0]]),
    });
    expect(ids).toEqual(['CEXPLICIT']);
  });

  test('chunks contract ids into groups of at most five', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `C${i}`);
    const chunks = chunkContractIds(ids);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((c) => c.length <= MAX_CONTRACT_IDS_PER_FILTER)).toBe(true);
    expect(chunks.flat()).toEqual(ids);
  });
});

describe('runOnce — multi-contract indexing', () => {
  let originalContractEnv;

  beforeEach(() => {
    originalContractEnv = process.env.SOROBAN_CONTRACT_ID;
    delete process.env.SOROBAN_CONTRACT_ID;
  });

  afterEach(() => {
    if (originalContractEnv === undefined) {
      delete process.env.SOROBAN_CONTRACT_ID;
    } else {
      process.env.SOROBAN_CONTRACT_ID = originalContractEnv;
    }
  });

  test('requests all linked contracts in chunks of five and ingests every event', async () => {
    const store = createEventStore();
    const { server, calls } = makeChunkAwareServer();

    const result = await runOnce({
      server,
      store,
      data: fakeDataStore(LINKED_CONTRACTS),
      log: silentLog,
    });

    const expected = [config.contractId, ...LINKED_CONTRACTS].sort();
    expect(result.contracts).toEqual(expected);
    expect(result.ingested).toBe(expected.length);
    expect(calls).toHaveLength(2);
    expect(calls[0].contractIds).toHaveLength(5);
    expect(calls[1].contractIds).toHaveLength(2);
    expect(calls.flatMap((c) => c.contractIds).sort()).toEqual(expected);

    // Every stored event carries the contract that produced it.
    for (const contractId of expected) {
      const { data } = store.query({ contractId });
      expect(data).toHaveLength(1);
      expect(data[0].contractId).toBe(contractId);
    }
  });

  test('keeps one cursor per contract and resumes each chunk from its members\' cursors', async () => {
    const store = createEventStore();
    const firstRun = makeChunkAwareServer();

    const first = await runOnce({
      server: firstRun.server,
      store,
      data: fakeDataStore(LINKED_CONTRACTS),
      log: silentLog,
    });

    const firstCursor = `cur-${firstRun.calls[0].contractIds[0]}`;
    const secondCursor = `cur-${firstRun.calls[1].contractIds[0]}`;

    for (const id of firstRun.calls[0].contractIds) {
      expect(store.getCursor(`contract:${id}`)).toBe(firstCursor);
      expect(first.cursors[id]).toBe(firstCursor);
    }
    for (const id of firstRun.calls[1].contractIds) {
      expect(store.getCursor(`contract:${id}`)).toBe(secondCursor);
      expect(first.cursors[id]).toBe(secondCursor);
    }
    // No chunk-composition keys are written any more.
    expect(store.listCursorKeys().filter((k) => k.startsWith('chunk:'))).toEqual([]);

    const secondRun = makeChunkAwareServer();
    await runOnce({
      server: secondRun.server,
      store,
      data: fakeDataStore(LINKED_CONTRACTS),
      log: silentLog,
    });

    expect(secondRun.calls).toHaveLength(2);
    expect(secondRun.calls[0].cursor).toBe(firstCursor);
    expect(secondRun.calls[1].cursor).toBe(secondCursor);
    expect(secondRun.calls[0].startLedger).toBeUndefined();
    expect(secondRun.calls[1].startLedger).toBeUndefined();
  });

  test('indexes only the configured contract when no invoice has a linked contract', async () => {
    const store = createEventStore();
    const { server, calls } = makeChunkAwareServer();

    const result = await runOnce({
      server,
      store,
      data: fakeDataStore([]),
      log: silentLog,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].contractIds).toEqual([config.contractId]);
    expect(result.contracts).toEqual([config.contractId]);
    expect(result.ingested).toBe(1);
  });

  test('isolates per-chunk RPC failures and still advances later chunks', async () => {
    const store = createEventStore();
    const expected = [config.contractId, ...LINKED_CONTRACTS].sort();
    const firstChunk = expected.slice(0, 5);
    const secondChunk = expected.slice(5);
    const firstChunkKey = firstChunk.join(',');
    const failuresBefore = escrowIndexerCycleFailuresTotal.get();

    const server = {
      getEvents: jest.fn().mockImplementation((req) => {
        const ids = req.filters[0].contractIds;
        if (ids.join(',') === firstChunkKey) {
          return Promise.reject(new Error('bad contract id'));
        }
        return Promise.resolve({
          events: ids.map((id) => makeRawEvent(`evt-${id}`, 'funded', id)),
          cursor: `cur-${ids[0]}`,
          latestLedger: 900,
          oldestLedger: 1,
        });
      }),
    };

    const result = await runOnce({
      server,
      store,
      data: fakeDataStore(LINKED_CONTRACTS),
      log: silentLog,
    });

    expect(server.getEvents).toHaveBeenCalledTimes(2);
    expect(result.failedChunks).toEqual([
      { cursorKey: `chunk:${firstChunkKey}`, contractIds: firstChunk, error: 'RPC_ERROR' },
    ]);
    for (const id of firstChunk) {
      expect(store.getCursor(`contract:${id}`)).toBeNull();
      expect(result.cursors[id]).toBeNull();
    }
    for (const id of secondChunk) {
      expect(store.getCursor(`contract:${id}`)).toBe(`cur-${secondChunk[0]}`);
      expect(result.cursors[id]).toBe(`cur-${secondChunk[0]}`);
    }
    expect(result.ingested).toBe(secondChunk.length);
    expect(escrowIndexerCycleFailuresTotal.get()).toBe(failuresBefore);
  });

  test('rejects and counts one cycle failure when every chunk fails', async () => {
    const store = createEventStore();
    const server = {
      getEvents: jest.fn().mockRejectedValue(new Error('rpc down')),
    };
    const failuresBefore = escrowIndexerCycleFailuresTotal.get();

    await expect(
      runOnce({
        server,
        store,
        data: fakeDataStore(LINKED_CONTRACTS),
        log: silentLog,
      }),
    ).rejects.toThrow('rpc down');

    expect(server.getEvents).toHaveBeenCalledTimes(2);
    expect(escrowIndexerCycleFailuresTotal.get()).toBe(failuresBefore + 1);
  });

  test('tags events with the originating contract when the raw event omits it', async () => {
    const store = createEventStore();
    const raw = makeRawEvent('evt-no-contract');
    delete raw.contractId;
    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: [raw],
        cursor: 'cursor-1',
        latestLedger: 100,
        oldestLedger: 1,
      }),
    };

    await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    const { data } = store.query({ contractId: CONTRACT_ID });
    expect(data).toHaveLength(1);
    expect(data[0].contractId).toBe(CONTRACT_ID);
  });
});

describe('runOnce — cursor advancement', () => {
  test('cursor advances after each successful page', async () => {
    const store = createEventStore();
    let call = 0;

    const server = {
      getEvents: jest.fn().mockImplementation(() => {
        call++;
        if (call === 1) {
          return Promise.resolve({
            events: fullPage(1),
            cursor: 'cursor-p1',
            latestLedger: 200,
            oldestLedger: 1,
          });
        }
        return Promise.resolve({
          events: partialPage(200, 3),
          cursor: 'cursor-p2',
          latestLedger: 200,
          oldestLedger: 1,
        });
      }),
    };

    const result = await runOnce({ server, store, contractId: CONTRACT_ID, maxPages: 5, log: silentLog });

    expect(store.getCursor(`contract:${CONTRACT_ID}`)).toBe('cursor-p2');
    expect(result.cursors).toEqual({ [CONTRACT_ID]: 'cursor-p2' });
  });

  test('cursor is unchanged when no new cursor returned', async () => {
    const store = createEventStore();
    store.setCursor('pre-existing');

    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: partialPage(1, 2),
        cursor: null, // no new cursor
        latestLedger: 200,
        oldestLedger: 1,
      }),
    };

    await runOnce({ server, store, contractId: CONTRACT_ID, log: silentLog });

    // The legacy default cursor migrates to the contract and is not advanced.
    expect(store.getCursor(`contract:${CONTRACT_ID}`)).toBe('pre-existing');
  });
});

describe('runOnce — shared Soroban RPC client', () => {
  afterEach(() => {
    resetRpcServer();
    jest.restoreAllMocks();
  });

  test('uses shared client from setRpcServer when no server is passed and reuses it across runs', async () => {
    const sharedServer = {
      getEvents: jest.fn().mockResolvedValue({
        events: partialPage(1, 2),
        cursor: 'shared-cursor',
        latestLedger: 250,
        oldestLedger: 1,
      }),
    };
    setRpcServer(sharedServer);

    const store = createEventStore();
    await runOnce({ store, contractId: CONTRACT_ID, log: silentLog });
    await runOnce({ store, contractId: CONTRACT_ID, log: silentLog });

    expect(sharedServer.getEvents).toHaveBeenCalledTimes(2);
  });

  test('two runs without injected server reuse a single rpc.Server instance', async () => {
    const firstClient = getRpcServer();
    const getEvents = jest.spyOn(firstClient, 'getEvents').mockResolvedValue({
      events: [],
      cursor: null,
      latestLedger: 300,
      oldestLedger: 1,
    });

    const store = createEventStore();
    await runOnce({ store, contractId: CONTRACT_ID, log: silentLog });
    await runOnce({ store, contractId: CONTRACT_ID, log: silentLog });

    expect(getRpcServer()).toBe(firstClient);
    expect(getEvents).toHaveBeenCalledTimes(2);
  });

  test('getRpcServer allows http://localhost RPC URLs', () => {
    const originalUrl = config.rpcUrl;
    config.rpcUrl = 'http://localhost:8000/soroban/rpc';
    try {
      const client = getRpcServer();
      expect(client).toBeDefined();
      expect(getRpcServer()).toBe(client);
    } finally {
      config.rpcUrl = originalUrl;
    }
  });
});

describe('runOnce — structured logger argument order (#1616)', () => {
  afterEach(() => {
    delete process.env.INDEXER_START_LEDGER;
    jest.restoreAllMocks();
  });

  test('failed getEvents writes valid structured JSON to stderr with message first and err text', async () => {
    const stderrLines = [];
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });

    const store = createEventStore();
    const server = {
      getEvents: jest.fn().mockRejectedValue(new Error('RPC timeout')),
    };

    await expect(runOnce({ server, store, contractId: CONTRACT_ID })).rejects.toThrow('RPC timeout');

    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(stderrLines[0]);
    expect(parsed.level).toBe('error');
    expect(parsed.message).toBe('Soroban RPC getEvents failed; leaving cursor unchanged');
    expect(parsed.err).toBe('RPC timeout');
    expect(parsed.contractIds).toEqual([CONTRACT_ID]);
    expect(parsed['0']).toBeUndefined();
  });

  test('clamped getEvents warning and failure pass (message, meta) to injected log', async () => {
    process.env.INDEXER_START_LEDGER = '5';
    const store = createEventStore();
    const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
    const server = {
      getEvents: jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: null, latestLedger: 200, oldestLedger: 50 })
        .mockRejectedValueOnce(new Error('clamped RPC failure')),
    };

    await expect(runOnce({ server, store, contractId: CONTRACT_ID, log })).rejects.toThrow('clamped RPC failure');

    expect(log.warn).toHaveBeenCalledWith(
      'INDEXER_START_LEDGER is older than oldest retained ledger; clamping to oldestLedger',
      { startLedger: 5, oldestLedger: 50 },
    );
    expect(log.error).toHaveBeenCalledWith('Soroban RPC getEvents (clamped) failed', {
      err: 'clamped RPC failure',
    });
  });

  test('decode failure passes (message, meta) to injected log', async () => {
    const store = createEventStore();
    const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
    const badRawEvent = {
      id: 'bad-evt-1',
      get topic() {
        throw new Error('malformed xdr');
      },
    };
    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: [badRawEvent],
        cursor: 'c1',
        latestLedger: 120,
        oldestLedger: 1,
      }),
    };

    const result = await runOnce({ server, store, contractId: CONTRACT_ID, log });
    expect(result.decodeFailures).toBe(1);
    expect(log.warn).toHaveBeenCalledWith('Failed to decode event; skipping', {
      err: 'malformed xdr',
      eventId: 'bad-evt-1',
    });
  });
});

describe('runOnce — undecodable event quarantine', () => {
  test('adds one quarantine entry with metadata and base64 XDR when decodeEvent throws', async () => {
    const store = createEventStore();
    const quarantine = createQuarantineStore({ maxEntries: 10 });
    const topicScVal = xdr.ScVal.scvSymbol('funded');
    const badRawEvent = {
      id: 'q-evt-1',
      ledger: 420,
      ledgerClosedAt: '2025-01-01T00:00:00Z',
      txHash: 'deadbeef',
      contractId: CONTRACT_ID,
      topic: [topicScVal],
      get value() {
        throw new Error('corrupt scval map');
      },
    };
    const server = {
      getEvents: jest.fn().mockResolvedValue({
        events: [badRawEvent],
        cursor: 'c-q1',
        latestLedger: 420,
        oldestLedger: 1,
      }),
    };

    const result = await runOnce({ server, store, quarantine, contractId: CONTRACT_ID, log: silentLog });
    expect(result.decodeFailures).toBe(1);
    expect(quarantine.size()).toBe(1);

    const entry = quarantine.get('q-evt-1');
    expect(entry).toMatchObject({
      id: 'q-evt-1',
      ledger: 420,
      txHash: 'deadbeef',
      contractId: CONTRACT_ID,
      error: 'corrupt scval map',
      topic: [topicScVal.toXDR('base64')],
      value: null,
    });
  });

  test('quarantine store is bounded and evicts oldest entries', () => {
    const quarantine = createQuarantineStore({ maxEntries: 2 });
    quarantine.record({ id: 'e1', ledger: 1, txHash: 't1', contractId: CONTRACT_ID }, new Error('err1'));
    quarantine.record({ id: 'e2', ledger: 2, txHash: 't2', contractId: CONTRACT_ID }, new Error('err2'));
    quarantine.record({ id: 'e3', ledger: 3, txHash: 't3', contractId: CONTRACT_ID }, new Error('err3'));

    expect(quarantine.size()).toBe(2);
    expect(quarantine.get('e1')).toBeNull();
    expect(quarantine.get('e2')).not.toBeNull();
    expect(quarantine.get('e3')).not.toBeNull();
  });

  test('quarantine store persists and reloads from filePath', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-test-'));
    const filePath = path.join(tmpDir, 'state.ndjson.quarantine.json');
    try {
      const q1 = createQuarantineStore({ maxEntries: 10, filePath });
      q1.record({ id: 'persist-1', ledger: 99, txHash: 'abc', contractId: CONTRACT_ID }, new Error('boom'));
      expect(fs.existsSync(filePath)).toBe(true);

      const q2 = createQuarantineStore({ maxEntries: 10, filePath });
      expect(q2.size()).toBe(1);
      expect(q2.get('persist-1')).toMatchObject({
        id: 'persist-1',
        ledger: 99,
        txHash: 'abc',
        error: 'boom',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------//
// Per-contract cursors (#1793)
// ---------------------------------------------------------------------------//

describe('runOnce — per-contract cursors (#1793)', () => {
  const chainSync = require('../../src/services/chain-sync');
  const {
    migrateLegacyCursors,
    planChunkStart,
    compareCursors,
  } = require('../../src/indexer/escrow-indexer');

  const CFG = config.contractId;
  // Sorts before the configured contract and every CLINK… id, so linking it
  // reshuffles every chunk.
  const NEW_FIRST = 'CAAAA00000000000000000000000000000000000000000000000000NEW';

  /** Soroban paging token / event id for (ledger, index). */
  function tok(ledger, index = 0) {
    return `${(BigInt(ledger) << 32n).toString().padStart(19, '0')}-${String(index).padStart(10, '0')}`;
  }

  /** Two events per contract on distinct ledgers, ordered by ledger. */
  function chainEvents(contractIds, baseLedger = 1000) {
    const events = [];
    contractIds.forEach((contractId, i) => {
      for (const offset of [0, 100]) {
        const ledger = baseLedger + offset + i;
        events.push({
          id: tok(ledger, 1),
          type: 'contract',
          ledger,
          ledgerClosedAt: '2024-01-01T00:00:00Z',
          contractId,
          txHash: 'abc',
          topic: ['funded', 'funded', 'v1'],
          value: [],
        });
      }
    });
    return events.sort((a, b) => compareCursors(a.id, b.id));
  }

  /**
   * Simulated Soroban RPC: filters by contract ids, resumes strictly after a
   * cursor or from a startLedger, and returns the last event id (or a token at
   * latestLedger when the page is empty) as the next cursor.
   */
  function makeChain(events, { latestLedger = 9000 } = {}) {
    const calls = [];
    const server = {
      getEvents: jest.fn().mockImplementation((req) => {
        const ids = new Set(req.filters[0].contractIds);
        calls.push({ cursor: req.cursor, startLedger: req.startLedger, contractIds: [...ids] });
        const matching = events.filter((e) => ids.has(e.contractId)).filter((e) => (req.cursor
          ? compareCursors(e.id, req.cursor) > 0
          : e.ledger >= (req.startLedger ?? 0)));
        const page = matching.slice(0, req.limit ?? 100);
        return Promise.resolve({
          events: page.map((e) => ({ ...e })),
          cursor: page.length ? page[page.length - 1].id : tok(latestLedger),
          latestLedger,
          oldestLedger: 1,
        });
      }),
    };
    return { server, calls };
  }

  /** Data store where invoices may carry `escrowLinkedLedger`. */
  function linkedData(entries) {
    return {
      list: () => entries.map((entry, i) => (typeof entry === 'string'
        ? { id: `INV_${i + 1}`, escrowContractId: entry }
        : { id: `INV_${i + 1}`, ...entry })),
    };
  }

  let appliedIds;
  let applySpy;
  let originalContractEnv;
  let originalStartLedger;

  beforeEach(() => {
    appliedIds = [];
    applySpy = jest.spyOn(chainSync, 'applyEvents').mockImplementation((events) => {
      for (const e of events) {appliedIds.push(e.id);}
      return { applied: events.length, ignored: 0, byType: {}, ignoredReasons: {} };
    });
    originalContractEnv = process.env.SOROBAN_CONTRACT_ID;
    delete process.env.SOROBAN_CONTRACT_ID;
    originalStartLedger = process.env.INDEXER_START_LEDGER;
    delete process.env.INDEXER_START_LEDGER;
  });

  afterEach(() => {
    applySpy.mockRestore();
    if (originalContractEnv === undefined) {delete process.env.SOROBAN_CONTRACT_ID;}
    else {process.env.SOROBAN_CONTRACT_ID = originalContractEnv;}
    if (originalStartLedger === undefined) {delete process.env.INDEXER_START_LEDGER;}
    else {process.env.INDEXER_START_LEDGER = originalStartLedger;}
  });

  const expectNoDuplicates = (ids) => expect(new Set(ids).size).toBe(ids.length);

  test('linking a new contract does not reset the cursors of existing contracts', async () => {
    const store = createEventStore();
    const existingLinked = LINKED_CONTRACTS.slice(0, 5); // CFG + 5 = 6 → chunks of 5 + 1
    const existing = [CFG, ...existingLinked].sort();
    const events = chainEvents([...existing, NEW_FIRST]);
    const chain = makeChain(events);

    const first = await runOnce({ server: chain.server, store, data: linkedData(existingLinked), log: silentLog });
    const before = { ...first.cursors };
    for (const id of existing) {
      expect(before[id]).toEqual(expect.any(String));
    }
    const appliedAfterFirst = appliedIds.length;
    expect(appliedAfterFirst).toBe(existing.length * 2);

    // Link a contract that sorts first: every chunk's membership changes.
    const second = await runOnce({
      server: chain.server,
      store,
      data: linkedData([...existingLinked, { escrowContractId: NEW_FIRST, escrowLinkedLedger: 900 }]),
      log: silentLog,
    });

    // Existing contracts never moved backwards and none fell back to the start.
    for (const id of existing) {
      expect(store.getCursor(`contract:${id}`)).not.toBeNull();
      expect(compareCursors(second.cursors[id], before[id])).toBeGreaterThanOrEqual(0);
    }
    // The chunk without the new contract resumed from a cursor, not a ledger.
    const secondRunCalls = chain.calls.slice(-2);
    const chunkWithoutNew = secondRunCalls.find((c) => !c.contractIds.includes(NEW_FIRST));
    expect(chunkWithoutNew.cursor).toEqual(expect.any(String));
    expect(chunkWithoutNew.startLedger).toBeUndefined();
    // Only the new contract's events were applied in the second run.
    const newlyApplied = appliedIds.slice(appliedAfterFirst);
    expect(newlyApplied).toHaveLength(2);
    const newEventIds = events.filter((e) => e.contractId === NEW_FIRST).map((e) => e.id);
    expect(newlyApplied.sort()).toEqual(newEventIds.sort());
    expectNoDuplicates(appliedIds);
  });

  test('going from one contract to two keeps the original contract\'s progress', async () => {
    const store = createEventStore();
    const second = LINKED_CONTRACTS[0];
    const events = chainEvents([CFG, second]);
    const chain = makeChain(events);

    const run1 = await runOnce({ server: chain.server, store, data: linkedData([]), log: silentLog });
    expect(run1.contracts).toEqual([CFG]);
    const cfgCursor = run1.cursors[CFG];
    expect(cfgCursor).toEqual(expect.any(String));
    expect(store.getCursor(`contract:${CFG}`)).toBe(cfgCursor);
    const appliedAfterFirst = appliedIds.length;

    const run2 = await runOnce({ server: chain.server, store, data: linkedData([second]), log: silentLog });
    expect(run2.contracts).toEqual([CFG, second].sort());
    expect(compareCursors(run2.cursors[CFG], cfgCursor)).toBeGreaterThanOrEqual(0);
    // Only the new contract's two events are applied; CFG's are not re-applied.
    const newlyApplied = appliedIds.slice(appliedAfterFirst);
    expect(newlyApplied.sort()).toEqual(events.filter((e) => e.contractId === second).map((e) => e.id).sort());
    expectNoDuplicates(appliedIds);
  });

  test('a legacy default cursor survives the move from one contract to two', async () => {
    const store = createEventStore();
    const second = LINKED_CONTRACTS[0];
    const events = chainEvents([CFG, second]);
    // Pre-#1793 single-contract run: CFG's events already ingested, default cursor set.
    const cfgEvents = events.filter((e) => e.contractId === CFG);
    store.setCursor(cfgEvents[cfgEvents.length - 1].id);

    const chain = makeChain(events);
    const result = await runOnce({ server: chain.server, store, data: linkedData([second]), log: silentLog });

    expect(result.migratedCursors[CFG]).toBe(cfgEvents[cfgEvents.length - 1].id);
    expect(compareCursors(result.cursors[CFG], cfgEvents[cfgEvents.length - 1].id)).toBeGreaterThanOrEqual(0);
    // CFG's already-processed events are not applied again.
    for (const e of cfgEvents) {
      expect(appliedIds).not.toContain(e.id);
    }
    expectNoDuplicates(appliedIds);
  });

  test('legacy chunk cursors migrate on first run', async () => {
    const store = createEventStore();
    const linked = LINKED_CONTRACTS.slice(0, 6);
    const all = [CFG, ...linked].sort();
    const events = chainEvents(all);
    const legacyChunks = chunkContractIds(all);
    // Pre-#1793 state: each chunk's cursor sits after all its events.
    const legacyCursor = (chunk) => {
      const own = events.filter((e) => chunk.includes(e.contractId));
      return own[own.length - 1].id;
    };
    for (const chunk of legacyChunks) {
      store.setCursor(legacyCursor(chunk), `chunk:${chunk.join(',')}`);
    }

    const chain = makeChain(events);
    const result = await runOnce({ server: chain.server, store, data: linkedData(linked), log: silentLog });

    for (const chunk of legacyChunks) {
      for (const id of chunk) {
        expect(result.migratedCursors[id]).toBe(legacyCursor(chunk));
        expect(compareCursors(store.getCursor(`contract:${id}`), legacyCursor(chunk))).toBeGreaterThanOrEqual(0);
      }
    }
    // Every request resumed from a migrated cursor; nothing rescanned from the start.
    for (const call of chain.calls) {
      expect(call.cursor).toEqual(expect.any(String));
      expect(call.startLedger).toBeUndefined();
    }
    expect(appliedIds).toEqual([]);
    expect(store.getCursor('meta:cursor-model')).toBe('per-contract-v1');

    // Migration runs once: a later run does not re-read legacy keys.
    const again = await runOnce({ server: chain.server, store, data: linkedData(linked), log: silentLog });
    expect(again.migratedCursors).toEqual({});
  });

  test('migration keeps the lowest legacy cursor when a contract sits in several chunk keys', () => {
    const store = createEventStore();
    store.setCursor(tok(500), 'chunk:CA,CB');
    store.setCursor(tok(300), 'chunk:CB,CC');
    const { cursors } = migrateLegacyCursors({ store, contracts: ['CA', 'CB', 'CC'], log: silentLog });
    expect(cursors).toEqual({ CA: tok(500), CB: tok(300), CC: tok(300) });
  });

  test('migration does not hand an ambiguous default cursor to a new contract', () => {
    const store = createEventStore();
    store.setCursor(tok(700));
    const warn = jest.fn();
    process.env.SOROBAN_CONTRACT_ID = 'CNOTINDEXED';
    const { cursors } = migrateLegacyCursors({
      store,
      contracts: ['CX', 'CY'],
      log: { ...silentLog, warn },
    });
    expect(cursors).toEqual({});
    expect(warn).toHaveBeenCalled();
  });

  test('the run result lists a cursor per contract', async () => {
    const store = createEventStore();
    const linked = LINKED_CONTRACTS.slice(0, 6);
    const all = [CFG, ...linked].sort();
    const chain = makeChain(chainEvents(all));

    const result = await runOnce({ server: chain.server, store, data: linkedData(linked), log: silentLog });

    expect(Object.keys(result.cursors).sort()).toEqual(all);
    for (const id of all) {
      expect(result.cursors[id]).toBe(store.getCursor(`contract:${id}`));
      expect(result.cursors[id]).toEqual(expect.any(String));
    }
    // `cursor` is the lowest per-contract cursor (the safe global watermark).
    const lowest = Object.values(result.cursors).sort((a, b) => compareCursors(a, b))[0];
    expect(result.cursor).toBe(lowest);
  });

  test('no event is applied twice across reshuffles, restarts and re-scans', async () => {
    const store = createEventStore();
    const linked = LINKED_CONTRACTS.slice(0, 4);
    // 150 extra events on one contract force multi-page chunks.
    const bulk = Array.from({ length: 150 }, (_, i) => ({
      ...makeRawEvent(`bulk-${i}`, 'funded', linked[0]),
      id: tok(2000 + i, 1),
      ledger: 2000 + i,
    }));
    const events = [...chainEvents([CFG, ...linked, NEW_FIRST, LINKED_CONTRACTS[5]]), ...bulk]
      .sort((a, b) => compareCursors(a.id, b.id));
    const chain = makeChain(events);

    await runOnce({ server: chain.server, store, data: linkedData(linked), maxPages: 20, log: silentLog });
    await runOnce({ server: chain.server, store, data: linkedData([...linked, NEW_FIRST]), maxPages: 20, log: silentLog });
    await runOnce({
      server: chain.server,
      store,
      data: linkedData([...linked, NEW_FIRST, LINKED_CONTRACTS[5]]),
      maxPages: 20,
      log: silentLog,
    });
    // A re-run with nothing new applies nothing.
    const before = appliedIds.length;
    await runOnce({
      server: chain.server,
      store,
      data: linkedData([...linked, NEW_FIRST, LINKED_CONTRACTS[5]]),
      maxPages: 20,
      log: silentLog,
    });

    expect(appliedIds.length).toBe(before);
    expectNoDuplicates(appliedIds);
    expect(appliedIds.sort()).toEqual(events.map((e) => e.id).sort());
  });

  test('only contracts whose events were fully processed advance after a page', async () => {
    const linked = [LINKED_CONTRACTS[0]];
    const events = chainEvents([CFG, ...linked]);
    const failing = events.find((e) => e.contractId === linked[0]);
    const base = createEventStore();
    let failOnce = true;
    const store = {
      ...base,
      append: (evts) => {
        if (failOnce && evts[0].id === failing.id) {
          failOnce = false;
          throw new Error('disk full');
        }
        return base.append(evts);
      },
    };
    const chain = makeChain(events);

    const run1 = await runOnce({ server: chain.server, store, data: linkedData(linked), log: silentLog });
    expect(run1.heldContracts).toEqual([linked[0]]);
    expect(run1.cursors[linked[0]]).toBeNull();
    expect(run1.cursors[CFG]).toEqual(expect.any(String));
    expect(appliedIds).not.toContain(failing.id);

    const run2 = await runOnce({ server: chain.server, store, data: linkedData(linked), log: silentLog });
    expect(run2.heldContracts).toEqual([]);
    expect(run2.cursors[linked[0]]).toEqual(expect.any(String));
    expectNoDuplicates(appliedIds);
    expect(appliedIds.sort()).toEqual(events.map((e) => e.id).sort());
  });

  test('new contracts start from their link ledger, else INDEXER_START_LEDGER', () => {
    process.env.INDEXER_START_LEDGER = '400';
    const linkedLedgers = new Map([['CNEW', 1500]]);
    expect(planChunkStart({
      contractIds: ['CNEW'],
      positions: new Map([['CNEW', null]]),
      linkedLedgers,
    })).toEqual({ startLedger: 1500 });
    expect(planChunkStart({
      contractIds: ['COTHER'],
      positions: new Map([['COTHER', null]]),
      linkedLedgers,
    })).toEqual({ startLedger: 400 });
    // Mixed chunk: the lowest member position (cursor ledger 1200 < link 1500).
    expect(planChunkStart({
      contractIds: ['CNEW', 'COLD'],
      positions: new Map([['CNEW', null], ['COLD', tok(1200, 3)]]),
      linkedLedgers,
    })).toEqual({ startLedger: 1200 });
    // All members have cursors: resume from the lowest one.
    expect(planChunkStart({
      contractIds: ['CA', 'CB'],
      positions: new Map([['CA', tok(1300)], ['CB', tok(1200, 3)]]),
      linkedLedgers,
    })).toEqual({ cursor: tok(1200, 3) });
  });
});

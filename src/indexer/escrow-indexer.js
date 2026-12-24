'use strict';

/**
 * @fileoverview Pull-based Soroban RPC escrow event indexer.
 *
 * `runOnce` indexes events for every escrow contract the backend knows about:
 * the configured default contract (`SOROBAN_CONTRACT_ID` / `config.contractId`)
 * plus every distinct `escrowContractId` linked to an invoice in the data
 * store. Contract ids are sorted and grouped into chunks of at most five,
 * because Soroban RPC accepts at most five `contractIds` per filter. Each chunk
 * is paged through `server.getEvents`, decoded, appended to the EventStore and
 * applied through chain-sync.
 *
 * Cursor model: one cursor per contract
 * ─────────────────────────────────────
 * Progress is stored per contract id under `contract:<contractId>`, never per
 * chunk. Chunks are only a request-batching detail, so linking a new escrow
 * (which reshuffles the sorted chunks) does not reset anyone's progress.
 *
 * - A chunk's request starts from the lowest position among its members: the
 *   lowest member cursor, or a `startLedger` when some member has no cursor yet
 *   (its link ledger, else `INDEXER_START_LEDGER`).
 * - Events at or before a member's own cursor were already processed for that
 *   member and are skipped before they reach the store or chain-sync.
 * - After each page only the members whose events were all processed advance
 *   to the page cursor (never backwards). A member whose event failed to
 *   persist or apply keeps its cursor and is skipped for the rest of the run.
 * - Legacy cursors (`chunk:<ids>` keys and the default single-contract key)
 *   are migrated once, on the first run, into per-contract keys. Re-scanned
 *   events are deduped by the per-contract filter, the idempotent EventStore
 *   append, and chain-sync's applied-id set, so no event is applied twice.
 *
 * See `docs/escrow-indexing-strategy.md` ("Per-contract cursors").
 *
 * @module indexer/escrow-indexer
 */

const { decodeEvent } = require('./decode');
const { defaultQuarantine } = require('./quarantine');
const chainSync = require('../services/chain-sync');
const { defaultStore } = require('./defaultEventStore');
const {
  DEFAULT_CURSOR_KEY,
  LEGACY_CHUNK_CURSOR_PREFIX,
  CURSOR_MODEL_KEY,
  CURSOR_MODEL_PER_CONTRACT,
  contractCursorKey,
} = require('./EventStore');
const { getRpcServer } = require('../stellar/rpc');
const dataStore = require('../data/store');
const logger = require('../logger');
const config = require('../config');
const {
  indexerIngestedTotal,
  indexerLastLedger,
  escrowIndexerEventsProcessedTotal,
  escrowIndexerEventsSkippedTotal,
  escrowIndexerCycleFailuresTotal,
  escrowIndexerLastCursorAdvanceTimestampSeconds,
} = require('../metrics/registry');

/** Soroban RPC allows at most this many contract ids per event filter. */
const MAX_CONTRACT_IDS_PER_FILTER = 5;

/** Maximum events the RPC returns per page. */
const PAGE_LIMIT = 100;

/**
 * Return the shared Soroban RPC Server instance.
 *
 * @returns {import('@stellar/stellar-sdk').rpc.Server}
 */
function buildRpcServer() {
  return getRpcServer();
}

/**
 * Collect the distinct escrow contract ids to index.
 *
 * An explicit `contractId` option is authoritative (used by operator tooling
 * and tests) and is not merged with the data store. Otherwise the default
 * contract is combined with every distinct `escrowContractId` linked to an
 * invoice.
 *
 * @param {object} [opts]
 * @param {string} [opts.contractId] - Explicit contract id override.
 * @param {object} [opts.data] - Invoice data store (injected in tests).
 * @returns {string[]} distinct, sorted contract ids.
 */
function collectContractIds({ contractId, data } = {}) {
  if (contractId !== undefined) {
    const trimmed = String(contractId).trim();
    return trimmed ? [trimmed] : [];
  }

  const ids = new Set();
  const configured = config.getIndexerContractId();
  if (configured) {
    ids.add(configured);
  }

  const invoices = data && typeof data.list === 'function' ? data.list() : [];
  for (const invoice of invoices) {
    const linked = String(invoice?.escrowContractId ?? '').trim();
    if (linked) {
      ids.add(linked);
    }
  }

  return [...ids].sort();
}

/**
 * Split contract ids into chunks of at most `size`.
 *
 * @param {string[]} contractIds
 * @param {number} [size=MAX_CONTRACT_IDS_PER_FILTER]
 * @returns {string[][]}
 */
function chunkContractIds(contractIds, size = MAX_CONTRACT_IDS_PER_FILTER) {
  const chunks = [];
  for (let i = 0; i < contractIds.length; i += size) {
    chunks.push(contractIds.slice(i, i + size));
  }
  return chunks;
}

/**
 * Parse a Soroban RPC paging token / event id (`<toid>-<index>`).
 *
 * The TOID packs the ledger sequence into its upper 32 bits, so the ledger of
 * a cursor is `toid >> 32`. Tokens in any other shape are opaque and return
 * null.
 *
 * @param {string | null | undefined} token
 * @returns {{ toid: bigint, index: bigint, ledger: number } | null}
 */
function parseCursor(token) {
  if (typeof token !== 'string') {return null;}
  const match = /^(\d+)-(\d+)$/.exec(token);
  if (!match) {return null;}
  const toid = BigInt(match[1]);
  return { toid, index: BigInt(match[2]), ledger: Number(toid >> 32n) };
}

/**
 * Compare two cursors / event ids by chain position.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number | null} negative, zero or positive; null when the two cannot
 *   be ordered (opaque tokens that differ).
 */
function compareCursors(a, b) {
  if (a === b) {return 0;}
  const pa = parseCursor(a);
  const pb = parseCursor(b);
  if (!pa || !pb) {return null;}
  if (pa.toid !== pb.toid) {return pa.toid < pb.toid ? -1 : 1;}
  if (pa.index !== pb.index) {return pa.index < pb.index ? -1 : 1;}
  return 0;
}

/**
 * Lowest of several cursors, or null when they cannot all be ordered.
 *
 * @param {string[]} values
 * @returns {string | null}
 */
function minCursor(values) {
  let lowest = null;
  for (const value of values) {
    if (lowest === null) {
      lowest = value;
      continue;
    }
    const cmp = compareCursors(value, lowest);
    if (cmp === null) {return null;}
    if (cmp < 0) {lowest = value;}
  }
  return lowest;
}

/**
 * Ledger at which each linked contract was linked, when the invoice records it
 * (`escrowLinkedLedger`). New contracts start indexing from this ledger.
 *
 * @param {object} [data] - Invoice data store.
 * @returns {Map<string, number>}
 */
function collectLinkedLedgers(data) {
  const ledgers = new Map();
  const invoices = data && typeof data.list === 'function' ? data.list() : [];
  for (const invoice of invoices) {
    const id = String(invoice?.escrowContractId ?? '').trim();
    const ledger = Number(invoice?.escrowLinkedLedger);
    if (id && Number.isInteger(ledger) && ledger > 0) {
      const known = ledgers.get(id);
      ledgers.set(id, known === undefined ? ledger : Math.min(known, ledger));
    }
  }
  return ledgers;
}

/**
 * Whether the store already holds events for a contract (used to work out
 * which contract owned the legacy default cursor).
 *
 * @param {object} store
 * @param {string} contractId
 * @returns {boolean}
 */
function storeHasEventsFor(store, contractId) {
  if (typeof store.query !== 'function') {return false;}
  const result = store.query({ contractId, limit: 1 });
  return Array.isArray(result?.data) && result.data.length > 0;
}

/**
 * Migrate legacy cursors to per-contract keys. Runs once per store: a marker
 * (`meta:cursor-model = per-contract-v1`) is written afterwards.
 *
 * - Every `chunk:<a>,<b>,…` cursor is a valid position for each listed
 *   contract. When a contract appears in several legacy chunks (left behind by
 *   earlier reshuffles) it takes the lowest, so nothing is skipped.
 * - The default cursor belonged to the single contract indexed before. That is
 *   the only contract when one is indexed now; otherwise the configured default
 *   contract; otherwise the single current contract with stored events. If the
 *   owner is still ambiguous the default cursor is not inherited (that
 *   contract re-scans and dedupe drops what was already applied).
 * - A contract that already has a `contract:` cursor keeps it.
 * - Legacy keys are left in place (read-only) so a rollback still finds them.
 *
 * @param {object} opts
 * @param {object} opts.store
 * @param {string[]} opts.contracts - Contracts indexed in this run.
 * @param {object} opts.log
 * @returns {{ migrated: boolean, cursors: Record<string, string> }}
 */
function migrateLegacyCursors({ store, contracts, log }) {
  if (store.getCursor(CURSOR_MODEL_KEY) === CURSOR_MODEL_PER_CONTRACT) {
    return { migrated: false, cursors: {} };
  }

  /** @type {Map<string, string[]>} contract id → legacy cursors covering it */
  const candidates = new Map();
  const add = (id, cursor) => {
    if (!id || !cursor) {return;}
    if (!candidates.has(id)) {candidates.set(id, []);}
    candidates.get(id).push(cursor);
  };

  const keys = typeof store.listCursorKeys === 'function' ? store.listCursorKeys() : [];
  for (const key of keys) {
    if (!key.startsWith(LEGACY_CHUNK_CURSOR_PREFIX)) {continue;}
    const cursor = store.getCursor(key);
    for (const id of key.slice(LEGACY_CHUNK_CURSOR_PREFIX.length).split(',')) {
      add(id.trim(), cursor);
    }
  }

  const defaultCursor = store.getCursor(DEFAULT_CURSOR_KEY);
  if (defaultCursor) {
    let owner = null;
    if (contracts.length === 1) {
      owner = contracts[0];
    } else {
      const configured = config.getIndexerContractId();
      if (configured && contracts.includes(configured)) {
        owner = configured;
      } else {
        const withEvents = contracts.filter((id) => storeHasEventsFor(store, id));
        owner = withEvents.length === 1 ? withEvents[0] : null;
      }
    }
    if (owner) {
      add(owner, defaultCursor);
    } else {
      log.warn('Legacy default indexer cursor has no unambiguous owner; not inheriting it', {
        contracts,
      });
    }
  }

  const migrated = {};
  for (const [id, cursors] of candidates) {
    const key = contractCursorKey(id);
    if (store.getCursor(key)) {continue;}
    const cursor = minCursor(cursors);
    if (cursor === null) {
      log.warn('Legacy indexer cursors for a contract cannot be ordered; contract re-scans', {
        contractId: id,
      });
      continue;
    }
    store.setCursor(cursor, key);
    migrated[id] = cursor;
  }

  store.setCursor(CURSOR_MODEL_PER_CONTRACT, CURSOR_MODEL_KEY);
  if (Object.keys(migrated).length > 0) {
    log.info('Migrated legacy indexer cursors to per-contract cursors', {
      contracts: Object.keys(migrated),
    });
  }
  return { migrated: true, cursors: migrated };
}

/**
 * Work out where a chunk's first request starts.
 *
 * When every member has a cursor and they can be ordered, the request resumes
 * from the lowest one. Otherwise it starts from the lowest `startLedger` among
 * the members: a cursor's ledger, a member's link ledger, or
 * `INDEXER_START_LEDGER` (also used for an opaque cursor whose ledger is
 * unknown).
 *
 * @param {object} opts
 * @param {string[]} opts.contractIds
 * @param {Map<string, string | null>} opts.positions - member → cursor
 * @param {Map<string, number>} opts.linkedLedgers
 * @returns {{ cursor?: string, startLedger?: number }}
 */
function planChunkStart({ contractIds, positions, linkedLedgers }) {
  const configuredStart = config.getIndexerStartLedger();
  const cursors = contractIds.map((id) => positions.get(id));
  if (cursors.every(Boolean)) {
    const lowest = minCursor(cursors);
    if (lowest !== null) {return { cursor: lowest };}
  }

  let startLedger = Infinity;
  for (const id of contractIds) {
    const cursor = positions.get(id);
    let ledger;
    if (cursor) {
      const parsed = parseCursor(cursor);
      ledger = parsed ? parsed.ledger : configuredStart;
    } else {
      ledger = linkedLedgers.get(id) ?? configuredStart;
    }
    startLedger = Math.min(startLedger, ledger > 0 ? ledger : 0);
  }
  return { startLedger: startLedger > 0 && Number.isFinite(startLedger) ? startLedger : undefined };
}

/**
 * Index one chunk of contract ids, advancing each member's own cursor.
 *
 * If an RPC error is thrown, cursors advanced by earlier pages are kept and the
 * rest are left unchanged so the next run retries from the same position.
 *
 * @param {object} opts
 * @param {object} opts.server - Soroban RPC server.
 * @param {object} opts.store - EventStore.
 * @param {object} [opts.quarantine] - Quarantine store for undecodable events.
 * @param {object} opts.log - Logger.
 * @param {string[]} opts.contractIds - Contract ids for this chunk.
 * @param {Map<string, number>} opts.linkedLedgers - Link ledger per contract.
 * @param {number} opts.maxPages - Maximum pages to fetch for this chunk.
 * @returns {Promise<{ ingested: number, skipped: number, applied: number, ignored: number,
 *   decodeFailures: number, cursors: Record<string, string | null>,
 *   blocked: string[], latestLedger: number }>}
 */
async function indexChunk({
  server,
  store,
  quarantine = defaultQuarantine,
  log,
  contractIds,
  linkedLedgers,
  maxPages,
}) {
  let ingested = 0;
  let skipped = 0;
  let decodeFailures = 0;
  let applied = 0;
  let ignored = 0;
  let latestLedger = 0;

  /** @type {Map<string, string | null>} member → its current cursor */
  const positions = new Map(contractIds.map((id) => [id, store.getCursor(contractCursorKey(id))]));
  /** Members whose events could not all be processed this run. */
  const blocked = new Set();
  const members = new Set(contractIds);

  const start = planChunkStart({ contractIds, positions, linkedLedgers });
  let requestCursor = start.cursor ?? null;
  // Only a single-contract chunk has an unambiguous fallback contract id;
  // multi-contract responses carry their own `contractId`.
  const fallbackContractId = contractIds.length === 1 ? contractIds[0] : undefined;

  for (let page = 0; page < maxPages; page++) {
    /** @type {import('@stellar/stellar-sdk').rpc.GetEventsRequest} */
    const request = {
      filters: [
        {
          type: 'contract',
          contractIds,
        },
      ],
      limit: PAGE_LIMIT,
    };

    if (requestCursor) {
      request.cursor = requestCursor;
    } else {
      request.startLedger = start.startLedger;
    }

    let response;
    try {
      response = await server.getEvents(request);
    } catch (err) {
      log.error('Soroban RPC getEvents failed; leaving cursor unchanged', {
        err: err?.message ?? String(err),
        contractIds,
      });
      throw err; // propagate so caller knows the run failed
    }

    latestLedger = response.latestLedger ?? latestLedger;

    // Clamp startLedger to oldestLedger if RPC rejected our start
    const oldestLedger = response.oldestLedger ?? 0;
    if (!requestCursor && request.startLedger && request.startLedger < oldestLedger) {
      log.warn(
        'INDEXER_START_LEDGER is older than oldest retained ledger; clamping to oldestLedger',
        { startLedger: request.startLedger, oldestLedger },
      );
      // Retry this page with the clamped ledger
      request.startLedger = oldestLedger;
      try {
        response = await server.getEvents(request);
      } catch (err) {
        log.error('Soroban RPC getEvents (clamped) failed', {
          err: err?.message ?? String(err),
        });
        throw err;
      }
      latestLedger = response.latestLedger ?? latestLedger;
    }

    const rawEvents = response.events ?? [];

    for (const raw of rawEvents) {
      let decoded;
      try {
        decoded = decodeEvent(raw, fallbackContractId);
      } catch (err) {
        decodeFailures++;
        escrowIndexerEventsSkippedTotal.inc();
        quarantine.record(raw, err, fallbackContractId);
        log.warn('Failed to decode event; skipping', {
          err: err?.message ?? String(err),
          eventId: raw?.id,
        });
        // Keep processing subsequent events when an individual event fails to decode.
        continue;
      }

      const owner = members.has(decoded.contractId) ? decoded.contractId : fallbackContractId;
      if (owner && blocked.has(owner)) {
        // Keep this contract's events in order: it resumes from its cursor next run.
        continue;
      }

      // Already processed for this contract (the chunk started below its cursor).
      const ownCursor = owner ? positions.get(owner) : null;
      const eventId = String(raw?.id ?? decoded.id ?? '');
      if (ownCursor && eventId) {
        const cmp = compareCursors(eventId, ownCursor);
        if (cmp !== null && cmp <= 0) {
          skipped++;
          escrowIndexerEventsSkippedTotal.inc();
          continue;
        }
      }

      try {
        const appended = store.append([decoded]);
        // store.append returns 0 for duplicates (idempotent: skip duplicates).
        ingested += appended;
        escrowIndexerEventsProcessedTotal.inc();
        if (appended === 0) {
          skipped++;
          escrowIndexerEventsSkippedTotal.inc();
        } else {
          indexerIngestedTotal.inc(appended);
          const syncResult = chainSync.applyEvents([decoded]);
          applied += syncResult.applied;
          ignored += syncResult.ignored;
        }
      } catch (err) {
        if (owner) {blocked.add(owner);}
        log.error('Failed to persist or apply event; holding contract cursor', {
          err: err?.message ?? String(err),
          eventId,
          contractId: owner,
        });
      }
    }

    // Advance each fully processed member, never backwards.
    const newCursor = response.cursor ?? null;
    if (newCursor) {
      let advanced = false;
      for (const id of contractIds) {
        if (blocked.has(id)) {continue;}
        const current = positions.get(id);
        const cmp = current ? compareCursors(newCursor, current) : 1;
        // Opaque tokens that differ are taken as progress: the request started
        // at or below this member's position.
        if (cmp === null || cmp > 0) {
          store.setCursor(newCursor, contractCursorKey(id));
          positions.set(id, newCursor);
          advanced = true;
        }
      }
      if (advanced) {
        escrowIndexerLastCursorAdvanceTimestampSeconds.set(Math.floor(Date.now() / 1000));
      }
      requestCursor = newCursor;
    }

    if (latestLedger > 0) {
      indexerLastLedger.set(latestLedger);
    }

    // Stop paging if this page was not full (no more events available), there
    // is no cursor to continue from, or every member is held back.
    if (rawEvents.length < PAGE_LIMIT || !newCursor || blocked.size === contractIds.length) {
      break;
    }
  }

  return {
    ingested,
    skipped,
    applied,
    ignored,
    decodeFailures,
    cursors: Object.fromEntries(contractIds.map((id) => [id, store.getCursor(contractCursorKey(id))])),
    blocked: [...blocked],
    latestLedger,
  };
}

let runOnceInFlight = false;

class IndexerBusyError extends Error {
  constructor() {
    super('An indexer run is already in progress');
    this.name = 'IndexerBusyError';
    this.code = 'INDEXER_BUSY';
  }
}

/**
 * Run one indexing pass over every linked escrow contract. Contract ids are
 * chunked into groups of five per RPC filter; each chunk is paged up to
 * `maxPages` pages of 100 events, decoded, persisted, and each member's own
 * cursor advanced.
 *
 * @param {object} [opts]
 * @param {number}     [opts.maxPages=5]     - Maximum pages per chunk per call.
 * @param {object}     [opts.server]         - Soroban RPC server (injected in tests).
 * @param {object}     [opts.store]          - EventStore (injected in tests).
 * @param {object}     [opts.quarantine]     - Quarantine store (injected in tests).
 * @param {string}     [opts.contractId]     - Override contract id (default: configured + linked).
 * @param {object}     [opts.data]           - Invoice data store (injected in tests).
 * @param {object}     [opts.log]            - Logger (injected in tests).
 * @returns {Promise<{
 *   ingested: number,
 *   skipped: number,
 *   applied: number,
 *   ignored: number,
 *   decodeFailures: number,
 *   cursor: string | null,
 *   cursors: Record<string, string | null>,
 *   migratedCursors: Record<string, string>,
 *   heldContracts: string[],
 *   failedChunks: Array<{ cursorKey: string, contractIds: string[], error: 'RPC_ERROR' }>,
 *   contracts: string[],
 *   latestLedger: number,
 * }>} `cursors` maps every indexed contract id to its own cursor (null until
 *   its first page); `cursor` is that contract's cursor for a single-contract
 *   run, otherwise the lowest cursor across contracts (null when unknown).
 */
async function runOnce({
  maxPages = 5,
  server,
  store,
  quarantine,
  contractId,
  data,
  log,
} = {}) {
  if (runOnceInFlight) {
    throw new IndexerBusyError();
  }
  runOnceInFlight = true;

  try {
    const _server = server ?? buildRpcServer();
    const _store = store ?? defaultStore;
    const _quarantine = quarantine ?? defaultQuarantine;
    const _log = log ?? logger;
    const _data = data ?? dataStore;

    const contracts = collectContractIds({ contractId, data: _data });

    if (contracts.length === 0) {
      throw new Error(
        'No contract id configured. Set SOROBAN_CONTRACT_ID or ESCROW_CONTRACT_ID.',
      );
    }

    const migration = migrateLegacyCursors({ store: _store, contracts, log: _log });
    const linkedLedgers = contractId === undefined ? collectLinkedLedgers(_data) : new Map();
    const chunks = chunkContractIds(contracts);

    let skipped = 0;
    let decodeFailures = 0;
    let ingested = 0;
    let applied = 0;
    let ignored = 0;
    let latestLedger = 0;
    const heldContracts = [];
    /** @type {Array<{ cursorKey: string, contractIds: string[], error: 'RPC_ERROR' }>} */
    const failedChunks = [];
    let firstChunkError;

    for (const chunk of chunks) {
      let result;
      try {
        result = await indexChunk({
          server: _server,
          store: _store,
          quarantine: _quarantine,
          log: _log,
          contractIds: chunk,
          linkedLedgers,
          maxPages,
        });
      } catch (err) {
        // `cursorKey` is kept as a chunk label for API compatibility; progress
        // itself is stored per contract.
        failedChunks.push({ cursorKey: `chunk:${chunk.join(',')}`, contractIds: chunk, error: 'RPC_ERROR' });
        if (firstChunkError === undefined) {
          firstChunkError = err;
        }
        continue;
      }
      ingested += result.ingested;
      skipped += result.skipped;
      applied += result.applied || 0;
      ignored += result.ignored || 0;
      decodeFailures += result.decodeFailures;
      latestLedger = result.latestLedger || latestLedger;
      heldContracts.push(...result.blocked);
    }

    if (chunks.length > 0 && failedChunks.length === chunks.length) {
      throw firstChunkError ?? new Error('All indexer chunks failed');
    }

    /** @type {Record<string, string | null>} */
    const cursors = Object.fromEntries(
      contracts.map((id) => [id, _store.getCursor(contractCursorKey(id))]),
    );
    const values = Object.values(cursors);
    const cursor = contracts.length === 1
      ? cursors[contracts[0]]
      : (values.every(Boolean) ? minCursor(values) : null);

    return {
      ingested,
      skipped,
      applied,
      ignored,
      decodeFailures,
      cursor,
      cursors,
      migratedCursors: migration.cursors,
      heldContracts,
      failedChunks,
      contracts,
      latestLedger,
    };
  } catch (err) {
    if (!(err instanceof IndexerBusyError)) {
      escrowIndexerCycleFailuresTotal.inc();
    }
    throw err;
  } finally {
    runOnceInFlight = false;
  }
}

function isRunOnceInFlight() {
  return runOnceInFlight;
}

module.exports = {
  runOnce,
  buildRpcServer,
  collectContractIds,
  collectLinkedLedgers,
  chunkContractIds,
  migrateLegacyCursors,
  planChunkStart,
  parseCursor,
  compareCursors,
  MAX_CONTRACT_IDS_PER_FILTER,
  isRunOnceInFlight,
};

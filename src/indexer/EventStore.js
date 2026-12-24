'use strict';

/**
 * @fileoverview In-memory EventStore for decoded Soroban escrow contract events.
 *
 * Design goals:
 * - Idempotent append: re-ingesting an event with the same id is a no-op.
 * - Bounded: capped at MAX_EVENTS entries; oldest entries evicted when the cap
 *   is reached (FIFO eviction). This prevents unbounded memory growth in a
 *   serverless / single-process environment.
 * - Cursor persistence: Soroban RPC pagination tokens are stored per cursor
 *   key. The escrow indexer keeps one cursor per contract id under
 *   `contract:<contractId>` (see `contractCursorKey`). Two legacy key shapes are
 *   still read once, during migration: the default key (the old
 *   single-contract cursor) and `chunk:<id>,<id>,…` (the old per-chunk cursors).
 *   See `src/indexer/escrow-indexer.js` and `docs/escrow-indexing-strategy.md`.
 *
 * Cap and eviction
 * ────────────────
 * MAX_EVENTS defaults to 10 000. When the store is full and a new (non-duplicate)
 * event arrives, the oldest event by insertion order is removed before the new
 * one is added. This keeps memory use predictable while always retaining the
 * most-recent events. The cap can be overridden at construction time for tests.
 *
 * @module indexer/EventStore
 */

const DEFAULT_MAX_EVENTS = 10_000;

/** Cursor key used when the caller does not scope the cursor (legacy single-contract cursor). */
const DEFAULT_CURSOR_KEY = '__default__';

/** Prefix of the per-contract cursor keys: `contract:<contractId>`. */
const CONTRACT_CURSOR_PREFIX = 'contract:';

/** Prefix of the legacy per-chunk cursor keys: `chunk:<id>,<id>,…`. */
const LEGACY_CHUNK_CURSOR_PREFIX = 'chunk:';

/**
 * Marker key recording that legacy cursors were migrated to per-contract keys.
 * Stored alongside the cursors so it survives restarts with a FileEventStore.
 */
const CURSOR_MODEL_KEY = 'meta:cursor-model';

/** Value written under `CURSOR_MODEL_KEY` once migration has run. */
const CURSOR_MODEL_PER_CONTRACT = 'per-contract-v1';

/**
 * Cursor key for one escrow contract.
 *
 * @param {string} contractId
 * @returns {string}
 */
function contractCursorKey(contractId) {
  return `${CONTRACT_CURSOR_PREFIX}${contractId}`;
}

/**
 * @typedef {object} EventStore
 * @property {(events: object[]) => number} append
 * @property {(params?: object) => { data: object[], nextCursor: string | null }} query
 * @property {(key?: string) => string | null} getCursor
 * @property {(cursor: string, key?: string) => void} setCursor
 * @property {() => string[]} [listCursorKeys]
 * @property {() => number} size
 * @property {() => void} clear
 */

/**
 * Create a new in-memory EventStore instance.
 *
 * @param {object} [opts]
 * @param {number} [opts.maxEvents=10000] - Maximum number of events to retain.
 * @param {(event: object) => void} [opts.onAppend] - Called before a new event is stored.
 * @returns {EventStore}
 */
function createEventStore({ maxEvents = DEFAULT_MAX_EVENTS, onAppend } = {}) {
  /** @type {Map<string, object>} event id → decoded event */
  const events = new Map();

  /** @type {Map<string, number>} event id → insertion sequence */
  const sequenceById = new Map();

  /** @type {Map<number, string>} insertion sequence → event id */
  const idBySequence = new Map();
  let nextSequence = 0;

  /** @type {Map<string, string>} cursor key → Soroban RPC pagination token */
  const cursors = new Map();

  /**
   * Append decoded events idempotently.
   * Events whose id is already stored are silently skipped.
   * If the store would exceed maxEvents, oldest entries are evicted first.
   *
   * @param {object[]} newEvents - Decoded events from the indexer.
   * @returns {number} Number of events actually appended (0 for pure duplicates).
   */
  function append(newEvents) {
    if (!Array.isArray(newEvents)) {return 0;}
    let appended = 0;
    for (const evt of newEvents) {
      const id = String(evt.id ?? '');
      if (!id) {continue;}
      if (events.has(id)) {continue;} // idempotent: skip duplicates

      if (onAppend) {onAppend(evt);}

      // Evict oldest entry if at cap
      if (events.size >= maxEvents) {
        const oldestKey = events.keys().next().value;
        events.delete(oldestKey);
        const oldestSequence = sequenceById.get(oldestKey);
        sequenceById.delete(oldestKey);
        idBySequence.delete(oldestSequence);
      }

      events.set(id, evt);
      sequenceById.set(id, nextSequence);
      idBySequence.set(nextSequence, id);
      nextSequence++;
      appended++;
    }
    return appended;
  }

  /**
   * Return the pagination cursor for a key.
   *
   * @param {string} [key] cursor key (defaults to the single-contract cursor)
   * @returns {string | null}
   */
  function getCursor(key = DEFAULT_CURSOR_KEY) {
    return cursors.get(key) ?? null;
  }

  /**
   * Persist a new cursor value for a key.
   *
   * @param {string} newCursor
   * @param {string} [key] cursor key (defaults to the single-contract cursor)
   * @returns {void}
   */
  function setCursor(newCursor, key = DEFAULT_CURSOR_KEY) {
    cursors.set(key, String(newCursor));
  }

  /**
   * List every cursor key currently held (used to find legacy keys to migrate).
   *
   * @returns {string[]}
   */
  function listCursorKeys() {
    return [...cursors.keys()];
  }

  /**
   * Query stored events with optional filters and pagination.
   *
   * @param {object} [params]
   * @param {string} [params.type]       - Filter by event type.
   * @param {string} [params.investor]   - Filter by investor address in data.
   * @param {string} [params.contractId] - Filter by originating escrow contract id.
   * @param {string} [params.invoiceId]  - Filter by invoice id (decoded from event data/topics).
   * @param {number} [params.fromLedger] - Include only events at or after this ledger.
   * @param {number} [params.toLedger]   - Include only events at or before this ledger.
   * @param {number} [params.limit=50]   - Maximum results to return (1–200).
   * @param {string} [params.after]      - Return events after this event id (cursor-based pagination).
   * @returns {{ data: object[], nextCursor: string | null }}
   */
  function query({ type, investor, contractId, invoiceId, fromLedger, toLedger, limit = 50, after } = {}) {
    const maxLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    let startSequence = idBySequence.keys().next().value ?? nextSequence;
    if (after) {
      const cursorSequence = sequenceById.get(after);
      if (cursorSequence === undefined) {
        return { error: 'INVALID_CURSOR' };
      }
      startSequence = cursorSequence + 1;
    }

    const matches = [];
    for (let sequence = startSequence; sequence < nextSequence && matches.length <= maxLimit; sequence++) {
      const id = idBySequence.get(sequence);
      if (id === undefined) {continue;}
      const evt = events.get(id);
      if (!evt) {continue;}
      if (type && evt.type !== type) {continue;}
      if (investor && evt.data?.investor !== investor) {continue;}
      if (contractId && evt.contractId !== contractId) {continue;}
      if (invoiceId && evt.invoiceId !== invoiceId) {continue;}
      if (fromLedger != null && evt.ledger < Number(fromLedger)) {continue;}
      if (toLedger != null && evt.ledger > Number(toLedger)) {continue;}
      matches.push(evt);
    }

    const page = matches.slice(0, maxLimit);
    const nextCursor = matches.length > maxLimit ? page[page.length - 1]?.id ?? null : null;

    return { data: page, nextCursor };
  }

  /**
   * Return the total number of stored events (for diagnostics).
   *
   * @returns {number}
   */
  function size() {
    return events.size;
  }

  /**
   * Clear all stored events and reset the cursor. Useful in tests.
   *
   * @returns {void}
   */
  function clear() {
    events.clear();
    sequenceById.clear();
    idBySequence.clear();
    cursors.clear();
  }

  return { append, getCursor, setCursor, listCursorKeys, query, size, clear };
}

/** Singleton store shared across the process lifetime. */
const defaultStore = createEventStore();

module.exports = {
  createEventStore,
  defaultStore,
  DEFAULT_MAX_EVENTS,
  DEFAULT_CURSOR_KEY,
  CONTRACT_CURSOR_PREFIX,
  LEGACY_CHUNK_CURSOR_PREFIX,
  CURSOR_MODEL_KEY,
  CURSOR_MODEL_PER_CONTRACT,
  contractCursorKey,
};

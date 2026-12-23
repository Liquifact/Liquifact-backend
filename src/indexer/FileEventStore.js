'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { createEventStore, DEFAULT_MAX_EVENTS, DEFAULT_CURSOR_KEY } = require('./EventStore');
const logger = require('../logger');

/** Page size for walking the retained events (the maximum `query()` allows). */
const SNAPSHOT_PAGE_SIZE = 200;

/**
 * Create an EventStore backed by an NDJSON log and atomic cursor file.
 *
 * Events are appended to the log. Once it holds more than `2 * maxEvents` lines
 * it is compacted: rewritten with only the retained events. All file access is
 * synchronous, so an in-process append can never interleave with a compaction.
 * The log must have a single writer; do not open the same path twice.
 *
 * @param {object} options
 * @param {string} options.path - Path to the event log (cursor is stored beside it).
 * @param {number} [options.maxEvents=10000] - Maximum number of retained events.
 * @returns {import('./EventStore').EventStore}
 */
function createFileEventStore({ path: filePath, maxEvents = DEFAULT_MAX_EVENTS } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('FileEventStore requires a non-empty path');
  }

  const resolvedPath = path.resolve(filePath);
  const cursorPath = `${resolvedPath}.cursor`;
  // Fixed name, so a temp file orphaned by a crash is overwritten, not accumulated.
  const compactionPath = `${resolvedPath}.compact.tmp`;
  const maxLines = 2 * maxEvents;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  const cursors = new Map();

  let loading = true;
  let lineCount = 0;
  let compactAbove = maxLines;

  const store = createEventStore({
    maxEvents,
    onAppend: (event) => {
      if (loading) {return;} // replayed events are already in the log
      const record = JSON.stringify(event);
      if (record === undefined) {
        throw new TypeError('Indexer event could not be serialized');
      }
      fs.appendFileSync(resolvedPath, `${record}\n`, 'utf8');
      lineCount++;
    },
  });
  loadEvents();
  loading = false;
  compactIfOversized();
  loadCursor();

  function append(events) {
    if (!Array.isArray(events)) {return 0;}
    let appended = 0;
    // One at a time, so a large batch cannot push the log past its limit.
    for (const event of events) {
      appended += store.append([event]);
      compactIfOversized();
    }
    return appended;
  }

  function retainedEvents() {
    const retained = [];
    let after;
    do {
      const page = store.query({ limit: SNAPSHOT_PAGE_SIZE, after });
      retained.push(...page.data);
      after = page.nextCursor === null ? null : String(page.nextCursor);
    } while (after !== null);
    return retained;
  }

  function compactIfOversized() {
    if (lineCount <= compactAbove) {return;}

    const before = lineCount;
    try {
      const retained = retainedEvents();
      const contents = retained.map((event) => `${JSON.stringify(event)}\n`).join('');
      const { mode } = fs.statSync(resolvedPath);
      // Flush before renaming so a crash leaves either the old or the new log.
      const descriptor = fs.openSync(compactionPath, 'w', mode);
      try {
        fs.writeFileSync(descriptor, contents, 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      fs.renameSync(compactionPath, resolvedPath);
      lineCount = retained.length;
      compactAbove = maxLines;
      logger.info('Compacted indexer event log', {
        path: resolvedPath,
        before,
        after: lineCount,
      });
    } catch (err) {
      // The old log is intact and still being appended to, so ingestion can go
      // on. Wait for another maxEvents lines rather than retry on every append.
      compactAbove = lineCount + maxEvents;
      fs.rmSync(compactionPath, { force: true });
      logger.error('Failed to compact indexer event log', {
        path: resolvedPath,
        lines: before,
        error: err.message,
      });
    }
  }

  function loadEvents() {
    let contents;
    try {
      contents = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {return;}
      throw err;
    }

    const hasTrailingNewline = contents.endsWith('\n');
    const lines = contents.split('\n');
    // Corrupt, blank and truncated lines occupy the file too, so count them all.
    lineCount = hasTrailingNewline || contents.length === 0 ? lines.length - 1 : lines.length;
    if (hasTrailingNewline) {lines.pop();}
    else if (contents.length > 0) {
      lines.pop();
      logger.warn('Ignoring truncated trailing indexer event record', { path: resolvedPath });
    }

    for (const [index, line] of lines.entries()) {
      if (!line.trim()) {continue;}
      try {
        const event = JSON.parse(line);
        if (!event || typeof event !== 'object' || Array.isArray(event)) {
          throw new TypeError('Event record must be a JSON object');
        }
        store.append([event]);
      } catch (err) {
        logger.warn('Ignoring corrupt indexer event record', {
          path: resolvedPath,
          line: index + 1,
          error: err.message,
        });
      }
    }
  }

  function loadCursor() {
    let contents;
    try {
      contents = fs.readFileSync(cursorPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {return;}
      throw err;
    }

    try {
      const parsed = JSON.parse(contents);
      let entries;
      if (typeof parsed === 'string') {
        entries = [[DEFAULT_CURSOR_KEY, parsed]];
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries = Object.entries(parsed);
        if (entries.some(([, cursor]) => typeof cursor !== 'string')) {
          throw new TypeError('Cursor file object values must be JSON strings');
        }
      } else {
        throw new TypeError('Cursor file must contain a JSON string or object');
      }
      for (const [key, cursor] of entries) {
        cursors.set(key, cursor);
        store.setCursor(cursor, key);
      }
    } catch (err) {
      logger.warn('Ignoring corrupt indexer cursor file', {
        path: cursorPath,
        error: err.message,
      });
    }
  }

  function setCursor(cursor, key = DEFAULT_CURSOR_KEY) {
    const resolvedKey = key ?? DEFAULT_CURSOR_KEY;
    const value = String(cursor);
    const payload = Object.fromEntries(cursors);
    payload[resolvedKey] = value;
    const temporaryPath = `${cursorPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(temporaryPath, cursorPath);
    } finally {
      if (fs.existsSync(temporaryPath)) {
        fs.unlinkSync(temporaryPath);
      }
    }
    cursors.set(resolvedKey, value);
    store.setCursor(value, resolvedKey);
  }

  function clear() {
    store.clear();
    cursors.clear();
    fs.writeFileSync(resolvedPath, '', 'utf8');
    lineCount = 0;
    compactAbove = maxLines;
    try {
      fs.unlinkSync(cursorPath);
    } catch (err) {
      if (err.code !== 'ENOENT') {throw err;}
    }
  }

  return {
    append,
    query: store.query,
    getCursor: store.getCursor,
    setCursor,
    listCursorKeys: store.listCursorKeys,
    size: store.size,
    clear,
  };
}

module.exports = { createFileEventStore };

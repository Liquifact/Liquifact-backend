'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const logger = require('../../src/logger');
const { createFileEventStore } = require('../../src/indexer/FileEventStore');
const { DEFAULT_CURSOR_KEY } = require('../../src/indexer/EventStore');

describe('FileEventStore', () => {
  let directory;
  let filePath;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-event-store-'));
    filePath = path.join(directory, 'events.ndjson');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('recovers events and cursor after constructing a new store', () => {
    const first = createFileEventStore({ path: filePath });
    const event = { id: 'evt-1', ledger: 42, data: { investor: 'G123' } };
    expect(first.append([event])).toBe(1);
    first.setCursor('cursor-42');

    const restarted = createFileEventStore({ path: filePath });
    expect(restarted.query()).toEqual({ data: [event], nextCursor: null });
    expect(restarted.getCursor()).toBe('cursor-42');
  });

  test('keeps re-appends idempotent and reapplies the FIFO cap on startup', () => {
    const first = createFileEventStore({ path: filePath, maxEvents: 2 });
    const events = [{ id: 'evt-1' }, { id: 'evt-2' }, { id: 'evt-3' }];

    expect(first.append(events)).toBe(3);
    expect(first.append([{ id: 'evt-3' }])).toBe(0);
    expect(first.query({ limit: 10 }).data.map((event) => event.id)).toEqual(['evt-2', 'evt-3']);

    const restarted = createFileEventStore({ path: filePath, maxEvents: 2 });
    expect(restarted.query({ limit: 10 }).data.map((event) => event.id)).toEqual(['evt-2', 'evt-3']);
    expect(restarted.append([{ id: 'evt-3' }])).toBe(0);
  });

  test('ignores a truncated final record and skips corrupt complete records with warnings', () => {
    fs.writeFileSync(
      filePath,
      `${JSON.stringify({ id: 'evt-1' })}\nnot-json\n{"id":"evt-truncated"`,
      'utf8',
    );
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    try {
      const store = createFileEventStore({ path: filePath });
      expect(store.query().data).toEqual([{ id: 'evt-1' }]);
      expect(warn).toHaveBeenCalledWith(
        'Ignoring corrupt indexer event record',
        expect.objectContaining({ path: filePath, line: 2 }),
      );
      expect(warn).toHaveBeenCalledWith(
        'Ignoring truncated trailing indexer event record',
        expect.objectContaining({ path: filePath }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('atomically writes cursor updates and clears persisted state', () => {
    const store = createFileEventStore({ path: filePath });
    store.setCursor('cursor-1');
    expect(fs.readFileSync(`${filePath}.cursor`, 'utf8')).toBe(
      JSON.stringify({ [DEFAULT_CURSOR_KEY]: 'cursor-1' }),
    );
    expect(fs.readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    store.append([{ id: 'evt-1' }]);
    store.clear();
    expect(store.getCursor()).toBeNull();
    expect(store.size()).toBe(0);
    expect(fs.existsSync(`${filePath}.cursor`)).toBe(false);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('');
  });

  test('persists multiple keyed cursors and restores them after reload', () => {
    const first = createFileEventStore({ path: filePath });
    first.setCursor('cursor-a1', 'chunk:a');
    first.setCursor('cursor-b1', 'chunk:b');

    const restarted = createFileEventStore({ path: filePath });
    expect(restarted.getCursor('chunk:a')).toBe('cursor-a1');
    expect(restarted.getCursor('chunk:b')).toBe('cursor-b1');
    expect(restarted.getCursor()).toBeNull();

    restarted.setCursor('cursor-a2', 'chunk:a');
    const third = createFileEventStore({ path: filePath });
    expect(third.getCursor('chunk:a')).toBe('cursor-a2');
    expect(third.getCursor('chunk:b')).toBe('cursor-b1');
  });

  test('loads a legacy single-string cursor file as the default key and migrates on write', () => {
    fs.writeFileSync(`${filePath}.cursor`, JSON.stringify('legacy-cursor'), 'utf8');
    const store = createFileEventStore({ path: filePath });
    expect(store.getCursor()).toBe('legacy-cursor');

    store.setCursor('next-cursor', 'chunk:a');
    expect(JSON.parse(fs.readFileSync(`${filePath}.cursor`, 'utf8'))).toEqual({
      [DEFAULT_CURSOR_KEY]: 'legacy-cursor',
      'chunk:a': 'next-cursor',
    });

    const restarted = createFileEventStore({ path: filePath });
    expect(restarted.getCursor()).toBe('legacy-cursor');
    expect(restarted.getCursor('chunk:a')).toBe('next-cursor');
  });

  describe('compaction', () => {
    const makeEvents = (from, to) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({ id: `evt-${from + i}`, ledger: from + i }));
    const toLog = (events) => events.map((event) => `${JSON.stringify(event)}\n`).join('');
    const readLog = () => fs.readFileSync(filePath, 'utf8');
    const countLines = () => readLog().split('\n').length - 1;
    const ids = (store) => store.query({ limit: 200 }).data.map((event) => event.id);
    let info;
    let error;

    beforeEach(() => {
      info = jest.spyOn(logger, 'info').mockImplementation(() => {});
      error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('rewrites the log only once it exceeds twice maxEvents and logs the counts', () => {
      const store = createFileEventStore({ path: filePath, maxEvents: 3 });
      store.append(makeEvents(1, 6));
      expect(countLines()).toBe(6);
      expect(info).not.toHaveBeenCalled();

      store.append(makeEvents(7, 7));
      expect(readLog()).toBe(toLog(makeEvents(5, 7)));
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith('Compacted indexer event log', {
        path: filePath,
        before: 7,
        after: 3,
      });
      expect(fs.readdirSync(directory)).toEqual(['events.ndjson']);
    });

    test('stays bounded and reloads in the same order across single and batch appends', () => {
      const store = createFileEventStore({ path: filePath, maxEvents: 3 });
      for (const event of makeEvents(1, 20)) {
        store.append([event]);
        expect(countLines()).toBeLessThanOrEqual(6);
      }
      expect(store.append(makeEvents(18, 50))).toBe(30); // 18-20 are still retained
      expect(countLines()).toBeLessThanOrEqual(6);

      const restarted = createFileEventStore({ path: filePath, maxEvents: 3 });
      expect(ids(restarted)).toEqual(['evt-48', 'evt-49', 'evt-50']);
      expect(ids(restarted)).toEqual(ids(store));
    });

    test('retains every event when the snapshot spans several query pages', () => {
      const events = Array.from({ length: 901 }, (_, i) => ({ id: i + 1 })); // numeric ids
      fs.writeFileSync(filePath, toLog(events), 'utf8');
      createFileEventStore({ path: filePath, maxEvents: 450 });
      expect(readLog()).toBe(toLog(events.slice(-450)));
    });

    test('compacts an oversized log on load, using the default cap', () => {
      const events = makeEvents(1, 20_001);
      fs.writeFileSync(filePath, toLog(events), 'utf8');

      const store = createFileEventStore({ path: filePath });
      expect(store.size()).toBe(10_000);
      expect(readLog()).toBe(toLog(events.slice(-10_000)));
      expect(info).toHaveBeenCalledWith(
        'Compacted indexer event log',
        expect.objectContaining({ before: 20_001, after: 10_000 }),
      );
    });

    test('counts corrupt lines towards the limit and drops them', () => {
      jest.spyOn(logger, 'warn').mockImplementation(() => {});
      fs.writeFileSync(filePath, `bad\nbad\n\nbad\n${toLog(makeEvents(1, 1))}`, 'utf8');
      createFileEventStore({ path: filePath, maxEvents: 2 });
      expect(readLog()).toBe(toLog(makeEvents(1, 1)));
    });

    test('does not rewrite or re-append a log within the limit on load', () => {
      const contents = toLog(makeEvents(1, 6));
      fs.writeFileSync(filePath, contents, 'utf8');
      createFileEventStore({ path: filePath, maxEvents: 3 });
      createFileEventStore({ path: filePath, maxEvents: 3 });
      expect(readLog()).toBe(contents);
      expect(info).not.toHaveBeenCalled();
    });

    test('a crash before the rename leaves the old log intact and recoverable', () => {
      const oldLog = toLog(makeEvents(1, 7));
      fs.writeFileSync(filePath, oldLog, 'utf8');
      // Run in a child process that dies, without cleanup, at the rename.
      const script = `
        const fs = require('fs');
        fs.renameSync = () => process.kill(process.pid, 'SIGKILL');
        require(process.argv[1]).createFileEventStore({ path: process.argv[2], maxEvents: 3 });
      `;
      const child = spawnSync(process.execPath, [
        '-e', script, require.resolve('../../src/indexer/FileEventStore'), filePath,
      ]);
      expect(child.status === 0).toBe(false);
      expect(readLog()).toBe(oldLog);
      expect(fs.readdirSync(directory)).toContain('events.ndjson.compact.tmp');

      const restarted = createFileEventStore({ path: filePath, maxEvents: 3 });
      expect(ids(restarted)).toEqual(['evt-5', 'evt-6', 'evt-7']);
      expect(readLog()).toBe(toLog(makeEvents(5, 7)));
      expect(fs.readdirSync(directory)).toEqual(['events.ndjson']);
    });

    test('keeps the old log and later retries when compaction fails', () => {
      const store = createFileEventStore({ path: filePath, maxEvents: 3 });
      const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk trouble');
      });

      expect(store.append(makeEvents(1, 10))).toBe(10);
      expect(readLog()).toBe(toLog(makeEvents(1, 10)));
      expect(rename).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        'Failed to compact indexer event log',
        expect.objectContaining({ lines: 7, error: 'disk trouble' }),
      );
      expect(fs.readdirSync(directory)).toEqual(['events.ndjson']);

      rename.mockRestore();
      store.append(makeEvents(11, 11));
      expect(readLog()).toBe(toLog(makeEvents(9, 11)));
    });

    test('restarts the line count after clear', () => {
      const store = createFileEventStore({ path: filePath, maxEvents: 3 });
      store.append(makeEvents(1, 6));
      store.clear();
      store.append(makeEvents(7, 12));
      expect(countLines()).toBe(6);
      expect(info).not.toHaveBeenCalled();
    });

    test('ignores a non-array append', () => {
      const store = createFileEventStore({ path: filePath });
      expect(store.append(undefined)).toBe(0);
    });
  });
});

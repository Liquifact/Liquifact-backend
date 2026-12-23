'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createDocumentStore, createFileDocumentStore } = require('../src/data/documentStore');
const { loadConfig } = require('../src/config');

const createBuffer = (id) => Buffer.from(`%PDF-1.4\npdf-content-${id}\n%%EOF`);

const createMeta = (id, buf = createBuffer(id)) => ({
  sha256Hex: crypto.createHash('sha256').update(buf).digest('hex'),
  sizeBytes: buf.length,
  uploadedAt: new Date().toISOString(),
  originalName: `invoice-${id}.pdf`,
});

function runSharedDocumentStoreSuite(name, makeStore) {
  describe(`${name} (shared DocumentStore contract)`, () => {
    let store;
    let cleanup;

    beforeEach(() => {
      const created = makeStore({ maxDocs: 3 });
      store = created.store;
      cleanup = created.cleanup;
    });

    afterEach(() => {
      if (cleanup) { cleanup(); }
    });

    describe('LRU eviction order', () => {
      test('evicts least-recently-used entry when capacity is reached', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        expect(store.size()).toBe(3);

        const evicted = store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(evicted).toBe(true);
        expect(store.size()).toBe(3);
        expect(store.has('INV_0001')).toBe(false);
        expect(store.has('INV_0002')).toBe(true);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });

      test('evicts correct entry with maxDocs=2', () => {
        const small = makeStore({ maxDocs: 2 });
        try {
          small.store.save('INV_0001', createMeta('1'), createBuffer('1'));
          small.store.save('INV_0002', createMeta('2'), createBuffer('2'));

          expect(small.store.size()).toBe(2);

          small.store.save('INV_0003', createMeta('3'), createBuffer('3'));
          expect(small.store.size()).toBe(2);
          expect(small.store.has('INV_0001')).toBe(false);
          expect(small.store.has('INV_0002')).toBe(true);
          expect(small.store.has('INV_0003')).toBe(true);
        } finally {
          if (small.cleanup) { small.cleanup(); }
        }
      });

      test('evicts in LRU order when multiple saves occur', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        store.getMeta('INV_0001');

        store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(store.size()).toBe(3);
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });
    });

  describe('LRU eviction order', () => {
    test('evicts least-recently-used entry when capacity is reached', () => {
      // Fill store to capacity
      store.save('inv-1', createMeta('1'), createBuffer('1'));
      store.save('inv-2', createMeta('2'), createBuffer('2'));
      store.save('inv-3', createMeta('3'), createBuffer('3'));

      expect(store.size()).toBe(3);

      // Add a fourth entry, should evict inv-1 (least recently used)
      const evicted = store.save('inv-4', createMeta('4'), createBuffer('4'));
      expect(evicted).toBe('inv-1');
      expect(store.size()).toBe(3);
      expect(store.has('inv-1')).toBe(false);
      expect(store.has('inv-2')).toBe(true);
      expect(store.has('inv-3')).toBe(true);
      expect(store.has('inv-4')).toBe(true);
    describe('read operations promote recency', () => {
      test('getMeta refreshes recency and prevents eviction', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        const meta = store.getMeta('INV_0001');
        expect(meta).toBeDefined();

        store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });

      test('getBuffer refreshes recency and prevents eviction', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        const buffer = store.getBuffer('INV_0001');
        expect(buffer).toEqual(createBuffer('1'));

        store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });

      test('multiple reads maintain correct LRU order', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        store.getMeta('INV_0002');
        store.getBuffer('INV_0003');

        store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(store.has('INV_0001')).toBe(false);
        expect(store.has('INV_0002')).toBe(true);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });
    });

    describe('save() with existing id', () => {
      test('save of existing id does not evict another entry', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        expect(store.size()).toBe(3);

        const evicted = store.save('INV_0002', createMeta('2-updated'), createBuffer('2-updated'));
        expect(evicted).toBe(false);
        expect(store.size()).toBe(3);

      // Add third entry, should evict inv-1
      const evicted = smallStore.save('inv-3', createMeta('3'), createBuffer('3'));
      expect(evicted).toBe('inv-1');
      expect(smallStore.size()).toBe(2);
      expect(smallStore.has('inv-1')).toBe(false);
      expect(smallStore.has('inv-2')).toBe(true);
      expect(smallStore.has('inv-3')).toBe(true);
    });
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(true);
        expect(store.has('INV_0003')).toBe(true);

        const meta = store.getMeta('INV_0002');
        expect(meta.originalName).toBe('invoice-2-updated.pdf');
      });

      test('save of existing id promotes it to most-recently-used', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        store.save('INV_0001', createMeta('1-updated'), createBuffer('1-updated'));

        store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(true);
        expect(store.has('INV_0004')).toBe(true);
      });
    });

    describe('clear and size', () => {
      test('size returns correct count', () => {
        expect(store.size()).toBe(0);

        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        expect(store.size()).toBe(1);

      // Update existing entry - should not evict
      const evicted = store.save('inv-2', createMeta('2-updated'), createBuffer('2-updated'));
      expect(evicted).toBeNull();
      expect(store.size()).toBe(3);
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        expect(store.size()).toBe(2);

        store.save('INV_0003', createMeta('3'), createBuffer('3'));
        expect(store.size()).toBe(3);
      });

      test('clear removes all entries', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        expect(store.size()).toBe(3);

        store.clear();
        expect(store.size()).toBe(0);
        expect(store.has('INV_0001')).toBe(false);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(false);
      });

      test('clear allows new saves after eviction capacity', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        store.clear();

        const evicted = store.save('INV_0004', createMeta('4'), createBuffer('4'));
        expect(evicted).toBe(false);
        expect(store.size()).toBe(1);
      });
    });

    describe('remove operation', () => {
      test('remove deletes specific entry', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        store.save('INV_0002', createMeta('2'), createBuffer('2'));
        store.save('INV_0003', createMeta('3'), createBuffer('3'));

        store.remove('INV_0002');
        expect(store.size()).toBe(2);
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_0002')).toBe(false);
        expect(store.has('INV_0003')).toBe(true);
      });

      test('remove of non-existent entry is safe', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        expect(store.size()).toBe(1);

        store.remove('INV_9999');
        expect(store.size()).toBe(1);
      });
    });

    describe('has operation', () => {
      test('has returns true for existing entries', () => {
        store.save('INV_0001', createMeta('1'), createBuffer('1'));
        expect(store.has('INV_0001')).toBe(true);
        expect(store.has('INV_9999')).toBe(false);
      });
    });

    describe('getMeta and getBuffer return null for missing entries', () => {
      test('getMeta returns null for missing entry', () => {
        expect(store.getMeta('INV_9999')).toBeNull();
      });

      test('getBuffer returns null for missing entry', () => {
        expect(store.getBuffer('INV_9999')).toBeNull();
      });
    });
  });
}

runSharedDocumentStoreSuite('MemoryDocumentStore', ({ maxDocs }) => ({
  store: createDocumentStore({ maxDocs }),
}));

runSharedDocumentStoreSuite('FileDocumentStore', ({ maxDocs }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-docstore-'));
  return {
    store: createFileDocumentStore({ dir, maxDocs }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
});

describe('FileDocumentStore durability, integrity, and security', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-docstore-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('uploaded PDFs are downloadable after store re-instantiation', () => {
    const buf = createBuffer('persist');
    const meta = createMeta('persist', buf);

    const store1 = createFileDocumentStore({ dir });
    store1.save('INV_0042', meta, buf);

      // Should be able to add new entries without eviction
      const evicted = store.save('inv-4', createMeta('4'), createBuffer('4'));
      expect(evicted).toBeNull();
      expect(store.size()).toBe(1);
    });
  });

  describe('eviction reporting', () => {
    test('filling the store to exactly maxDocs reports no eviction', () => {
      expect(store.save('inv-1', createMeta('1'), createBuffer('1'))).toBeNull();
      expect(store.save('inv-2', createMeta('2'), createBuffer('2'))).toBeNull();
      expect(store.save('inv-3', createMeta('3'), createBuffer('3'))).toBeNull();
      expect(store.size()).toBe(3);
    });

    test('the (maxDocs+1)th upload returns the evicted invoice id', () => {
      store.save('inv-1', createMeta('1'), createBuffer('1'));
      store.save('inv-2', createMeta('2'), createBuffer('2'));
      store.save('inv-3', createMeta('3'), createBuffer('3'));

      expect(store.save('inv-4', createMeta('4'), createBuffer('4'))).toBe('inv-1');
      expect(store.has('inv-1')).toBe(false);
      expect(store.size()).toBe(3);
    });
  });

  describe('remove operation', () => {
    test('remove deletes specific entry', () => {
      store.save('inv-1', createMeta('1'), createBuffer('1'));
      store.save('inv-2', createMeta('2'), createBuffer('2'));
      store.save('inv-3', createMeta('3'), createBuffer('3'));

      store.remove('inv-2');
      expect(store.size()).toBe(2);
      expect(store.has('inv-1')).toBe(true);
      expect(store.has('inv-2')).toBe(false);
      expect(store.has('inv-3')).toBe(true);
    });
    // Verify on-disk layout: <sha256>.pdf and <invoiceId>.json
    expect(fs.existsSync(path.join(dir, `${meta.sha256Hex}.pdf`))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'INV_0042.json'))).toBe(true);

    // Re-instantiate store pointing at the same directory (simulating restart)
    const store2 = createFileDocumentStore({ dir });
    expect(store2.size()).toBe(1);
    expect(store2.has('INV_0042')).toBe(true);
    expect(store2.getMeta('INV_0042')).toEqual(meta);
    expect(store2.getBuffer('INV_0042')).toEqual(buf);
  });

  test('refuses to serve a tampered PDF whose hash does not match metadata', () => {
    const buf = createBuffer('original');
    const meta = createMeta('original', buf);

    const store = createFileDocumentStore({ dir });
    store.save('INV_0099', meta, buf);

    // Tamper with the PDF bytes on disk
    const pdfPath = path.join(dir, `${meta.sha256Hex}.pdf`);
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\ntampered-bytes\n%%EOF'));

    expect(store.getBuffer('INV_0099')).toBeNull();
  });

  test.each([
    '../etc/passwd',
    '..\\windows\\system32',
    'INV/0001',
    'INV_0001/../other',
    '',
    'inv-with-hyphen',
  ])('rejects path-traversal or invalid invoice id: %s', (badId) => {
    const store = createFileDocumentStore({ dir });
    const buf = createBuffer('1');
    const meta = createMeta('1', buf);

    expect(() => store.save(badId, meta, buf)).toThrow(/Invalid invoice ID/);
    expect(() => store.getMeta(badId)).toThrow(/Invalid invoice ID/);
    expect(() => store.getBuffer(badId)).toThrow(/Invalid invoice ID/);
    expect(() => store.has(badId)).toThrow(/Invalid invoice ID/);
    expect(() => store.remove(badId)).toThrow(/Invalid invoice ID/);
  });

  test('config defaults documentStoreDir to null and parses DOCUMENT_STORE_DIR when set', () => {
    const defaultCfg = loadConfig({});
    expect(defaultCfg.documentStoreDir).toBeNull();

    const diskCfg = loadConfig({ DOCUMENT_STORE_DIR: dir });
    expect(diskCfg.documentStoreDir).toBe(dir);
  });
});

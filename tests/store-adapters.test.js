'use strict';

/**
 * Storage Adapter Contract & Persistence Tests.
 *
 * Verifies:
 *  - Both MemoryAdapter and JsonFileAdapter satisfy the full repository contract
 *  - BigInt minor-unit amounts round-trip exactly without truncation or conversion to float
 *  - Duplicate detection (exact & possible) functions accurately across restarts/reloads
 *  - Atomic write and flush behavior in JsonFileAdapter
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { MemoryAdapter, DuplicateInvoiceError } = require('../src/data/memory-adapter');
const { JsonFileAdapter } = require('../src/data/json-file-adapter');
const store = require('../src/data/store');
const contributions = require('../src/data/contributions');
const smes = require('../src/data/smes');

function runContractSuite(adapterName, createAdapter) {
  describe(`Contract Suite: ${adapterName}`, () => {
    let adapter;

    beforeEach(() => {
      adapter = createAdapter();
    });

    afterEach(async () => {
      await adapter.flush();
    });

    test('lists seed invoices and contributions', () => {
      const invoices = adapter.listInvoices();
      expect(invoices.length).toBeGreaterThanOrEqual(4);
      expect(invoices[0].id).toBe('INV_0001');

      const ctbs = adapter.listContributions();
      expect(ctbs.length).toBeGreaterThanOrEqual(3);
    });

    test('getInvoice returns single record by id or undefined if missing', () => {
      const inv = adapter.getInvoice('INV_0001');
      expect(inv).toBeDefined();
      expect(inv.sme).toBe('Acme Components Ltd');

      expect(adapter.getInvoice('INV_MISSING')).toBeUndefined();
    });

    test('createInvoice creates record with money & onChain getters and indexes it', () => {
      const record = adapter.createInvoice({
        sme: 'Test SME Ltd',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Test Buyer',
        amount: 5000,
        currency: 'USDC',
        yieldBps: 500,
        dueDate: '2027-06-30',
        invoiceNumber: 'INV-TEST-001',
      });

      expect(record.id).toMatch(/^INV_\d{4}$/);
      expect(record.amount).toBe('5000');
      expect(record.amountMinor).toBe(50000000000n);
      expect(record.fundedAmount).toBe('0');
      expect(record.fundedAmountMinor).toBe(0n);
      expect(record.onChain).toBe(false);

      const found = adapter.getInvoice(record.id);
      expect(found).toBe(record);
    });

    test('prevents duplicate invoice creation with same SME and invoiceNumber', () => {
      adapter.createInvoice({
        sme: 'Alpha Corp',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Beta Corp',
        amount: 1000,
        currency: 'USDC',
        yieldBps: 500,
        dueDate: '2027-10-01',
        invoiceNumber: 'DUP-001',
      });

      expect(() =>
        adapter.createInvoice({
          sme: 'alpha corp', // case-insensitive check
          smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          debtor: 'Beta Corp',
          amount: 2000,
          currency: 'USDC',
          yieldBps: 500,
          dueDate: '2027-10-01',
          invoiceNumber: 'DUP-001',
        })
      ).toThrow(DuplicateInvoiceError);
    });

    test('funds an open invoice and updates fundedAmount and contributions', () => {
      const inv = adapter.createInvoice({
        sme: 'Funding SME',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Funding Debtor',
        amount: 2000,
        currency: 'USDC',
        yieldBps: 600,
        dueDate: '2027-08-15',
      });

      const investor = 'GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE';
      adapter.fundInvoice(inv, 1000, investor);

      expect(inv.fundedAmount).toBe('1000');
      expect(inv.fundedAmountMinor).toBe(10000000000n);
      expect(inv.status).toBe('open');

      const invCtbs = adapter.listContributionsByInvoice(inv.id);
      expect(invCtbs).toHaveLength(1);
      expect(invCtbs[0].investor).toBe(investor);

      // Fund remainder -> status becomes funded
      adapter.fundInvoice(inv, 1000, investor);
      expect(inv.fundedAmount).toBe('2000');
      expect(inv.status).toBe('funded');
    });

    test('settle and cancel update invoice status', () => {
      const funded = adapter.getInvoice('INV_0003');
      adapter.settleInvoice(funded);
      expect(funded.status).toBe('settled');

      const open = adapter.getInvoice('INV_0001');
      adapter.cancelInvoice(open);
      expect(open.status).toBe('cancelled');
    });

    test('settling stores payout allocations and claims update them', () => {
      const funded = adapter.getInvoice('INV_0003');
      expect(adapter.listPayoutsByInvoice(funded.id)).toEqual([]);
      adapter.settleInvoice(funded, { protocolFeeBps: 50 });

      const [row] = adapter.listPayoutsByInvoice(funded.id);
      // 42000 + 3024 coupon = 45024 gross; 0.5% fee = 225.12.
      expect(row).toMatchObject({ feeMinor: 2251200000n, payoutMinor: 447988800000n, claimed: false });
      expect(adapter.getPayout(funded.id, 'GNOBODY')).toBeUndefined();

      adapter.markPayoutClaimed(row, { txHash: 'tx' });
      expect(adapter.getPayout(funded.id, row.investor)).toMatchObject({
        claimed: true, claimedAt: expect.any(String), claimTxHash: 'tx',
      });

      adapter.reset();
      expect(adapter.listPayoutsByInvoice(funded.id)).toEqual([]);
    });

    test('linkEscrow links contractId and rejects conflicts', () => {
      const inv = adapter.createInvoice({
        sme: 'Escrow SME',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Escrow Debtor',
        amount: 300,
        currency: 'XLM',
        yieldBps: 500,
        dueDate: '2027-09-01',
      });

      const contractA = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      const result = adapter.linkEscrow(inv, contractA);
      expect(result).toBeNull();
      expect(inv.escrowContractId).toBe(contractA);
      expect(inv.onChain).toBe(true);

      // Already linked to different contract
      const contractB = 'CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
      expect(adapter.linkEscrow(inv, contractB)).toBe('ALREADY_LINKED');
    });

    test('creates, retrieves, lists, and reviews SMEs with detached copies', () => {
      const smeA = adapter.createSme({
        legalName: 'Alpha Exports Ltd',
        registrationNumber: 'REG-100',
        country: 'GB',
        stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        contactEmail: 'alpha@exports.test',
      });
      const smeB = adapter.createSme({
        legalName: 'Beta Imports Ltd',
        registrationNumber: 'REG-200',
        country: 'US',
        stellarAddress: 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC',
        contactEmail: 'beta@imports.test',
      });

      expect(smeA.id).toMatch(/^SME_/);
      expect(smeA.status).toBe('pending');
      expect(smeA.reviewHistory).toEqual([]);
      expect(adapter.getSme('SME_missing')).toBeNull();

      // Mutating returned copy must not leak into adapter state
      smeA.legalName = 'Mutated';
      smeA.reviewHistory.push({ decision: 'tampered' });
      const fetched = adapter.getSme(smeA.id);
      expect(fetched.legalName).toBe('Alpha Exports Ltd');
      expect(fetched.reviewHistory).toEqual([]);

      const reviewEntry = {
        decision: 'verify',
        note: 'KYB approved',
        reviewedAt: '2026-12-01T00:00:00.000Z',
      };
      const updated = adapter.updateSmeReview(smeA.id, 'verified', reviewEntry);
      reviewEntry.note = 'Tampered after call';
      expect(updated.status).toBe('verified');
      expect(updated.reviewHistory).toEqual([
        { decision: 'verify', note: 'KYB approved', reviewedAt: '2026-12-01T00:00:00.000Z' },
      ]);
      expect(adapter.updateSmeReview('SME_missing', 'verified', reviewEntry)).toBeNull();

      const verified = adapter.listSmes({ status: 'verified' });
      expect(verified.data).toHaveLength(1);
      expect(verified.data[0].id).toBe(smeA.id);
      expect(verified.nextCursor).toBeNull();

      const page1 = adapter.listSmes({ limit: 1 });
      expect(page1.data.map((s) => s.id)).toEqual([smeA.id]);
      expect(page1.nextCursor).toBe(smeA.id);

      const page2 = adapter.listSmes({ limit: 1, cursor: page1.nextCursor });
      expect(page2.data.map((s) => s.id)).toEqual([smeB.id]);
      expect(page2.nextCursor).toBeNull();

      expect(() => adapter.listSmes({ cursor: 'SME_unknown' })).toThrow(
        expect.objectContaining({ code: 'INVALID_CURSOR' }),
      );
    });

    test('enforces SME registration and Stellar address uniqueness', () => {
      adapter.createSme({
        legalName: 'Unique Corp',
        registrationNumber: 'ABC-123',
        country: 'GB',
        stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        contactEmail: 'unique@corp.test',
      });

      expect(() =>
        adapter.createSme({
          legalName: 'Dup Reg Corp',
          registrationNumber: 'abc-123',
          country: 'GB',
          stellarAddress: 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC',
          contactEmail: 'dup1@corp.test',
        }),
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));

      expect(() =>
        adapter.createSme({
          legalName: 'Dup Addr Corp',
          registrationNumber: 'XYZ-999',
          country: 'GB',
          stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          contactEmail: 'dup2@corp.test',
        }),
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));
    });

    test('resetSmes and reset clear SMEs and uniqueness indexes', () => {
      const input = {
        legalName: 'Resettable SME',
        registrationNumber: 'RST-001',
        country: 'GB',
        stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        contactEmail: 'reset@sme.test',
      };
      const created = adapter.createSme(input);
      const invoiceCountBefore = adapter.listInvoices().length;

      adapter.resetSmes();
      expect(adapter.getSme(created.id)).toBeNull();
      expect(adapter.listSmes().data).toEqual([]);
      expect(adapter.listInvoices()).toHaveLength(invoiceCountBefore);

      const recreated = adapter.createSme(input);
      expect(recreated.id).toMatch(/^SME_/);

      adapter.reset();
      expect(adapter.getSme(recreated.id)).toBeNull();
      expect(adapter.listSmes().data).toEqual([]);
      expect(adapter.createSme(input).id).toMatch(/^SME_/);
    });
  });
}

describe('Storage Adapters', () => {
  let tmpDir;
  let tmpFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquifact-storage-'));
    tmpFile = path.join(tmpDir, 'data.json');
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  runContractSuite('MemoryAdapter', () => new MemoryAdapter());
  runContractSuite('JsonFileAdapter', () => new JsonFileAdapter({ filePath: tmpFile }));

  describe('JsonFileAdapter Restart & Persistence Round-Trip', () => {
    test('exact BigInt amounts and invoices round-trip across restarts', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });

      const document = {
        filename: 'persist-100.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        sha256: 'a'.repeat(64),
        uploadedAt: '2026-12-01T10:00:00.000Z',
      };

      const newInv = adapter1.createInvoice({
        sme: 'Persistence SME',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        smeId: 'SME_PERSIST_1',
        createdBy: 'lf_owner_key',
        version: 3,
        debtor: 'Persistence Debtor',
        amount: '1234567.8901234',
        currency: 'USDC',
        yieldBps: 750,
        dueDate: '2027-11-20',
        invoiceNumber: 'PERSIST-100',
        document,
      });

      // BigInt minor unit check: 1234567.8901234 * 10^7 = 12345678901234n
      expect(newInv.amountMinor).toBe(12345678901234n);

      await adapter1.flush();
      expect(fs.existsSync(tmpFile)).toBe(true);

      const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(raw.schemaVersion).toBe(1);
      const stored = raw.invoices.find((inv) => inv.id === newInv.id);
      expect(stored.amountMinor).toBe('12345678901234');
      expect(stored.fundedAmountMinor).toBe('0');
      expect(stored).not.toHaveProperty('amount');
      expect(stored).not.toHaveProperty('fundedAmount');
      expect(stored).not.toHaveProperty('onChain');

      // Simulate process restart by instantiating fresh adapter pointing to same file
      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });

      const reloadedInv = adapter2.getInvoice(newInv.id);
      expect(reloadedInv).toBeDefined();
      expect(reloadedInv.amountMinor).toBe(12345678901234n);
      expect(typeof reloadedInv.amountMinor).toBe('bigint');
      expect(reloadedInv.amount).toBe('1234567.8901234');
      expect(reloadedInv.invoiceNumber).toBe('PERSIST-100');
      expect(reloadedInv.createdBy).toBe('lf_owner_key');
      expect(reloadedInv.smeId).toBe('SME_PERSIST_1');
      expect(reloadedInv.version).toBe(3);
      expect(reloadedInv.document).toEqual(document);
      expect(reloadedInv.onChain).toBe(false);
    });

    test('loads legacy files without schemaVersion', () => {
      const legacy = {
        invoices: [
          {
            id: 'INV_9001',
            sme: 'Legacy SME',
            smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
            smeId: 'SME_LEGACY',
            createdBy: 'legacy_key',
            version: 2,
            debtor: 'Legacy Debtor',
            currency: 'USDC',
            yieldBps: 500,
            dueDate: '2027-01-01',
            status: 'open',
            escrowContractId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            invoiceNumber: 'LEGACY-1',
            document: { filename: 'legacy.pdf', mimeType: 'application/pdf' },
            amountMinor: '1000000000',
            fundedAmountMinor: '0',
          },
        ],
        contributions: [],
      };
      fs.writeFileSync(tmpFile, JSON.stringify(legacy), 'utf8');

      const adapter = new JsonFileAdapter({ filePath: tmpFile });
      const inv = adapter.getInvoice('INV_9001');

      expect(inv).toBeDefined();
      expect(inv.amountMinor).toBe(1000000000n);
      expect(inv.amount).toBe('100');
      expect(inv.fundedAmount).toBe('0');
      expect(inv.createdBy).toBe('legacy_key');
      expect(inv.smeId).toBe('SME_LEGACY');
      expect(inv.version).toBe(2);
      expect(inv.invoiceNumber).toBe('LEGACY-1');
      expect(inv.document).toEqual({ filename: 'legacy.pdf', mimeType: 'application/pdf' });
    });

    test('payout allocations round-trip across restarts and default to empty in older files', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
      adapter1.settleInvoice(adapter1.getInvoice('INV_0003'), { protocolFeeBps: 33 });
      adapter1.markPayoutClaimed(adapter1.listPayoutsByInvoice('INV_0003')[0], { txHash: 'tx' });
      await adapter1.flush();

      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter2.payoutAllocations).toEqual(adapter1.payoutAllocations);
      expect(typeof adapter2.listPayoutsByInvoice('INV_0003')[0].payoutMinor).toBe('bigint');

      const older = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      delete older.payoutAllocations;
      fs.writeFileSync(tmpFile, JSON.stringify(older));
      const adapter3 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter3.getInvoice('INV_0003').status).toBe('settled');
      expect(adapter3.listPayoutsByInvoice('INV_0003')).toEqual([]);
    });

    test('refunds and their completion survive restarts', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
      const inv = adapter1.getInvoice('INV_0002');
      adapter1.fundInvoice(inv, '0.0000001', 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5');
      adapter1.cancelInvoice(inv, { source: 'chain' });
      const [first, second] = adapter1.listRefundsByInvoice(inv.id);
      adapter1.completeRefund(inv.id, first.id);
      await adapter1.flush();

      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
      const reloaded = adapter2.listRefundsByInvoice(inv.id);
      expect(reloaded.map((r) => ({ ...r }))).toEqual([{ ...first }, { ...second }]);
      expect(reloaded.map((r) => [r.amountMinor, r.amount, r.status, r.source])).toEqual([
        [180000000000n, '18000', 'completed', 'chain'],
        [1n, '0.0000001', 'pending', 'chain'],
      ]);

      // Records loaded from disk stay mutable, and new ids do not collide.
      expect(adapter2.completeRefund(inv.id, second.id).status).toBe('completed');
      adapter2.cancelInvoice(adapter2.getInvoice('INV_0003'));
      expect(adapter2.listRefundsByInvoice('INV_0003')[0].id).toBe('RFD_0003');
      await adapter2.flush();
    });

    test('loads data files written before refunds existed', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
      await adapter1.flush();
      const { refunds, ...legacy } = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(refunds).toEqual([]);
      legacy.invoices[0].sme = 'Legacy SME';
      fs.writeFileSync(tmpFile, JSON.stringify(legacy));

      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter2.getInvoice('INV_0001').sme).toBe('Legacy SME');
      expect(adapter2.listRefundsByInvoice('INV_0001')).toEqual([]);
    });

    test('duplicate-invoice detection works after file reload', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });

      adapter1.createInvoice({
        sme: 'Unique SME',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Unique Debtor',
        amount: 2500,
        currency: 'USDC',
        yieldBps: 600,
        dueDate: '2027-12-01',
        invoiceNumber: 'INV-UNIQUE-99',
      });

      await adapter1.flush();

      // Restart
      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });

      // Attempt duplicate
      expect(() =>
        adapter2.createInvoice({
          sme: 'unique sme',
          smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          debtor: 'Different Debtor',
          amount: 3000,
          currency: 'USDC',
          yieldBps: 600,
          dueDate: '2027-12-01',
          invoiceNumber: 'INV-UNIQUE-99',
        })
      ).toThrow(DuplicateInvoiceError);
    });

    test('facade store and contributions seamlessly use configured adapter', async () => {
      const fileAdapter = new JsonFileAdapter({ filePath: tmpFile });
      store.setAdapter(fileAdapter);

      try {
        const created = store.create({
          sme: 'Facade SME',
          smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          debtor: 'Facade Debtor',
          amount: 1500,
          currency: 'USDC',
          yieldBps: 500,
          dueDate: '2027-05-01',
        });

        expect(store.get(created.id)).toBeDefined();

        store.fund(created, 500, 'GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE');
        expect(contributions.sumForInvoice(created.id)).toBe(5000000000n);

        const createdSme = smes.createSme({
          legalName: 'Facade SME Ltd',
          registrationNumber: 'FAC-001',
          country: 'GB',
          stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          contactEmail: 'facade@sme.test',
        });
        smes.updateSmeReview(createdSme.id, 'verified', {
          decision: 'verify',
          note: 'Facade verified',
          reviewedAt: '2026-12-01T12:00:00.000Z',
        });

        await store.flush();

        const reloadedAdapter = new JsonFileAdapter({ filePath: tmpFile });
        store.setAdapter(reloadedAdapter);
        const reloadedSme = smes.getSme(createdSme.id);
        expect(reloadedSme).toMatchObject({
          id: createdSme.id,
          status: 'verified',
          reviewHistory: [{ decision: 'verify', note: 'Facade verified', reviewedAt: '2026-12-01T12:00:00.000Z' }],
        });
      } finally {
        // Reset back to default memory adapter for other tests
        store.resetAdapter();
      }
    });

    test('SMEs and review history survive restarts and duplicate detection works after reload', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
      const created = adapter1.createSme({
        legalName: 'Persisted KYB Ltd',
        registrationNumber: 'KYB-42',
        country: 'GB',
        stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        contactEmail: 'kyb@persisted.test',
      });
      adapter1.updateSmeReview(created.id, 'verified', {
        decision: 'verify',
        note: 'Verified docs',
        reviewedAt: '2026-12-01T10:00:00.000Z',
      });
      await adapter1.flush();

      const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(raw.smes).toHaveLength(1);
      expect(raw.smes[0].id).toBe(created.id);

      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
      const reloaded = adapter2.getSme(created.id);
      expect(reloaded).toEqual({
        ...created,
        status: 'verified',
        reviewHistory: [
          { decision: 'verify', note: 'Verified docs', reviewedAt: '2026-12-01T10:00:00.000Z' },
        ],
      });

      // Duplicate registration (case-insensitive) and Stellar address are rejected after reload
      expect(() =>
        adapter2.createSme({
          legalName: 'Dup Reg After Reload',
          registrationNumber: 'kyb-42',
          country: 'GB',
          stellarAddress: 'GBTUJNOF2WAAUPKCJHBB76ID5HGN6KMTUG43F3Z344T7QRTP7B7TVPVC',
          contactEmail: 'dup1@persisted.test',
        }),
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));

      expect(() =>
        adapter2.createSme({
          legalName: 'Dup Addr After Reload',
          registrationNumber: 'KYB-999',
          country: 'GB',
          stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
          contactEmail: 'dup2@persisted.test',
        }),
      ).toThrow(expect.objectContaining({ code: 'SME_DUPLICATE' }));

      // Additional review transitions persist across subsequent reloads
      adapter2.updateSmeReview(created.id, 'suspended', {
        decision: 'suspend',
        note: 'Compliance hold',
        reviewedAt: '2026-12-02T10:00:00.000Z',
      });
      await adapter2.flush();

      const adapter3 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter3.getSme(created.id).status).toBe('suspended');
      expect(adapter3.getSme(created.id).reviewHistory).toHaveLength(2);
    });

    test('loads data files written before smes existed', async () => {
      const adapter1 = new JsonFileAdapter({ filePath: tmpFile });
      await adapter1.flush();
      const { smes: persistedSmes, ...legacy } = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(persistedSmes).toEqual([]);
      legacy.invoices[0].sme = 'Legacy Pre-SME File';
      fs.writeFileSync(tmpFile, JSON.stringify(legacy));

      const adapter2 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter2.getInvoice('INV_0001').sme).toBe('Legacy Pre-SME File');
      expect(adapter2.listSmes()).toEqual({ data: [], nextCursor: null });

      const added = adapter2.createSme({
        legalName: 'Post-Migration SME',
        registrationNumber: 'MIG-001',
        country: 'GB',
        stellarAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        contactEmail: 'mig@sme.test',
      });
      await adapter2.flush();

      const adapter3 = new JsonFileAdapter({ filePath: tmpFile });
      expect(adapter3.getSme(added.id)).toEqual(added);
    });
  });

  describe('Corrupt DATA_FILE recovery', () => {
    test('quarantines corrupt bytes and fails by default', () => {
      fs.writeFileSync(tmpFile, '{"invoices": [', 'utf8');
      const original = fs.readFileSync(tmpFile, 'utf8');
      expect(() => new JsonFileAdapter({ filePath: tmpFile })).toThrow(/DATA_FILE is unreadable/);
      const quarantined = fs.readdirSync(path.dirname(tmpFile)).find((name) => name.startsWith(path.basename(tmpFile) + '.corrupt-'));
      expect(quarantined).toBeDefined();
      expect(fs.readFileSync(path.join(path.dirname(tmpFile), quarantined), 'utf8')).toBe(original);
      expect(fs.existsSync(tmpFile)).toBe(false);
    });
    test('reseed mode preserves corrupt bytes and creates a fresh data file', () => {
      fs.writeFileSync(tmpFile, '{"invoices": [', 'utf8');
      const original = fs.readFileSync(tmpFile, 'utf8');
      const adapter = new JsonFileAdapter({ filePath: tmpFile, onCorrupt: 'reseed' });
      expect(adapter.listInvoices()).toHaveLength(4);
      expect(fs.readFileSync(tmpFile, 'utf8')).not.toBe(original);
      const quarantined = fs.readdirSync(path.dirname(tmpFile)).find((name) => name.startsWith(path.basename(tmpFile) + '.corrupt-'));
      expect(quarantined).toBeDefined();
      expect(fs.readFileSync(path.join(path.dirname(tmpFile), quarantined), 'utf8')).toBe(original);
    });
  });

  describe('Demo Seed Data (SEED_DEMO_DATA)', () => {
    test('MemoryAdapter starts empty and reset() stays empty when seeding is disabled', () => {
      const adapter = new MemoryAdapter({ seedDemoData: false });
      expect(adapter.listInvoices()).toHaveLength(0);
      expect(adapter.listContributions()).toHaveLength(0);

      adapter.reset();
      expect(adapter.listInvoices()).toHaveLength(0);
      expect(adapter.listContributions()).toHaveLength(0);
    });

    test('MemoryAdapter reset() restores demo seed data when seeding is enabled', () => {
      const adapter = new MemoryAdapter({ seedDemoData: true });
      expect(adapter.listInvoices()).toHaveLength(4);
      expect(adapter.listContributions()).toHaveLength(3);

      adapter.createInvoice({
        sme: 'Reset SME',
        smeAddress: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5',
        debtor: 'Reset Debtor',
        amount: 100,
        currency: 'USDC',
        yieldBps: 500,
        dueDate: '2027-06-30',
      });
      adapter.reset();

      expect(adapter.listInvoices()).toHaveLength(4);
      expect(adapter.getInvoice('INV_0001')).toBeDefined();
      expect(adapter.listContributions()).toHaveLength(3);
    });

    test('JsonFileAdapter writes empty data to a new DATA_FILE when seeding is disabled', () => {
      const adapter = new JsonFileAdapter({ filePath: tmpFile, seedDemoData: false });
      expect(adapter.listInvoices()).toHaveLength(0);
      expect(adapter.listContributions()).toHaveLength(0);

      const persisted = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(persisted.invoices).toEqual([]);
      expect(persisted.contributions).toEqual([]);
    });

    test('JsonFileAdapter writes demo data to a new DATA_FILE when seeding is enabled', () => {
      const adapter = new JsonFileAdapter({ filePath: tmpFile, seedDemoData: true });
      expect(adapter.listInvoices()).toHaveLength(4);
      expect(adapter.listContributions()).toHaveLength(3);

      const persisted = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      expect(persisted.invoices).toHaveLength(4);
      expect(persisted.contributions).toHaveLength(3);
    });

    test('adapters default to config.seedDemoData when no option is passed', () => {
      jest.isolateModules(() => {
        jest.doMock('../src/config', () => ({
          contractId: 'CDQCKR2YU6IVQ4GYPBMXBPZ4FGFQB5H25AI7ZSETHS2CZ5ZRCWQDSO6P',
          seedDemoData: false,
        }));
        const { MemoryAdapter: ConfiguredMemoryAdapter } = require('../src/data/memory-adapter');
        const adapter = new ConfiguredMemoryAdapter();
        expect(adapter.listInvoices()).toHaveLength(0);
        expect(adapter.listContributions()).toHaveLength(0);
        jest.dontMock('../src/config');
      });
    });
  });
});

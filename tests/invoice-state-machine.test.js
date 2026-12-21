'use strict';

const { authHeader } = require('./helpers/auth');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const store = require('../src/data/store');
const { MemoryAdapter } = require('../src/data/memory-adapter');
const { ApiError } = require('../src/errors');
const invoicesRouter = require('../src/routes/invoices');
const invoiceDocumentRouter = require('../src/routes/invoiceDocument');
const investorsRouter = require('../src/routes/investors');
const {
  STATUS,
  STATUSES,
  ACTION,
  ACTIONS,
  TRANSITIONS,
  InvalidStateTransitionError,
  isValidStatus,
  canTransition,
  assertTransition,
  isTerminal,
  allowedActions,
} = require('../src/domain/invoice-state');

function createTestApp() {
  const testApp = express();
  testApp.use(express.json());
  testApp.use('/api/invoices', invoicesRouter);
  testApp.use('/api/invoices/:id/document', invoiceDocumentRouter);
  testApp.use('/api/investors', investorsRouter);
  testApp.use((err, req, res, _next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).type('application/problem+json').json(err.toProblem(req));
    }
    return res.status(500).json({ error: err.message });
  });
  return testApp;
}

const app = createTestApp();

const INVESTOR_A = 'GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE';
const SME_ADDR = 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
const MINIMAL_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');

/**
 * Deterministic PRNG (Mulberry32) for reproducible property-based tests.
 *
 * @param {number} seed 32-bit unsigned integer seed
 * @returns {() => number} uniform float in [0, 1)
 */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeInvoice(adapter, overrides = {}) {
  return adapter.createInvoice({
    sme: 'State Machine Test SME',
    smeAddress: SME_ADDR,
    debtor: 'State Machine Debtor',
    amount: 1000,
    currency: 'USDC',
    yieldBps: 750,
    dueDate: '2027-12-31',
    ...overrides,
  });
}

describe('Central Invoice State Machine (src/domain/invoice-state.js)', () => {
  describe('table structure and helpers', () => {
    test('STATUSES, ACTIONS, and TRANSITIONS are frozen and self-consistent', () => {
      expect(Object.isFrozen(STATUS)).toBe(true);
      expect(Object.isFrozen(STATUSES)).toBe(true);
      expect(Object.isFrozen(ACTION)).toBe(true);
      expect(Object.isFrozen(ACTIONS)).toBe(true);
      expect(Object.isFrozen(TRANSITIONS)).toBe(true);

      expect(STATUSES).toEqual(['open', 'funded', 'settled', 'cancelled']);
      expect(Object.keys(TRANSITIONS)).toEqual(STATUSES);

      for (const status of STATUSES) {
        expect(Object.isFrozen(TRANSITIONS[status])).toBe(true);
        for (const [action, target] of Object.entries(TRANSITIONS[status])) {
          expect(ACTIONS).toContain(action);
          expect(STATUSES).toContain(target);
        }
      }
    });

    test('isValidStatus recognises only defined statuses', () => {
      for (const status of STATUSES) {
        expect(isValidStatus(status)).toBe(true);
      }
      for (const invalid of ['pending', 'approved', '', null, undefined, 42, {}]) {
        expect(isValidStatus(invalid)).toBe(false);
      }
    });

    test('isTerminal identifies terminal states accurately', () => {
      expect(isTerminal(STATUS.OPEN)).toBe(false);
      expect(isTerminal(STATUS.FUNDED)).toBe(false);
      expect(isTerminal(STATUS.SETTLED)).toBe(true);
      expect(isTerminal(STATUS.CANCELLED)).toBe(true);
      expect(isTerminal('unknown')).toBe(false);
      expect(isTerminal(undefined)).toBe(false);
    });

    test('allowedActions matches transition table keys', () => {
      expect(allowedActions(STATUS.OPEN)).toEqual([ACTION.FUND, ACTION.UPLOAD_DOCUMENT, ACTION.CANCEL]);
      expect(allowedActions(STATUS.FUNDED)).toEqual([ACTION.SETTLE, ACTION.CANCEL]);
      expect(allowedActions(STATUS.SETTLED)).toEqual([]);
      expect(allowedActions(STATUS.CANCELLED)).toEqual([]);
      expect(allowedActions('unknown')).toEqual([]);
    });
  });

  describe('exhaustive (status, action) transition matrix', () => {
    const EXPECTED = {
      open: {
        fund: 'funded',
        upload_document: 'open',
        settle: null,
        cancel: 'cancelled',
      },
      funded: {
        fund: null,
        upload_document: null,
        settle: 'settled',
        cancel: 'cancelled',
      },
      settled: {
        fund: null,
        upload_document: null,
        settle: null,
        cancel: null,
      },
      cancelled: {
        fund: null,
        upload_document: null,
        settle: null,
        cancel: null,
      },
    };

    const pairs = STATUSES.flatMap((status) => ACTIONS.map((action) => [status, action, EXPECTED[status][action]]));

    test.each(pairs)(
      '(%s, %s) -> %s',
      (status, action, expectedTarget) => {
        const allowed = expectedTarget !== null;
        expect(canTransition(status, action)).toBe(allowed);

        if (allowed) {
          expect(assertTransition(status, action)).toBe(expectedTarget);
        } else {
          let thrown;
          try {
            assertTransition(status, action);
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(InvalidStateTransitionError);
          expect(thrown).toBeInstanceOf(ApiError);
          expect(thrown.name).toBe('InvalidStateTransitionError');
          expect(thrown.status).toBe(409);
          expect(thrown.code).toBe('INVALID_STATE_TRANSITION');
          expect(thrown.from).toBe(status);
          expect(thrown.action).toBe(action);

          const problem = thrown.toProblem({ originalUrl: '/api/invoices/INV_0001/test' });
          expect(problem.status).toBe(409);
          expect(problem.code).toBe('INVALID_STATE_TRANSITION');
          expect(problem.detail).toContain(status);
          expect(problem.detail).toContain(action);
        }
      },
    );

    test('rejects unknown statuses and unknown actions with InvalidStateTransitionError', () => {
      expect(canTransition('unknown', ACTION.FUND)).toBe(false);
      expect(canTransition(STATUS.OPEN, 'unknown_action')).toBe(false);
      expect(canTransition(null, ACTION.CANCEL)).toBe(false);
      expect(canTransition(STATUS.OPEN, null)).toBe(false);

      expect(() => assertTransition('unknown', ACTION.FUND)).toThrow(InvalidStateTransitionError);
      expect(() => assertTransition(STATUS.OPEN, 'unknown_action')).toThrow(InvalidStateTransitionError);
      expect(() => assertTransition(undefined, ACTION.SETTLE)).toThrow(InvalidStateTransitionError);
    });
  });

  describe('store mutators refuse illegal transitions', () => {
    beforeEach(() => {
      store.reset();
    });

    function createInStatus(targetStatus) {
      const inv = store.create({
        sme: 'Mutator Test SME',
        smeAddress: SME_ADDR,
        debtor: 'Mutator Test Debtor',
        amount: 1000,
        currency: 'USDC',
        yieldBps: 800,
        dueDate: '2027-12-31',
      });
      if (targetStatus === STATUS.OPEN) {
        return inv;
      }
      if (targetStatus === STATUS.FUNDED) {
        return store.fund(inv, 1000, INVESTOR_A);
      }
      if (targetStatus === STATUS.SETTLED) {
        store.fund(inv, 1000, INVESTOR_A);
        return store.settle(inv);
      }
      if (targetStatus === STATUS.CANCELLED) {
        return store.cancel(inv);
      }
      throw new Error(`Unexpected status: ${targetStatus}`);
    }

    test('open invoice: allows partial fund, full fund, and cancel; refuses settle', () => {
      const inv = createInStatus(STATUS.OPEN);
      expect(() => store.settle(inv)).toThrow(InvalidStateTransitionError);
      expect(inv.status).toBe(STATUS.OPEN);

      store.fund(inv, 400, INVESTOR_A);
      expect(inv.status).toBe(STATUS.OPEN);
      expect(inv.fundedAmount).toBe('400');

      store.fund(inv, 600, INVESTOR_A);
      expect(inv.status).toBe(STATUS.FUNDED);
      expect(inv.fundedAmount).toBe('1000');

      const openToCancel = createInStatus(STATUS.OPEN);
      store.cancel(openToCancel);
      expect(openToCancel.status).toBe(STATUS.CANCELLED);
    });

    test('funded invoice: allows settle and cancel; refuses fund without mutating state', () => {
      const inv1 = createInStatus(STATUS.FUNDED);
      expect(() => store.fund(inv1, 1, INVESTOR_A)).toThrow(InvalidStateTransitionError);
      expect(inv1.status).toBe(STATUS.FUNDED);
      expect(inv1.fundedAmount).toBe('1000');

      store.settle(inv1);
      expect(inv1.status).toBe(STATUS.SETTLED);

      const inv2 = createInStatus(STATUS.FUNDED);
      store.cancel(inv2);
      expect(inv2.status).toBe(STATUS.CANCELLED);
    });

    test.each([STATUS.SETTLED, STATUS.CANCELLED])(
      'terminal status (%s): refuses fund, settle, and cancel without mutating state',
      (terminalStatus) => {
        const inv = createInStatus(terminalStatus);
        const fundedBefore = inv.fundedAmountMinor;

        for (const attempt of [
          () => store.fund(inv, 100, INVESTOR_A),
          () => store.settle(inv),
          () => store.cancel(inv),
        ]) {
          let thrown;
          try {
            attempt();
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(InvalidStateTransitionError);
          expect(thrown.status).toBe(409);
          expect(thrown.code).toBe('INVALID_STATE_TRANSITION');
          expect(inv.status).toBe(terminalStatus);
          expect(inv.fundedAmountMinor).toBe(fundedBefore);
        }
      },
    );

    test('MemoryAdapter mutators also enforce transitions directly', () => {
      const adapter = new MemoryAdapter();
      const inv = makeInvoice(adapter);

      expect(() => adapter.settleInvoice(inv)).toThrow(InvalidStateTransitionError);
      adapter.cancelInvoice(inv);
      expect(inv.status).toBe(STATUS.CANCELLED);

      expect(() => adapter.fundInvoice(inv, 100, INVESTOR_A)).toThrow(InvalidStateTransitionError);
      expect(() => adapter.settleInvoice(inv)).toThrow(InvalidStateTransitionError);
      expect(() => adapter.cancelInvoice(inv)).toThrow(InvalidStateTransitionError);
      expect(inv.status).toBe(STATUS.CANCELLED);
    });
  });

  describe('property test: no randomized sequence of actions reaches an illegal state', () => {
    test('250 randomized action sequences preserve all state machine invariants', () => {
      const rng = mulberry32(0x1100fac7);
      const TRIALS = 250;
      const MAX_STEPS = 20;
      const adapter = new MemoryAdapter();

      for (let trial = 0; trial < TRIALS; trial += 1) {
        const faceValue = 100 + Math.floor(rng() * 900);
        const inv = makeInvoice(adapter, { amount: faceValue });
        let enteredTerminal = false;
        let terminalStatus = null;

        for (let step = 0; step < MAX_STEPS; step += 1) {
          const prevStatus = inv.status;
          const prevFunded = inv.fundedAmountMinor;
          expect(isValidStatus(prevStatus)).toBe(true);

          if (enteredTerminal) {
            expect(inv.status).toBe(terminalStatus);
          }

          // Pick a random action, including partial vs full funding
          const roll = rng();
          let action;
          let fundAmount = null;
          if (roll < 0.3) {
            action = ACTION.FUND;
            const rem = store.remaining(inv);
            // Partial fund when remaining > 1 minor unit, otherwise full remaining
            fundAmount = rem > 1n ? rem / 2n : (rem > 0n ? rem : 1n);
          } else if (roll < 0.55) {
            action = ACTION.FUND;
            const rem = store.remaining(inv);
            fundAmount = rem > 0n ? rem : 1n;
          } else if (roll < 0.72) {
            action = ACTION.SETTLE;
          } else if (roll < 0.88) {
            action = ACTION.CANCEL;
          } else {
            action = ACTION.UPLOAD_DOCUMENT;
          }

          const shouldSucceed = canTransition(prevStatus, action);

          if (action === ACTION.UPLOAD_DOCUMENT) {
            if (shouldSucceed) {
              expect(assertTransition(prevStatus, action)).toBe(STATUS.OPEN);
            } else {
              expect(() => assertTransition(prevStatus, action)).toThrow(InvalidStateTransitionError);
            }
            expect(inv.status).toBe(prevStatus);
          } else if (shouldSucceed) {
            if (action === ACTION.FUND) {
              adapter.fundInvoice(inv, fundAmount, INVESTOR_A);
              expect(inv.fundedAmountMinor).toBe(prevFunded + fundAmount);
              const expectedStatus = inv.fundedAmountMinor >= inv.amountMinor ? STATUS.FUNDED : STATUS.OPEN;
              expect(inv.status).toBe(expectedStatus);
            } else if (action === ACTION.SETTLE) {
              adapter.settleInvoice(inv);
              expect(inv.status).toBe(TRANSITIONS[prevStatus][ACTION.SETTLE]);
            } else if (action === ACTION.CANCEL) {
              adapter.cancelInvoice(inv);
              expect(inv.status).toBe(TRANSITIONS[prevStatus][ACTION.CANCEL]);
            }
          } else {
            const run = () => {
              if (action === ACTION.FUND) {
                adapter.fundInvoice(inv, fundAmount, INVESTOR_A);
              } else if (action === ACTION.SETTLE) {
                adapter.settleInvoice(inv);
              } else if (action === ACTION.CANCEL) {
                adapter.cancelInvoice(inv);
              }
            };
            expect(run).toThrow(InvalidStateTransitionError);
            // State and funded amount must remain completely unchanged on rejected transition
            expect(inv.status).toBe(prevStatus);
            expect(inv.fundedAmountMinor).toBe(prevFunded);
          }

          // Post-step invariants
          expect(isValidStatus(inv.status)).toBe(true);
          expect(inv.fundedAmountMinor).toBeLessThanOrEqual(inv.amountMinor);
          if (isTerminal(inv.status)) {
            enteredTerminal = true;
            terminalStatus = inv.status;
          }
        }
      }
    });
  });

  describe('API responses and error codes remain unchanged', () => {
    beforeEach(() => {
      store.reset();
    });

    test('GET /api/invoices/:id/quote returns 409 INVOICE_NOT_OPEN for non-open invoices', async () => {
      const res = await request(app).get('/api/invoices/INV_0003/quote?amount=100');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVOICE_NOT_OPEN');
    });

    test('POST /api/invoices/:id/fund preserves 409 INVOICE_NOT_OPEN and detail text', async () => {
      const res = await request(app)
        .post('/api/invoices/INV_0003/fund')
        .set(authHeader('investor'))
        .send({ amount: '100', investor: INVESTOR_A });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVOICE_NOT_OPEN');
      expect(res.body.detail).toBe('Invoice is funded; only open invoices can be funded');
    });

    test('POST /api/invoices/:id/settle preserves 409 INVALID_STATE_TRANSITION and detail text', async () => {
      const res = await request(app)
        .post('/api/invoices/INV_0001/settle')
        .set(authHeader('admin'));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVALID_STATE_TRANSITION');
      expect(res.body.detail).toBe('Invoice is open; only funded invoices can be settled');
    });

    test('POST /api/invoices/:id/cancel preserves 409 INVALID_STATE_TRANSITION and detail text', async () => {
      const res = await request(app)
        .post('/api/invoices/INV_0004/cancel')
        .set(authHeader('admin'));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVALID_STATE_TRANSITION');
      expect(res.body.detail).toBe('Invoice is settled; only open or funded invoices can be cancelled');
    });

    test('POST /api/invoices/:id/document preserves 409 CONFLICT and detail text on non-open invoice', async () => {
      const res = await request(app)
        .post('/api/invoices/INV_0003/document')
        .set(authHeader('admin'))
        .attach('file', MINIMAL_PDF, { filename: 'invoice.pdf', contentType: 'application/pdf' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('CONFLICT');
      expect(res.body.detail).toBe("Invoice is 'funded'; documents can only be uploaded to open invoices.");
    });

    test('GET /api/investors/:address/portfolio zeroes expectedCoupon for cancelled invoices', async () => {
      const openInv = store.get('INV_0002');
      store.cancel(openInv);

      const res = await request(app).get(`/api/investors/${INVESTOR_A}/portfolio?status=cancelled`);
      expect(res.status).toBe(200);
      const pos = res.body.positions.find((p) => p.invoiceId === 'INV_0002');
      expect(pos).toBeDefined();
      expect(pos.status).toBe('cancelled');
      expect(pos.expectedCoupon).toBe('0');
    });
  });

  describe('allowedActions in API responses', () => {
    beforeEach(() => {
      store.reset();
    });

    function createOpenInvoice(overrides = {}) {
      return store.create({
        sme: 'Allowed Actions SME',
        smeAddress: SME_ADDR,
        debtor: 'Allowed Actions Debtor',
        amount: 1000,
        currency: 'USDC',
        yieldBps: 800,
        dueDate: '2027-12-31',
        ...overrides,
      });
    }

    test('open invoice lists fund, upload_document and cancel in list and detail responses', async () => {
      const inv = createOpenInvoice();
      const expected = ['fund', 'upload_document', 'cancel'];

      const detail = await request(app).get(`/api/invoices/${inv.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.data.allowedActions).toEqual(expected);

      const list = await request(app).get('/api/invoices');
      expect(list.status).toBe(200);
      const listed = list.body.data.find((i) => i.id === inv.id);
      expect(listed.allowedActions).toEqual(expected);
    });

    test('settled invoice returns an empty allowedActions array', async () => {
      const inv = createOpenInvoice();
      store.fund(inv, 1000, INVESTOR_A);
      store.settle(inv);

      const res = await request(app).get(`/api/invoices/${inv.id}`);
      expect(res.status).toBe(200);
      expect(res.body.data.allowedActions).toEqual([]);
    });

    test('matured open invoice omits fund from allowedActions', async () => {
      const inv = createOpenInvoice({ dueDate: '2020-01-01' });

      const res = await request(app).get(`/api/invoices/${inv.id}`);
      expect(res.status).toBe(200);
      expect(res.body.data.allowedActions).toEqual(['upload_document', 'cancel']);
    });

    test('fund, settle and cancel responses include allowedActions', async () => {
      const inv = createOpenInvoice();

      const fundRes = await request(app)
        .post(`/api/invoices/${inv.id}/fund`)
        .set(authHeader('investor'))
        .send({ amount: '400', investor: INVESTOR_A });
      expect(fundRes.status).toBe(200);
      expect(fundRes.body.data.allowedActions).toEqual(['fund', 'upload_document', 'cancel']);

      const cancelRes = await request(app)
        .post(`/api/invoices/${inv.id}/cancel`)
        .set(authHeader('admin'));
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.data.allowedActions).toEqual([]);

      const fundedInv = createOpenInvoice();
      store.fund(fundedInv, 1000, INVESTOR_A);
      const settleRes = await request(app)
        .post(`/api/invoices/${fundedInv.id}/settle`)
        .set(authHeader('admin'));
      expect(settleRes.status).toBe(200);
      expect(settleRes.body.data.allowedActions).toEqual([]);
    });

    test('OpenAPI Invoice schema documents allowedActions', () => {
      const { buildSpec } = require('../src/openapi');
      const spec = buildSpec('http://localhost:3000');
      const schema = spec.components.schemas.Invoice;
      expect(schema.properties.allowedActions).toBeDefined();
      expect(schema.properties.allowedActions.type).toBe('array');
      expect(schema.properties.allowedActions.items.enum).toEqual(ACTIONS);
    });
  });

  describe('docs/invoice-states.md consistency', () => {
    test('documents every status, action, transition, and terminal state from the table', () => {
      const docPath = path.join(__dirname, '..', 'docs', 'invoice-states.md');
      const doc = fs.readFileSync(docPath, 'utf8');

      expect(doc).toContain('src/domain/invoice-state.js');
      expect(doc).toContain('INVALID_STATE_TRANSITION');

      for (const status of STATUSES) {
        expect(doc).toContain(`\`${status}\``);
      }
      for (const action of ACTIONS) {
        expect(doc).toContain(`\`${action}\``);
      }
      for (const [from, map] of Object.entries(TRANSITIONS)) {
        for (const [action, target] of Object.entries(map)) {
          expect(doc).toContain(from);
          expect(doc).toContain(action);
          expect(doc).toContain(target);
        }
      }
    });
  });
});

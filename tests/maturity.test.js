'use strict';

/**
 * Maturity sweep tests: cron guard, once-only alerts, exclusions, grace period,
 * persistence, in-flight guard, metric, audit and webhook delivery.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const app = require('../src/app');
const store = require('../src/data/store');
const { JsonFileAdapter } = require('../src/data/json-file-adapter');
const { auditLog } = require('../src/audit/audit-log');
const { registry, maturityOverdueAlertsTotal } = require('../src/metrics/registry');
const { loadConfig } = require('../src/config');
const { runMaturitySweep } = require('../src/services/maturity');
const { setTestClock, resetTestClock } = require('../src/utils/clock');
const emitter = require('../src/webhooks/emitter');
const webhookStore = require('../src/webhooks/store');

const RUN = '/api/internal/maturity/run';
const CRON_SECRET = 'maturity-cron-secret';
const TODAY = '2026-12-21';
const INVESTOR = 'GB46PNGL3W2G66OWSPBQOWWJWMEKO34HBZDAYAIZOKNPAU7PAZW7QHEE';

let seq = 0;

function openInvoice(dueDate) {
  seq += 1;
  return store.create({
    sme: 'Maturity Test SME',
    smeAddress: null,
    debtor: `Debtor ${seq}`,
    invoiceNumber: `MAT-${seq}`,
    amount: 100,
    currency: 'USDC',
    yieldBps: 800,
    dueDate,
  });
}

function fundedInvoice(dueDate) {
  return store.fund(openInvoice(dueDate), 100, INVESTOR);
}

function trigger(method = 'post') {
  return request(app)[method](RUN).set('Authorization', `Bearer ${CRON_SECRET}`);
}

function overdueAudits() {
  return auditLog.query({ action: 'invoice.overdue' }).data;
}

describe('maturity sweep', () => {
  const originalSecret = process.env.CRON_SECRET;
  let events;
  const listener = (invoice) => events.push(invoice);

  beforeEach(() => {
    process.env.CRON_SECRET = CRON_SECRET;
    setTestClock(TODAY);
    store.reset();
    // Keep the seed invoices out of the results.
    store.list().forEach((invoice) => { invoice.dueDate = '2099-01-01'; });
    auditLog.resetForTests();
    events = [];
    emitter.on('invoice.overdue', listener);
  });

  afterEach(() => {
    emitter.off('invoice.overdue', listener);
    jest.restoreAllMocks();
    resetTestClock();
    store.reset();
    if (originalSecret === undefined) { delete process.env.CRON_SECRET; } else { process.env.CRON_SECRET = originalSecret; }
  });

  describe('cron guard', () => {
    test.each(['post', 'get'])('%s rejects a missing or wrong secret without alerting', async (method) => {
      const invoice = fundedInvoice('2026-12-01');

      expect((await request(app)[method](RUN)).status).toBe(401);
      expect((await request(app)[method](RUN).set('Authorization', 'Bearer wrong')).status).toBe(401);

      expect(events).toHaveLength(0);
      expect(invoice.overdueNotifiedAt).toBeUndefined();
    });

    test('returns 404 when CRON_SECRET is not configured', async () => {
      delete process.env.CRON_SECRET;
      expect((await trigger()).status).toBe(404);
    });
  });

  test('alerts once per overdue funded invoice; a second run emits nothing', async () => {
    const first = fundedInvoice('2026-12-20');
    const second = fundedInvoice('2026-12-01');
    const dueToday = fundedInvoice(TODAY);
    const before = maturityOverdueAlertsTotal.get();

    const res = await trigger();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ graceDays: 0, alerts: 2, alertedInvoiceIds: [first.id, second.id] });
    expect(res.body.scanned).toBe(store.list().length);
    expect(events.map(({ id, daysOverdue }) => [id, daysOverdue])).toEqual([[first.id, 1], [second.id, 20]]);
    expect(events[0].overdueNotifiedAt).toBe(res.body.checkedAt);
    expect(first.overdueNotifiedAt).toBe(res.body.checkedAt);
    expect(dueToday.overdueNotifiedAt).toBeUndefined();

    const again = await trigger();

    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ alerts: 0, alertedInvoiceIds: [] });
    expect(events).toHaveLength(2);
    expect(maturityOverdueAlertsTotal.get()).toBe(before + 2);
    expect(registry.render()).toContain(`maturity_overdue_alerts_total ${before + 2}`);
    expect(overdueAudits()).toHaveLength(2);
    expect(overdueAudits()[0]).toMatchObject({
      resourceType: 'invoice',
      resourceId: first.id,
      actor: 'maturity-sweep',
      outcome: 'success',
      metadata: { dueDate: '2026-12-20', daysOverdue: 1 },
    });
  });

  test('never alerts open, settled or cancelled invoices', async () => {
    openInvoice('2026-12-01');
    store.settle(fundedInvoice('2026-12-01'));
    store.cancel(openInvoice('2026-12-01'));
    store.cancel(fundedInvoice('2026-12-01'));

    const res = await trigger();

    expect(res.body.alerts).toBe(0);
    expect(events).toHaveLength(0);
    expect(overdueAudits()).toHaveLength(0);
  });

  test('GET runs the same sweep for Vercel Cron, as scheduled in vercel.json', async () => {
    const invoice = fundedInvoice('2026-12-01');
    const res = await trigger('get');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.alertedInvoiceIds).toEqual([invoice.id]);
    expect(require('../vercel.json').crons.map((cron) => cron.path)).toContain(RUN);
  });

  test('graceDays delays the alert until the grace period has passed', async () => {
    fundedInvoice('2026-12-18');
    const late = fundedInvoice('2026-12-17');

    const result = await runMaturitySweep({ graceDays: 3 });

    expect(result).toMatchObject({ graceDays: 3, alertedInvoiceIds: [late.id] });
  });

  test.each([[undefined, 0], ['5', 5], ['-1', 0], ['abc', 0]])('MATURITY_GRACE_DAYS=%s gives graceDays %i', (raw, expected) => {
    expect(loadConfig({ MATURITY_GRACE_DAYS: raw }).graceDays).toBe(expected);
  });

  test('an overlapping run gets 409 MATURITY_BUSY and the guard is released', async () => {
    fundedInvoice('2026-12-01');
    let finishFlush;
    jest.spyOn(store, 'flush').mockReturnValueOnce(new Promise((resolve) => { finishFlush = resolve; }));

    const running = runMaturitySweep();
    const busy = await trigger();

    expect(busy.status).toBe(409);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.body.code).toBe('MATURITY_BUSY');

    finishFlush();
    expect((await running).alerts).toBe(1);
    expect(events).toHaveLength(1);
    expect((await trigger()).status).toBe(200);
  });

  test('a storage failure emits nothing and the next run retries', async () => {
    const invoice = fundedInvoice('2026-12-01');
    jest.spyOn(store, 'flush').mockRejectedValueOnce(new Error('secret disk path'));

    const failed = await trigger();

    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('secret disk path');
    expect(events).toHaveLength(0);

    expect((await trigger()).body.alertedInvoiceIds).toEqual([invoice.id]);
    expect(events).toHaveLength(1);
  });

  test('an audit failure does not stop the remaining alerts', async () => {
    fundedInvoice('2026-12-01');
    fundedInvoice('2026-12-02');
    jest.spyOn(auditLog, 'append').mockImplementationOnce(() => { throw new Error('audit down'); });

    expect((await trigger()).body.alerts).toBe(2);
    expect(events).toHaveLength(2);
    expect(overdueAudits()).toHaveLength(1);
  });

  test('overdueNotifiedAt survives a restart of the JSON file adapter', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maturity-'));
    const filePath = path.join(dir, 'data.json');
    const previous = store.getAdapter();
    try {
      store.setAdapter(new JsonFileAdapter({ filePath }));
      const { id } = fundedInvoice('2026-12-01');
      const { checkedAt, alertedInvoiceIds } = await runMaturitySweep();
      expect(alertedInvoiceIds).toContain(id);

      store.setAdapter(new JsonFileAdapter({ filePath }));
      expect(store.get(id).overdueNotifiedAt).toBe(checkedAt);
      expect((await runMaturitySweep()).alerts).toBe(0);
    } finally {
      store.setAdapter(previous);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('invoice.overdue can be subscribed to and is dispatched to subscribers', async () => {
    expect(webhookStore.VALID_EVENTS).toContain('invoice.overdue');
    const subscribers = jest.spyOn(webhookStore, 'getWebhooksForEvent').mockReturnValue([]);
    fundedInvoice('2026-12-01');

    await trigger();

    expect(subscribers).toHaveBeenCalledTimes(1);
    expect(subscribers.mock.calls[0][0]).toBe('invoice.overdue');
  });
});

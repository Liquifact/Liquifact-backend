'use strict';

/**
 * Retry, backoff, replay and production transport tests for the delivery engine.
 *
 * Uses the test-only transport seam (setTransportForTests) plus Jest fake
 * timers to control retry timing without real network calls.
 */

const https = require('https');
const { EventEmitter } = require('events');
const request = require('supertest');

jest.mock('../src/webhooks/ssrf', () => ({
  resolveAndValidateForDelivery: jest.fn(async (url) => ({
    address: '93.184.216.34',
    family: 4,
    hostHeader: new URL(url).host,
  })),
}));

const app = require('../src/app');
const webhookStore = require('../src/webhooks/store');
const { resolveAndValidateForDelivery } = require('../src/webhooks/ssrf');
const {
  deliverToWebhook,
  setTransportForTests,
  queue,
} = require('../src/webhooks/deliver');
const { verifySignature } = require('../src/webhooks/signature');

async function flushMicrotasks(ticks = 20) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

async function driveDelivery(promise, rounds = 30) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < rounds && !settled; i++) {
    await flushMicrotasks();
    jest.runOnlyPendingTimers();
  }
  await promise;
}

function createExampleWebhook(events = ['invoice.created']) {
  const created = webhookStore.createWebhook({
    url: 'https://example.com/hook',
    pinnedUrl: 'https://93.184.216.34/hook',
    host: 'example.com',
    events,
  });
  return { created, internal: webhookStore.getWebhookInternal(created.id) };
}

describe('delivery retries', () => {
  let transport;

  beforeEach(() => {
    webhookStore.reset();
    queue.reset();
    transport = jest.fn();
    jest.useFakeTimers();
    resolveAndValidateForDelivery.mockClear();
    setTransportForTests(transport);
  });

  afterEach(() => {
    setTransportForTests(null);
    queue.reset();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('500, 500, 200 → 3 attempts, status delivered', async () => {
    const { created, internal } = createExampleWebhook();

    let callCount = 0;
    transport.mockImplementation(async () => {
      callCount++;
      return { status: callCount <= 2 ? 500 : 200, headers: {} };
    });

    await driveDelivery(deliverToWebhook(internal, 'invoice.created', { id: 'INV_TEST' }));

    expect(transport).toHaveBeenCalledTimes(3);
    const ctx = transport.mock.calls[0][0];
    expect(ctx).toEqual({
      url: 'https://example.com/hook',
      pinnedAddress: '93.184.216.34',
      headers: expect.objectContaining({
        'Content-Type': 'application/json',
        Host: 'example.com',
        'LiquiFact-Signature': expect.any(String),
        'LiquiFact-Event-Id': expect.any(String),
      }),
      body: expect.stringContaining('"id":"INV_TEST"'),
      timeoutMs: 5000,
    });
    // SSRF re-validation runs before every attempt.
    expect(resolveAndValidateForDelivery).toHaveBeenCalledTimes(3);
    expect(resolveAndValidateForDelivery).toHaveBeenCalledWith('https://example.com/hook');

    const log = webhookStore.getDeliveries(created.id);
    expect(log.length).toBeGreaterThan(0);

    const record = log[0];
    expect(record.attempts.length).toBe(3);
    expect(record.attempts[0].status).toBe(500);
    expect(record.attempts[1].status).toBe(500);
    expect(record.attempts[2].status).toBe(200);
    expect(record.status).toBe('delivered');
  });

  test('all 5 attempts fail → delivery status is failed', async () => {
    const { created, internal } = createExampleWebhook();
    transport.mockResolvedValue({ status: 500, headers: {} });

    await driveDelivery(deliverToWebhook(internal, 'invoice.created', { id: 'INV_FAIL' }));

    const log = webhookStore.getDeliveries(created.id);
    const record = log[0];
    expect(transport).toHaveBeenCalledTimes(5);
    expect(resolveAndValidateForDelivery).toHaveBeenCalledTimes(5);
    expect(record.attempts.length).toBe(5);
    expect(record.status).toBe('failed');
    expect(record.reason).toBe('attempts_exhausted');
  });

  test('network error (transport rejects) is recorded as attempt with error field', async () => {
    const { created, internal } = createExampleWebhook(['invoice.funded']);
    transport.mockRejectedValue(new Error('ECONNREFUSED'));

    await driveDelivery(deliverToWebhook(internal, 'invoice.funded', { id: 'INV_NET' }));

    const log = webhookStore.getDeliveries(created.id);
    const record = log[0];
    expect(transport).toHaveBeenCalledTimes(5);
    expect(record.attempts.length).toBe(5);
    expect(record.attempts[0].error).toMatch(/ECONNREFUSED/);
    expect(record.status).toBe('failed');
  });

  test('410 permanent: exactly one attempt, reason permanent_4xx', async () => {
    const { created, internal } = createExampleWebhook();
    transport.mockResolvedValue({ status: 410, headers: {} });

    await driveDelivery(deliverToWebhook(internal, 'invoice.created', { id: 'INV_410' }));

    expect(transport).toHaveBeenCalledTimes(1);
    const record = webhookStore.getDeliveries(created.id)[0];
    expect(record.status).toBe('failed');
    expect(record.reason).toBe('permanent_4xx');
    expect(record.attempts.length).toBe(1);
  });

  test('400 permanent: exactly one attempt (client error, not retryable)', async () => {
    const { created, internal } = createExampleWebhook();
    transport.mockResolvedValue({ status: 400, headers: {} });

    await driveDelivery(deliverToWebhook(internal, 'invoice.created', { id: 'INV_400' }));

    expect(transport).toHaveBeenCalledTimes(1);
    expect(webhookStore.getDeliveries(created.id)[0].reason).toBe('permanent_4xx');
  });

  test('429 with Retry-After: 2 waits ~2s before retrying', async () => {
    const { created, internal } = createExampleWebhook();

    let calls = 0;
    transport.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 429, headers: { 'retry-after': '2' } };
      }
      return { status: 200, headers: {} };
    });

    const deliveryPromise = deliverToWebhook(internal, 'invoice.created', { id: 'INV_429' });
    await flushMicrotasks();
    expect(transport).toHaveBeenCalledTimes(1);

    // Not yet: needs ~2000ms (with up to 25% jitter).
    jest.advanceTimersByTime(1900);
    await flushMicrotasks();
    expect(transport).toHaveBeenCalledTimes(1);

    // 2600ms covers jitter up to +25% of 2000ms.
    jest.advanceTimersByTime(700);
    await driveDelivery(deliveryPromise);

    expect(transport).toHaveBeenCalledTimes(2);
    expect(webhookStore.getDeliveries(created.id)[0].status).toBe('delivered');
  });

  test('Retry-After HTTP-date is honored', async () => {
    const { internal } = createExampleWebhook();

    let calls = 0;
    const dateInTwoSecs = new Date(Date.now() + 2000).toUTCString();
    transport.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 503, headers: { 'retry-after': dateInTwoSecs } };
      }
      return { status: 200, headers: {} };
    });

    const deliveryPromise = deliverToWebhook(internal, 'invoice.created', { id: 'INV_DATE' });
    await flushMicrotasks();
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    // Still within the Retry-After window (2s), so still 1 attempt.
    expect(calls).toBe(1);

    jest.advanceTimersByTime(2000);
    await driveDelivery(deliveryPromise);
    expect(calls).toBe(2);
  });

  test('seam rejection of non-function values guards against accidental wiring', () => {
    expect(() => setTransportForTests('not-a-function')).toThrow(TypeError);
  });
});

describe('production pinned HTTPS transport', () => {
  beforeEach(() => {
    webhookStore.reset();
    queue.reset();
    resolveAndValidateForDelivery.mockClear();
    setTransportForTests(null);
  });

  afterEach(() => {
    setTransportForTests(null);
    queue.reset();
    jest.restoreAllMocks();
  });

  test('attempt pins the resolved IP while keeping servername and Host', async () => {
    const { created, internal } = createExampleWebhook();

    let capturedOptions;
    const requestSpy = jest.spyOn(https, 'request').mockImplementation((options, callback) => {
      capturedOptions = options;
      const req = new EventEmitter();
      req.write = jest.fn();
      req.destroy = jest.fn();
      req.end = jest.fn(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        callback(res);
        res.emit('data', Buffer.from('ok'));
        res.emit('end');
      });
      return req;
    });

    await deliverToWebhook(internal, 'invoice.created', { id: 'INV_PINNED' });

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(resolveAndValidateForDelivery).toHaveBeenCalledWith('https://example.com/hook');
    expect(capturedOptions).toMatchObject({
      protocol: 'https:',
      hostname: 'example.com',
      port: 443,
      path: '/hook',
      method: 'POST',
      timeout: 5000,
      // TLS verification uses the original hostname, not the pinned IP.
      servername: 'example.com',
    });
    expect(capturedOptions.headers).toMatchObject({
      'Content-Type': 'application/json',
      Host: 'example.com',
    });
    expect(capturedOptions.headers['LiquiFact-Event-Id']).toMatch(/^evt_[0-9a-f]+$/);
    expect(capturedOptions.headers['LiquiFact-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]+$/);

    // The custom lookup must return the vetted IP rather than re-resolving DNS.
    const lookupResult = await new Promise((resolve) => {
      capturedOptions.lookup('example.com', {}, (err, address, family) => {
        resolve({ err, address, family });
      });
    });
    expect(lookupResult).toEqual({ err: null, address: '93.184.216.34', family: 4 });

    const record = webhookStore.getDeliveries(created.id)[0];
    expect(record.status).toBe('delivered');
  });
});

describe('manual webhook delivery replay', () => {
  const ADMIN_TOKEN = 'test-admin-token-webhook-replay';
  let originalAdminToken;
  let transport;

  beforeAll(() => {
    originalAdminToken = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
  });

  afterAll(() => {
    process.env.ADMIN_API_TOKEN = originalAdminToken;
  });

  beforeEach(() => {
    webhookStore.reset();
    queue.reset();
    transport = jest.fn();
    setTransportForTests(transport);
  });

  afterEach(() => {
    setTransportForTests(null);
    queue.reset();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('POST /api/webhooks/:id/deliveries/:deliveryId/replay returns 202, preserves eventId, and re-signs with a fresh timestamp', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const { created, internal } = createExampleWebhook();
    transport.mockResolvedValue({ status: 500, headers: {} });

    await driveDelivery(deliverToWebhook(internal, 'invoice.created', { id: 'INV_REPLAY' }));

    const originalRecord = webhookStore.getDeliveries(created.id)[0];
    expect(originalRecord.status).toBe('failed');
    const originalSig = transport.mock.calls[0][0].headers['LiquiFact-Signature'];
    const originalTs = parseInt(originalSig.split(',')[0].split('=')[1], 10);

    // Advance wall-clock time so the replay must produce a fresh signature timestamp
    jest.useRealTimers();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-01-01T00:10:00.000Z').getTime());

    transport.mockClear();
    transport.mockResolvedValue({ status: 200, headers: {} });

    const res = await request(app)
      .post(`/api/webhooks/${created.id}/deliveries/${originalRecord.deliveryId}/replay`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(202);
    expect(res.body.data.deliveryId).toMatch(/^dlv_/);
    expect(res.body.data.deliveryId).not.toBe(originalRecord.deliveryId);
    expect(res.body.data.eventId).toBe(originalRecord.eventId);
    expect(res.body.data.replayedFrom).toBe(originalRecord.deliveryId);

    // Allow async replay delivery to complete
    for (let i = 0; i < 100; i++) {
      const head = webhookStore.getDeliveries(created.id)[0];
      if (head.status === 'delivered') { break; }
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(transport).toHaveBeenCalledTimes(1);
    const init = transport.mock.calls[0][0];
    expect(init.headers['LiquiFact-Event-Id']).toBe(originalRecord.eventId);
    expect(init.body).toBe(originalRecord.rawBody);
    expect(init.url).toBe('https://example.com/hook');
    expect(init.pinnedAddress).toBe('93.184.216.34');

    const replaySig = init.headers['LiquiFact-Signature'];
    const replayTs = parseInt(replaySig.split(',')[0].split('=')[1], 10);
    expect(replayTs).toBeGreaterThan(originalTs);
    expect(verifySignature(created.secret, replaySig, init.body)).toEqual({ ok: true });

    const deliveries = webhookStore.getDeliveries(created.id);
    expect(deliveries.length).toBe(2);
    expect(deliveries[0].deliveryId).toBe(res.body.data.deliveryId);
    expect(deliveries[0].eventId).toBe(originalRecord.eventId);
    expect(deliveries[0].status).toBe('delivered');

    nowSpy.mockRestore();
  });

  test('returns 404 for unknown webhook id or unknown delivery id', async () => {
    const { created } = createExampleWebhook();

    const unknownWh = await request(app)
      .post('/api/webhooks/wh_does_not_exist/deliveries/dlv_missing/replay')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(unknownWh.status).toBe(404);

    const unknownDelivery = await request(app)
      .post(`/api/webhooks/${created.id}/deliveries/dlv_does_not_exist/replay`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(unknownDelivery.status).toBe(404);
  });

  test('returns 409 while the original delivery is still pending', async () => {
    const { created } = createExampleWebhook();

    const pendingRecord = {
      deliveryId: 'dlv_pending123456',
      eventId: 'evt_pending12345678',
      eventType: 'invoice.created',
      webhookId: created.id,
      url: created.url,
      attempts: [],
      status: 'pending',
      rawBody: JSON.stringify({ id: 'evt_pending12345678', type: 'invoice.created', data: { invoice: { id: 'INV_1' } } }),
      createdAt: new Date().toISOString(),
    };
    webhookStore.appendDelivery(created.id, pendingRecord);

    const res = await request(app)
      .post(`/api/webhooks/${created.id}/deliveries/${pendingRecord.deliveryId}/replay`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/pending/i);
  });
});

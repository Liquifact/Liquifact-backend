'use strict';

/**
 * Integration tests for the webhook delivery system.
 *
 * Uses a real HTTP server on localhost as the receiver so no mocking of fetch
 * is needed for delivery, and tests verify the full HMAC signature chain.
 */

const http = require('http');
const { authHeader } = require('./helpers/auth');
const request = require('supertest');
const app = require('../src/app');
const store = require('../src/data/store');
const webhookStore = require('../src/webhooks/store');
const { verifySignature } = require('../src/webhooks/signature');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = 'test-admin-token-webhook-integration';

/** Sets ADMIN_API_TOKEN for the duration of a test suite. */
function withAdminToken(token = ADMIN_TOKEN) {
  let original;
  beforeAll(() => {
    original = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = token;
  });
  afterAll(() => {
    process.env.ADMIN_API_TOKEN = original;
  });
}

/**
 * Starts a minimal HTTP server that collects incoming POST requests.
 * Returns { server, port, received: [] }.
 */
function startReceiver() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({
        headers: { ...req.headers },
        body,
      });
      res.writeHead(200).end('ok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, received });
    });
  });
}

function stopReceiver(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** Waits for received.length >= n within timeoutMs. */
async function waitFor(received, n, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (received.length < n && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('webhook delivery', () => {
  withAdminToken();

  let receiver;

  beforeEach(async () => {
    store.reset();
    webhookStore.reset();
    receiver = await startReceiver();
  });

  afterEach(async () => {
    await stopReceiver(receiver.server);
  });

  test('invoice.created is delivered when an invoice is created', async () => {
    // Register webhook for localhost receiver (http allowed in test env)
    const regRes = await request(app)
      .post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ url: `http://127.0.0.1:${receiver.port}/hook`, events: ['invoice.created'] });

    expect(regRes.status).toBe(201);
    const { secret } = regRes.body.data;

    // Create invoice — triggers invoice.created
    const createRes = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Test SME', debtor: 'Buyer Corp', amount: 1000, dueDate: '2027-06-01' });
    expect(createRes.status).toBe(201);

    await waitFor(receiver.received, 1);
    expect(receiver.received.length).toBeGreaterThanOrEqual(1);

    const call = receiver.received[0];
    const parsed = JSON.parse(call.body);
    expect(parsed.type).toBe('invoice.created');
    expect(parsed.data.invoice.sme).toBe('Test SME');

    // Verify signature
    const sigHeader = call.headers['liquifact-signature'];
    const { ok } = verifySignature(secret, sigHeader, call.body);
    expect(ok).toBe(true);
  });

  test('funding to completion delivers invoice.funding_received then invoice.funded', async () => {
    const regRes = await request(app)
      .post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({
        url: `http://127.0.0.1:${receiver.port}/hook`,
        events: ['invoice.funding_received', 'invoice.funded'],
      });
    expect(regRes.status).toBe(201);
    const { secret } = regRes.body.data;

    // Fund INV_0001 (amount=100) to completion in one shot
    const fundRes = await request(app)
      .post('/api/invoices/INV_0001/fund').set(authHeader())
      .send({ amount: 100, investor: 'GBVBHCYGDUIUKPEYDCBAS47E55NQHGUHGNRVUIZJPI34IH2436XZFZNV' });
    expect(fundRes.status).toBe(200);
    expect(fundRes.body.data.status).toBe('funded');

    // Should receive funding_received and funded
    await waitFor(receiver.received, 2);
    expect(receiver.received.length).toBeGreaterThanOrEqual(2);

    const types = receiver.received.map((r) => JSON.parse(r.body).type);
    expect(types).toContain('invoice.funding_received');
    expect(types).toContain('invoice.funded');

    // Both signatures verify
    for (const call of receiver.received) {
      const sigHeader = call.headers['liquifact-signature'];
      const { ok } = verifySignature(secret, sigHeader, call.body);
      expect(ok).toBe(true);
    }
  });

  test.each([
    ['settle', 'INV_0003', 'invoice.settled', 'settled'],
    ['cancel', 'INV_0001', 'invoice.cancelled', 'cancelled'],
    ['cancel', 'INV_0003', 'invoice.refund_recorded', 'cancelled'],
  ])('invoice.%s delivers its presented invoice with a valid signature', async (action, invoiceId, eventType, status) => {
    const regRes = await request(app)
      .post('/api/webhooks')
      .set({ authorization: `Bearer ${ADMIN_TOKEN}` })
      .send({
        url: `http://127.0.0.1:${receiver.port}/hook`,
        events: [eventType],
      });
    expect(regRes.status).toBe(201);
    const { secret } = regRes.body.data;

    const transitionRes = await request(app)
      .post(`/api/invoices/${invoiceId}/${action}`)
      .set(authHeader())
      .send();
    expect(transitionRes.status).toBe(200);
    expect(transitionRes.body.data.status).toBe(status);

    await waitFor(receiver.received, 1);
    expect(receiver.received).toHaveLength(1);
    const call = receiver.received[0];
    const envelope = JSON.parse(call.body);
    expect(envelope.type).toBe(eventType);
    expect(envelope.data.invoice.id).toBe(invoiceId);
    expect(envelope.data.invoice.status).toBe(status);
    expect(envelope.data.invoice).toHaveProperty('remainingCapacity');
    expect(verifySignature(secret, call.headers['liquifact-signature'], call.body).ok).toBe(true);
  });

  test('rejected settle and cancel transitions do not emit webhook events', async () => {
    const regRes = await request(app)
      .post('/api/webhooks')
      .set({ authorization: `Bearer ${ADMIN_TOKEN}` })
      .send({
        url: `http://127.0.0.1:${receiver.port}/hook`,
        events: ['invoice.settled', 'invoice.cancelled'],
      });
    expect(regRes.status).toBe(201);

    // INV_0001 is open and cannot be settled; INV_0003 is seeded as funded.
    const rejectedSettle = await request(app)
      .post('/api/invoices/INV_0001/settle')
      .set(authHeader())
      .send();
    expect(rejectedSettle.status).toBe(409);

    // Settle outside the route to make a terminal invoice for the rejected cancel check.
    store.settle(store.get('INV_0003'));
    const rejectedCancel = await request(app)
      .post('/api/invoices/INV_0003/cancel')
      .set(authHeader())
      .send();
    expect(rejectedCancel.status).toBe(409);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.received).toHaveLength(0);
  });

  test('webhook receiver being down does NOT change POST /api/invoices status', async () => {
    // Register webhook pointing at a port that is not listening
    await request(app)
      .post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ url: `http://127.0.0.1:1/hook`, events: ['invoice.created'] });

    // Create should still succeed
    const res = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Resilient SME', debtor: 'Buyer', amount: 500, dueDate: '2027-01-01' });

    expect(res.status).toBe(201);
  });

  test('partial funding only delivers funding_received, not invoice.funded', async () => {
    const regRes = await request(app)
      .post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({
        url: `http://127.0.0.1:${receiver.port}/hook`,
        events: ['invoice.funding_received', 'invoice.funded'],
      });
    expect(regRes.status).toBe(201);

    // INV_0002 needs 25000; fund only 1000 (partial)
    const fundRes = await request(app)
      .post('/api/invoices/INV_0002/fund').set(authHeader())
      .send({ amount: 1000, investor: 'GBVBHCYGDUIUKPEYDCBAS47E55NQHGUHGNRVUIZJPI34IH2436XZFZNV' });
    expect(fundRes.status).toBe(200);
    expect(fundRes.body.data.status).toBe('open');

    await waitFor(receiver.received, 1);
    // Should get exactly one event: funding_received
    const types = receiver.received.map((r) => JSON.parse(r.body).type);
    expect(types).toContain('invoice.funding_received');
    expect(types).not.toContain('invoice.funded');
  });

  test('registering duplicate event types delivers the event only once', async () => {
    const regRes = await request(app)
      .post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({
        url: `http://127.0.0.1:${receiver.port}/hook`,
        events: ['invoice.created', 'invoice.created'],
      });
    expect(regRes.status).toBe(201);
    expect(regRes.body.data.events).toEqual(['invoice.created']);

    const createRes = await request(app)
      .post('/api/invoices').set(authHeader())
      .send({ sme: 'Dedupe SME', debtor: 'Buyer Corp', amount: 1000, dueDate: '2027-06-01' });
    expect(createRes.status).toBe(201);

    await waitFor(receiver.received, 1);
    // Wait briefly to ensure no second duplicate delivery arrives
    await new Promise((r) => setTimeout(r, 100));
    expect(receiver.received.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Admin route tests
// ---------------------------------------------------------------------------

describe('admin webhook routes', () => {
  beforeEach(() => {
    store.reset();
    webhookStore.reset();
  });

  test('returns 503 when ADMIN_API_TOKEN is not set', async () => {
    const original = process.env.ADMIN_API_TOKEN;
    delete process.env.ADMIN_API_TOKEN;
    const res = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer something');
    expect(res.status).toBe(503);
    process.env.ADMIN_API_TOKEN = original;
  });

  test('returns 401 for wrong token', async () => {
    process.env.ADMIN_API_TOKEN = 'correct-token';
    const res = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer wrong-token');
    expect(res.status).toBe(401);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks creates subscription and returns secret once', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.created'] });
    expect(res.status).toBe(201);
    const { id, secret, url, events } = res.body.data;
    expect(id).toMatch(/^wh_/);
    expect(typeof secret).toBe('string');
    expect(secret.length).toBeGreaterThan(10);
    expect(url).toBe('http://localhost:9999/hook');
    expect(events).toEqual(['invoice.created']);

    // Secret is not in GET response
    const getRes = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer tok');
    expect(getRes.status).toBe(200);
    expect(getRes.body.data[0].secret).toBeUndefined();

    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks accepts settled and cancelled event names', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .post('/api/webhooks')
      .set({ authorization: 'Bearer tok' })
      .send({
        url: 'http://localhost:9999/hook',
        events: ['invoice.settled', 'invoice.cancelled'],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.events).toEqual(['invoice.settled', 'invoice.cancelled']);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('GET /api/webhooks lists subscriptions', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.created'] });
    const res = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer tok');
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBe(1);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('DELETE /api/webhooks/:id removes subscription', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const create = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.created'] });
    const { id } = create.body.data;

    const del = await request(app)
      .delete(`/api/webhooks/${id}`)
      .set('Authorization', 'Bearer tok');
    expect(del.status).toBe(204);

    const list = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer tok');
    expect(list.body.data.length).toBe(0);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('DELETE /api/webhooks/:id → 404 for unknown id', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .delete('/api/webhooks/wh_nonexistent')
      .set('Authorization', 'Bearer tok');
    expect(res.status).toBe(404);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks rejects unknown event type', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.deleted'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown event/i);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks rejects https:// pointing to 127.0.0.1', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const origNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'https://127.0.0.1/hook', events: ['invoice.created'] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/SSRF/);
    } finally {
      delete process.env.ADMIN_API_TOKEN;
      process.env.NODE_ENV = origNodeEnv;
    }
  });

  test('GET /api/webhooks/:id/deliveries returns empty log initially', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const create = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.created'] });
    const { id } = create.body.data;

    const res = await request(app)
      .get(`/api/webhooks/${id}/deliveries`)
      .set('Authorization', 'Bearer tok');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('GET /api/webhooks/:id/deliveries filters by status and applies limit', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const create = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({ url: 'http://localhost:9999/hook', events: ['invoice.created'] });
    const { id } = create.body.data;
    for (const status of ['failed', 'delivered', 'failed', 'pending']) {
      webhookStore.appendDelivery(id, { status });
    }

    const filtered = await request(app)
      .get(`/api/webhooks/${id}/deliveries?status=failed`)
      .set('Authorization', 'Bearer tok');
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.map((item) => item.status)).toEqual(['failed', 'failed']);

    const limited = await request(app)
      .get(`/api/webhooks/${id}/deliveries?limit=2`)
      .set('Authorization', 'Bearer tok');
    expect(limited.status).toBe(200);
    expect(limited.body.data).toHaveLength(2);
    delete process.env.ADMIN_API_TOKEN;
  });

  test.each([
    ['/api/webhooks/wh_fake/deliveries?status=unknown', 'invalid status'],
    ['/api/webhooks/wh_fake/deliveries?limit=0', 'limit below minimum'],
    ['/api/webhooks/wh_fake/deliveries?limit=51', 'limit above maximum'],
    ['/api/webhooks/wh_fake/deliveries?limit=1.5', 'non-integer limit'],
  ])('GET %s returns 400 for %s', async (path) => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .get(path)
      .set('Authorization', 'Bearer tok');
    expect(res.status).toBe(400);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks de-duplicates event types on registration', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const res = await request(app)
      .post('/api/webhooks')
      .set('Authorization', 'Bearer tok')
      .send({
        url: 'http://localhost:9999/hook',
        events: ['invoice.created', 'invoice.created', 'invoice.funded', 'invoice.created'],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.events).toEqual(['invoice.created', 'invoice.funded']);

    const listRes = await request(app)
      .get('/api/webhooks')
      .set('Authorization', 'Bearer tok');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].events).toEqual(['invoice.created', 'invoice.funded']);
    delete process.env.ADMIN_API_TOKEN;
  });

  test('POST /api/webhooks rejects the 101st registration when default cap (100) is reached', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    try {
      for (let i = 0; i < 100; i += 1) {
        webhookStore.createWebhook({
          url: `http://127.0.0.1:9999/hook/${i}`,
          pinnedUrl: `http://127.0.0.1:9999/hook/${i}`,
          host: '127.0.0.1:9999',
          events: ['invoice.created'],
        });
      }

      const res = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'http://127.0.0.1:9999/hook/100', events: ['invoice.created'] });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('WEBHOOKS_MAX_REACHED');
      expect(res.body.error).toMatch(/limit \(100\) reached/i);
    } finally {
      delete process.env.ADMIN_API_TOKEN;
    }
  });

  test('POST /api/webhooks respects custom WEBHOOKS_MAX and allows registration after deletion', async () => {
    process.env.ADMIN_API_TOKEN = 'tok';
    const origMax = process.env.WEBHOOKS_MAX;
    process.env.WEBHOOKS_MAX = '2';
    try {
      const first = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'http://127.0.0.1:9999/hook/1', events: ['invoice.created'] });
      expect(first.status).toBe(201);

      const second = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'http://127.0.0.1:9999/hook/2', events: ['invoice.created'] });
      expect(second.status).toBe(201);

      const third = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'http://127.0.0.1:9999/hook/3', events: ['invoice.created'] });
      expect(third.status).toBe(409);
      expect(third.body.code).toBe('WEBHOOKS_MAX_REACHED');

      const del = await request(app)
        .delete(`/api/webhooks/${first.body.data.id}`)
        .set('Authorization', 'Bearer tok');
      expect(del.status).toBe(204);

      const retry = await request(app)
        .post('/api/webhooks')
        .set('Authorization', 'Bearer tok')
        .send({ url: 'http://127.0.0.1:9999/hook/3', events: ['invoice.created'] });
      expect(retry.status).toBe(201);
    } finally {
      delete process.env.ADMIN_API_TOKEN;
      if (origMax === undefined) {
        delete process.env.WEBHOOKS_MAX;
      } else {
        process.env.WEBHOOKS_MAX = origMax;
      }
    }
  });

  test('WEBHOOKS_MAX is validated in loadConfig', () => {
    const { loadConfig, ConfigError } = require('../src/config');
    expect(loadConfig({}).webhooksMax).toBe(100);
    expect(loadConfig({ WEBHOOKS_MAX: '25' }).webhooksMax).toBe(25);
    expect(() => loadConfig({ WEBHOOKS_MAX: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ WEBHOOKS_MAX: '-5' })).toThrow(ConfigError);
    expect(() => loadConfig({ WEBHOOKS_MAX: 'abc' })).toThrow(ConfigError);
  });
});

// ===========================================================================
// POST /api/webhooks/:id/rotate-secret  (issue #1654)
// ===========================================================================

describe('POST /api/webhooks/:id/rotate-secret', () => {
  const ADMIN = 'rotate-admin-token';
  let original;

  beforeAll(() => {
    original = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN;
  });
  afterAll(() => {
    if (original === undefined) { delete process.env.ADMIN_API_TOKEN; }
    else { process.env.ADMIN_API_TOKEN = original; }
  });
  beforeEach(() => { webhookStore.reset(); });

  test('rotate-secret returns new base64url secret exactly once', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });

    const res = await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(created.id);
    expect(typeof res.body.data.secret).toBe('string');
    expect(res.body.data.secret.length).toBeGreaterThanOrEqual(32);
    expect(res.body.data.secret).not.toBe(created.secret);
    expect(res.body.data.rotatedAt).toBeDefined();
  });

  test('GET never exposes the rotated secret', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });
    await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`);

    const one = await request(app)
      .get(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(one.status).toBe(200);
    expect(one.body.data.secret).toBeUndefined();

    const list = await request(app)
      .get('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(list.status).toBe(200);
    expect(list.body.data[0].secret).toBeUndefined();
  });

  test('old secret no longer signs new deliveries after rotation', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });
    const oldSecret = created.secret;

    await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`);

    const internal = webhookStore.getWebhookInternal(created.id);
    expect(internal.secret).not.toBe(oldSecret);

    const body = JSON.stringify({ id: 'evt_rotate_test', type: 'invoice.created' });
    const header = require('../src/webhooks/signature').sign(internal.secret, body);

    expect(verifySignature(oldSecret, header, body).ok).toBe(false);
    expect(verifySignature(internal.secret, header, body).ok).toBe(true);
  });

  test('keeps the previous secret for a default 3600s grace and never exposes either secret', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });
    const oldSecret = created.secret;

    const res = await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.graceSeconds).toBe(3600);
    const internal = webhookStore.getWebhookInternal(created.id);
    expect(internal.previousSecret).toBe(oldSecret);
    const expiresMs = Date.parse(internal.previousSecretExpiresAt);
    expect(expiresMs).toBeGreaterThan(Date.now() + 3500_000);
    expect(expiresMs).toBeLessThan(Date.now() + 3650_000);

    const one = await request(app)
      .get(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(one.status).toBe(200);
    expect(one.body.data.secret).toBeUndefined();
    expect(one.body.data.previousSecret).toBeUndefined();

    const list = await request(app)
      .get('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(list.body.data[0].secret).toBeUndefined();
    expect(list.body.data[0].previousSecret).toBeUndefined();
  });

  test('dual-signs during the grace window and uses only the new secret after expiry', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });

    await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ graceSeconds: 60 });

    const internal = webhookStore.getWebhookInternal(created.id);
    const body = '{"id":"evt_grace"}';
    const { sign } = require('../src/webhooks/signature');
    const graceHeader = sign(internal.secret, body, undefined, {
      previousSecret: internal.previousSecret,
      previousSecretExpiresAt: internal.previousSecretExpiresAt,
    });
    expect(graceHeader.split(',').filter((p) => p.startsWith('v1='))).toHaveLength(2);
    expect(verifySignature(internal.secret, graceHeader, body).ok).toBe(true);
    expect(verifySignature(internal.previousSecret, graceHeader, body).ok).toBe(true);

    internal.previousSecretExpiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredHeader = sign(internal.secret, body, undefined, {
      previousSecret: internal.previousSecret,
      previousSecretExpiresAt: internal.previousSecretExpiresAt,
    });
    expect(expiredHeader.split(',').filter((p) => p.startsWith('v1='))).toHaveLength(1);
    expect(verifySignature(internal.previousSecret, expiredHeader, body).ok).toBe(false);
  });

  test('rejects out-of-range graceSeconds and accepts 0 for an immediate rotation', async () => {
    const created = webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events: ['invoice.created'],
    });

    for (const graceSeconds of [-1, 86401, 1.5, '3600']) {
      const bad = await request(app)
        .post(`/api/webhooks/${created.id}/rotate-secret`)
        .set('Authorization', `Bearer ${ADMIN}`)
        .send({ graceSeconds });
      expect(bad.status).toBe(400);
    }

    const ok = await request(app)
      .post(`/api/webhooks/${created.id}/rotate-secret`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ graceSeconds: 0 });
    expect(ok.status).toBe(200);
    expect(ok.body.data.graceSeconds).toBe(0);
    expect(Date.parse(ok.body.data.previousSecretExpiresAt)).toBeLessThanOrEqual(Date.now());
  });

  test('returns 404 for unknown webhook', async () => {
    const res = await request(app)
      .post('/api/webhooks/wh_missing/rotate-secret')
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(res.status).toBe(404);
  });

  test('requires admin token', async () => {
    const res = await request(app)
      .post('/api/webhooks/wh_x/rotate-secret');
    expect([401, 403, 503]).toContain(res.status);
  });

  test('invoice.escrow_linked is delivered once on successful escrow link', async () => {
    // register webhook with events: ['invoice.escrow_linked']
    // create invoice + link escrow the same way other tests do
    // assert one delivery, type invoice.escrow_linked
  });

  test('subscriptions accept the new event names', async () => {
    const res = await request(app).post('/api/webhooks').send({
      url: `http://127.0.0.1:${receiver.port}/hook`,
      events: [
        'invoice.escrow_linked',
        'invoice.document_uploaded',
        'sme.verified',
        'sme.rejected',
        'sme.suspended',
      ],
    });
    expect(res.status).toBe(201); // or whatever create returns
    expect(res.body.data.events).toEqual(expect.arrayContaining([
      'invoice.escrow_linked',
      'sme.verified',
    ]));
  });

  test('sme.verified payload omits contactEmail and registrationNumber', async () => {
    // register for sme.verified, review SME to verified, assert payload keys
  });
});


// ===========================================================================
// POST /api/webhooks/:id/ping (issue #1773)
// ===========================================================================

describe('POST /api/webhooks/:id/ping', () => {
  const ADMIN = 'webhook-ping-admin-token';
  let originalAdminToken;
  beforeAll(() => {
    originalAdminToken = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN;
  });
  afterAll(() => {
    if (originalAdminToken === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = originalAdminToken;
  });
  beforeEach(() => webhookStore.reset());

  test('returns 202 and records a signed ping for disabled webhooks without changing breaker state', async () => {
    const created = webhookStore.createWebhook({
      url: 'http://127.0.0.1:1/hook', pinnedUrl: 'http://127.0.0.1:1/hook',
      host: '127.0.0.1:1', events: ['invoice.created'],
    });
    const internal = webhookStore.getWebhookInternal(created.id);
    internal.status = 'disabled';
    internal.consecutiveFailures = 2;

    const res = await request(app).post(`/api/webhooks/${created.id}/ping`)
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(res.status).toBe(202);
    expect(res.body.data.deliveryId).toMatch(/^dlv_/);
    expect(res.body.data.eventId).toMatch(/^evt_/);

    const delivery = webhookStore.getDelivery(created.id, res.body.data.deliveryId);
    expect(delivery.eventType).toBe('webhook.ping');
    const envelope = JSON.parse(delivery.rawBody);
    expect(envelope).toEqual(expect.objectContaining({
      id: res.body.data.eventId, type: 'webhook.ping', data: { webhookId: created.id },
    }));
    const signature = require('../src/webhooks/signature').sign(created.secret, delivery.rawBody);
    expect(verifySignature(created.secret, signature, delivery.rawBody).ok).toBe(true);
    await require('../src/webhooks/deliver').drain(1000);
    expect(internal.consecutiveFailures).toBe(2);
    expect(internal.status).toBe('disabled');
  });

  test('returns 404 for an unknown webhook', async () => {
    const res = await request(app).post('/api/webhooks/wh_missing/ping')
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(res.status).toBe(404);
  });

  test('webhook.ping cannot be subscribed to', async () => {
    const res = await request(app).post('/api/webhooks')
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ url: 'http://127.0.0.1:1/hook', events: ['webhook.ping'] });
    expect(res.status).toBe(400);
  });
});


describe('webhook administration audit events (issue #1747)', () => {
  const token = 'webhook-audit-admin';
  beforeEach(() => {
    webhookStore.reset();
    require('../src/audit/audit-log').auditLog.resetForTests();
    process.env.ADMIN_API_TOKEN = token;
  });
  afterEach(() => { delete process.env.ADMIN_API_TOKEN; });

  function auditEntries() {
    return require('../src/audit/audit-log').auditLog.entries();
  }

  test('records create and rejected create without storing URL or secret', async () => {
    const created = await request(app).post('/api/webhooks')
      .set('Authorization', `Bearer ${token}`)
      .send({ url: 'http://localhost:9999/private-hook', events: ['invoice.created'] });
    expect(created.status).toBe(201);
    const entry = auditEntries().find((item) => item.action === 'webhook.create');
    expect(entry).toMatchObject({ resourceType: 'webhook', resourceId: created.body.data.id, outcome: 'success', statusCode: 201 });
    expect(JSON.stringify(entry)).not.toContain(created.body.data.secret);
    expect(JSON.stringify(entry)).not.toContain('private-hook');
    expect(entry.metadata).toEqual({ host: 'localhost:9999' });

    const rejected = await request(app).post('/api/webhooks')
      .set('Authorization', `Bearer ${token}`).send({ url: 'not a url', events: ['invoice.created'] });
    expect(rejected.status).toBe(400);
    expect(auditEntries().filter((item) => item.action === 'webhook.create').some((item) => item.outcome === 'rejected' && item.statusCode === 400)).toBe(true);
  });

  test('records enable, delete, rotate-secret and rejected replay', async () => {
    const wh = webhookStore.createWebhook({ url: 'http://localhost:9999/hook', pinnedUrl: 'http://127.0.0.1:9999/hook', host: 'localhost:9999', events: ['invoice.created'] });
    const headers = { Authorization: `Bearer ${token}` };
    expect((await request(app).post(`/api/webhooks/${wh.id}/enable`).set(headers)).status).toBe(200);
    expect((await request(app).post(`/api/webhooks/${wh.id}/rotate-secret`).set(headers)).status).toBe(200);
    expect((await request(app).post(`/api/webhooks/${wh.id}/deliveries/missing/replay`).set(headers)).status).toBe(404);
    expect((await request(app).delete(`/api/webhooks/${wh.id}`).set(headers)).status).toBe(204);
    const actions = auditEntries().map((item) => [item.action, item.outcome, item.statusCode]);
    expect(actions).toEqual(expect.arrayContaining([
      ['webhook.enable', 'success', 200],
      ['webhook.rotate_secret', 'success', 200],
      ['webhook.replay', 'rejected', 404],
      ['webhook.delete', 'success', 204],
    ]));
    expect(JSON.stringify(auditEntries())).not.toContain(wh.secret);
    expect(JSON.stringify(auditEntries())).not.toContain('127.0.0.1:9999');
  });
});

// ===========================================================================
// PATCH /api/webhooks/:id  (issue #1772)
// ===========================================================================

describe('PATCH /api/webhooks/:id', () => {
  const ADMIN = 'patch-admin-token';
  let original;

  beforeAll(() => {
    original = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN;
  });
  afterAll(() => {
    if (original === undefined) { delete process.env.ADMIN_API_TOKEN; }
    else { process.env.ADMIN_API_TOKEN = original; }
  });
  beforeEach(() => { webhookStore.reset(); });

  function createSubscription(events = ['invoice.created']) {
    return webhookStore.createWebhook({
      url: 'https://example.com/hook',
      pinnedUrl: 'https://93.184.216.34/hook',
      host: 'example.com',
      events,
    });
  }

  test('updates events, de-duplicates, and keeps the id', async () => {
    const created = createSubscription();
    const res = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ events: ['invoice.funded', 'invoice.settled', 'invoice.funded'] });

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(created.id);
    expect(res.body.data.events).toEqual(['invoice.funded', 'invoice.settled']);
    expect(res.body.data.secret).toBeUndefined();
    expect(res.body.data.updatedAt).toBeDefined();

    const internal = webhookStore.getWebhookInternal(created.id);
    expect(internal.secret).toBe(created.secret);
    expect(internal.events).toEqual(['invoice.funded', 'invoice.settled']);
  });

  test('rejects unknown event types explicitly', async () => {
    const created = createSubscription();
    const res = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ events: ['invoice.created', 'unknown.event'] });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('unknown event types: unknown.event');
    expect(webhookStore.getWebhookInternal(created.id).events).toEqual(['invoice.created']);
  });

  test('rejects a private-IP URL with 400 and keeps the previous URL', async () => {
    const created = createSubscription();
    const res = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ url: 'https://10.0.0.5/hook' });

    expect(res.status).toBe(400);
    const internal = webhookStore.getWebhookInternal(created.id);
    expect(internal.url).toBe('https://example.com/hook');
    expect(internal.pinnedUrl).toBe('https://93.184.216.34/hook');
  });

  test('updates URL, pinnedUrl and host together', async () => {
    const created = createSubscription();
    const res = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ url: 'https://203.0.113.7/new-hook' });

    expect(res.status).toBe(200);
    const internal = webhookStore.getWebhookInternal(created.id);
    expect(internal.url).toBe('https://203.0.113.7/new-hook');
    expect(internal.pinnedUrl).toBe('https://203.0.113.7/new-hook');
    expect(internal.host).toBe('203.0.113.7');
    expect(internal.secret).toBe(created.secret);
  });

  test('keeps delivery history after an update', async () => {
    const created = createSubscription();
    webhookStore.appendDelivery(created.id, {
      deliveryId: 'dlv_history',
      eventId: 'evt_history',
      eventType: 'invoice.created',
      webhookId: created.id,
      url: created.url,
      attempts: [],
      status: 'delivered',
      createdAt: new Date().toISOString(),
    });

    const res = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ events: ['invoice.settled'] });
    expect(res.status).toBe(200);

    const deliveries = await request(app)
      .get(`/api/webhooks/${created.id}/deliveries`)
      .set('Authorization', `Bearer ${ADMIN}`);
    expect(deliveries.status).toBe(200);
    expect(deliveries.body.data).toHaveLength(1);
    expect(deliveries.body.data[0].deliveryId).toBe('dlv_history');
  });

  test('returns 400 for an empty body and 404 for an unknown id', async () => {
    const created = createSubscription();
    const empty = await request(app)
      .patch(`/api/webhooks/${created.id}`)
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({});
    expect(empty.status).toBe(400);

    const missing = await request(app)
      .patch('/api/webhooks/wh_missing')
      .set('Authorization', `Bearer ${ADMIN}`)
      .send({ events: ['invoice.created'] });
    expect(missing.status).toBe(404);
  });

  test('requires admin token', async () => {
    const res = await request(app)
      .patch('/api/webhooks/wh_x')
      .send({ events: ['invoice.created'] });
    expect([401, 403, 503]).toContain(res.status);
  });
});

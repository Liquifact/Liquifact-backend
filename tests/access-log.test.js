'use strict';

const express = require('express');
const request = require('supertest');
const requestId = require('../src/middleware/request-id');
const { createAccessLogMiddleware } = require('../src/middleware/access-log');

describe('structured access logging middleware', () => {
  let mockLogger;
  let loggedEntries;

  beforeEach(() => {
    loggedEntries = [];
    mockLogger = {
      info: jest.fn((msg, meta) => {
        loggedEntries.push({ msg, meta });
      }),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
  });

  function buildTestApp(middlewareOptions = {}) {
    const app = express();
    app.use(requestId);
    app.use(createAccessLogMiddleware({ logger: mockLogger, enabled: true, ...middlewareOptions }));

    const invoicesRouter = express.Router();
    invoicesRouter.get('/:id', (req, res) => {
      res.status(200).json({ ok: true, id: req.params.id });
    });
    app.use('/api/invoices', invoicesRouter);

    app.get('/api/test/:id', (req, res) => {
      res.status(200).json({ ok: true, id: req.params.id });
    });

    app.get('/api/keyed', (req, res) => {
      req.principal = { keyId: 'key_abc123', role: 'sme' };
      res.status(200).json({ ok: true });
    });

    app.post('/api/action', (req, res) => {
      res.status(201).json({ created: true });
    });

    app.get('/api/error', (req, res) => {
      res.status(500).json({ error: 'fail' });
    });

    return app;
  }

  test('logs one structured entry on response finish with method, route pattern, status and durationMs', async () => {
    const app = buildTestApp();

    const res = await request(app)
      .get('/api/test/123?secret=dontlogme')
      .set('Authorization', 'Bearer sensitive-token')
      .set('X-Api-Key', 'secret-api-key')
      .set('X-Request-Id', 'req-abc-123');

    expect(res.status).toBe(200);
    expect(loggedEntries).toHaveLength(1);

    const { msg, meta } = loggedEntries[0];
    expect(msg).toBe('HTTP request completed');
    expect(meta.method).toBe('GET');
    // Route pattern used, not raw parameter value
    expect(meta.route).toBe('/api/test/:id');
    expect(meta.status).toBe(200);
    expect(typeof meta.durationMs).toBe('number');
    expect(meta.durationMs).toBeGreaterThanOrEqual(0);
    expect(meta.requestId).toBe('req-abc-123');

    // Verify sensitive data (query, headers, body) never appear in the logged metadata
    const metaString = JSON.stringify(meta);
    expect(metaString).not.toContain('secret=dontlogme');
    expect(metaString).not.toContain('sensitive-token');
    expect(metaString).not.toContain('secret-api-key');
  });

  test('logs the full route pattern including mounted router baseUrl', async () => {
    const app = buildTestApp();

    const res = await request(app).get('/api/invoices/INV_0001');
    expect(res.status).toBe(200);
    expect(loggedEntries).toHaveLength(1);

    const { meta } = loggedEntries[0];
    expect(meta.method).toBe('GET');
    expect(meta.route).toBe('/api/invoices/:id');
    expect(JSON.stringify(meta)).not.toContain('INV_0001');
  });

  test('never copies an invalid X-Request-Id header into the log', async () => {
    const app = buildTestApp();

    const invalidId = 'bad id <script>alert(1)</script>';
    const res = await request(app)
      .get('/api/test/123')
      .set('X-Request-Id', invalidId);
    expect(res.status).toBe(200);

    expect(loggedEntries).toHaveLength(1);
    const { meta } = loggedEntries[0];
    expect(meta.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify(meta)).not.toContain(invalidId);
  });

  test('does not fall back to the raw X-Request-Id header when req.id is absent', async () => {
    const app = express();
    app.use(createAccessLogMiddleware({ logger: mockLogger, enabled: true }));
    app.get('/api/no-request-id', (req, res) => res.json({ ok: true }));

    await request(app)
      .get('/api/no-request-id')
      .set('X-Request-Id', 'raw-header-id');

    expect(loggedEntries).toHaveLength(1);
    expect(loggedEntries[0].meta.requestId).toBeUndefined();
    expect(JSON.stringify(loggedEntries[0].meta)).not.toContain('raw-header-id');
  });

  test('logs keyId for authenticated requests without logging credentials', async () => {
    const app = buildTestApp();

    const res = await request(app)
      .get('/api/keyed')
      .set('Authorization', 'Bearer super-secret-bearer-token')
      .set('X-Api-Key', 'super-secret-api-key');
    expect(res.status).toBe(200);

    expect(loggedEntries).toHaveLength(1);
    const { meta } = loggedEntries[0];
    expect(meta.keyId).toBe('key_abc123');

    const metaString = JSON.stringify(meta);
    expect(metaString).not.toContain('super-secret-bearer-token');
    expect(metaString).not.toContain('super-secret-api-key');
    expect(metaString).not.toContain('Bearer');
  });

  test('omits keyId when no principal is present', async () => {
    const app = buildTestApp();

    await request(app).get('/api/test/123');

    expect(loggedEntries).toHaveLength(1);
    expect(loggedEntries[0].meta.keyId).toBeUndefined();
  });

  test('logs unmatched routes with fixed label "unmatched"', async () => {
    const app = buildTestApp();

    const res = await request(app).get('/unknown-path/foo/bar?query=1');
    expect(res.status).toBe(404);

    expect(loggedEntries).toHaveLength(1);
    const { meta } = loggedEntries[0];
    expect(meta.method).toBe('GET');
    expect(meta.route).toBe('unmatched');
    expect(meta.status).toBe(404);
  });

  test('disabled by default in test environment when not explicitly enabled', async () => {
    const app = express();
    // Default options (enabled not passed, NODE_ENV is test)
    app.use(createAccessLogMiddleware({ logger: mockLogger }));
    app.get('/api/silent', (req, res) => res.json({ ok: true }));

    await request(app).get('/api/silent');
    expect(loggedEntries).toHaveLength(0);
  });

  test('enabled when ACCESS_LOG=true environment variable is set', async () => {
    const prevAccessLog = process.env.ACCESS_LOG;
    process.env.ACCESS_LOG = 'true';

    try {
      const app = express();
      app.use(createAccessLogMiddleware({ logger: mockLogger }));
      app.get('/api/env-enabled', (req, res) => res.json({ ok: true }));

      await request(app).get('/api/env-enabled');
      expect(loggedEntries).toHaveLength(1);
      expect(loggedEntries[0].meta.route).toBe('/api/env-enabled');
    } finally {
      process.env.ACCESS_LOG = prevAccessLog;
    }
  });

  test('captures error status codes correctly', async () => {
    const app = buildTestApp();
    await request(app).get('/api/error');

    expect(loggedEntries).toHaveLength(1);
    expect(loggedEntries[0].meta.status).toBe(500);
  });
});

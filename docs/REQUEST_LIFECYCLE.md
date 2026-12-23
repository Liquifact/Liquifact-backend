# Request lifecycle

Liquifact processes HTTP requests through the following layers (simplified):

1. **Express bootstrap** (`app.js`) — body parsers, trust proxy, global error handler registration.
2. **Correlation / logging** — request id and structured log context attached early.
3. **Rate limiting & security headers** — applied before route matching on API paths.
4. **Authentication** — `authenticateToken` on protected routes; JWT algorithm allowlist, issuer, audience.
5. **Tenant extraction** — `extractTenant` after auth for multi-tenant routes.
6. **Route handler** — business logic; errors thrown as `AppError` (RFC 7807).
7. **Error middleware** — serializes `AppError` and unexpected failures consistently.

Deprecated routes may mount `deprecation` middleware to emit `Deprecation`, `Sunset`, and `Link` headers (RFC 8594).

See also: `src/middleware/stacks.js` for composed middleware chains per route group.

## Graceful shutdown

On `SIGTERM` or `SIGINT`, `shutdown()` in `src/server.js` runs these steps in order:

1. Stop accepting new connections with `server.close()`.
2. Wait for in-flight HTTP requests to finish.
3. Run the `onBeforeExit` hooks in registration order. `src/index.js` registers:
   - `store.flush()` — writes any debounced JSON file mutations to disk immediately.
   - `deliver.drain(timeoutMs)` — waits for in-flight and queued webhook deliveries, including retry timers.
4. Exit with code 0 when all hooks resolve.

The whole drain (in-flight requests plus hooks) is bounded by `SHUTDOWN_TIMEOUT_MS` (default 10000). When the timeout expires, open connections are closed and the process exits with code 1. A hook that throws or rejects is logged and also causes exit code 1. Repeated signals share one shutdown promise, so hooks run only once.

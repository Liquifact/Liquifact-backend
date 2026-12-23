# Runbook: API Keys Subsystem

## Overview

The API key subsystem authenticates service and SME requests with a static
registry from the `API_KEYS` environment variable. There is no database table
and no runtime key issuance: keys are provisioned by changing `API_KEYS` and
restarting or redeploying the process.

**Source of truth:**

- Configuration and parsing: `src/config.js` (`parseApiKeys()`)
- Request authentication and authorization: `src/middleware/auth.js`
- Invoice SME binding: `src/routes/invoices.js` (`applySmeIdentity()`)
- Key generator: `scripts/new-api-key.js` (`npm run apikey:new`)

## How it works

1. A client sends a request with `Authorization: Bearer <key>` or
   `X-API-Key: <key>`.
2. `requireRole()` extracts and hashes the key, then compares it in constant
   time against every `API_KEYS` entry.
3. On a match, `req.principal` is set to `{ keyId, role, smeId? }` and the
   route's allowed roles are checked.
4. Mutating routes use `req.principal` to record `createdBy`, enforce SME key
   binding and invoice ownership.

## Configuration

### `API_KEYS`

Comma-separated entries:

```
id:role:sha256hex
id:sme:sha256hex:SME_...
```

| Segment | Required | Notes |
|---------|----------|-------|
| `id` | yes | 1-64 letters, digits, `_` or `-`. |
| `role` | yes | `sme`, `investor` or `admin`. |
| `sha256hex` | yes | 64-character hex SHA-256 hash of the raw key. |
| `smeId` | no | Only for `role` `sme`. Must match `^SME_[A-Za-z0-9-]{1,64}$`. Binds the key to one SME. |

Generate an entry with:

```
npm run apikey:new -- --role sme --id my-sme-key --sme-id SME_...
```

The raw key is printed once. Only the hash is written to the `API_KEYS` entry.

### `REQUIRE_SME_KEY_BINDING`

Default `false`. When `true`, `POST /api/invoices` rejects unbound `sme` keys
with `403 SME_KEY_BINDING_REQUIRED`. Set this to `true` in production to
require every SME key to use the four-segment bound form.

### `REQUIRE_SME_VERIFICATION`

Default `false`. When `true`, invoice creation requires a verified `smeId` and
takes `sme`/`smeAddress` from the SME record. A bound key uses its bound SME id
when the body omits `smeId`.

## Common failure modes

### 1. Missing header or malformed credentials -> `401 UNAUTHENTICATED`

The client did not send a valid `Authorization: Bearer <key>` or non-empty
`X-API-Key` header.

### 2. Unknown key -> `401 UNAUTHENTICATED`

The key does not match any configured entry. Check for a typo, a rotated key
that was removed, or a missing `API_KEYS` value.

### 3. Forbidden role -> `403 FORBIDDEN`

The key role is not allowed on the route. SME keys can create and cancel
invoices and upload documents; investors fund; admins can use all routes.

### 4. SME key mismatch -> `403 SME_KEY_MISMATCH`

A bound `sme` key sent a different `smeId` in the invoice body. Change the body
to omit `smeId` (to use the bound SME) or match the bound SME id.

### 5. Unbound SME key with strict binding -> `403 SME_KEY_BINDING_REQUIRED`

`REQUIRE_SME_KEY_BINDING=true` is set and the key has only three segments.
Rotate the key to the four-segment form using
`npm run apikey:new -- --role sme --sme-id SME_...`.

### 6. Not invoice owner -> `403 NOT_INVOICE_OWNER`

The SME key neither created the invoice nor is bound to `invoice.smeId`.

### 7. Startup fails with `ConfigError`

`parseApiKeys()` rejects:

- Entry with fewer than 3 or more than 4 colon-separated segments.
- Invalid key id, unknown role or non-hex SHA-256 hash.
- Fourth segment on a non-`sme` role.
- Fourth segment that is not a valid `SME_...` id.

Fix the named `API_KEYS entry #N` and restart.

### 8. Production fails closed with `503 AUTH_NOT_CONFIGURED`

`API_KEYS` is empty in production. Configure at least one key.

## Recovery steps

### Rotating a key

1. Generate the replacement entry with `npm run apikey:new`.
2. Add it to `API_KEYS` (comma-separated) and deploy.
3. Switch the client to the new raw key.
4. Remove the old entry and deploy again.

### Revoking a compromised key

1. Remove the entry from `API_KEYS` (or rotate its hash).
2. Deploy. The registry is read from configuration at startup.
3. Check the audit log for `auth.denied` entries and invoice activity from the
   compromised key id.

### Binding an existing SME key to an SME

A binding is part of the key entry. Generate a new bound key with
`--sme-id SME_...`, deploy it as a new entry, switch the client, then remove
the unbound entry and enable `REQUIRE_SME_KEY_BINDING=true`.

## Cross-references

- Parsing and flags: `src/config.js`
- Authentication and ownership: `src/middleware/auth.js`
- SME identity enforcement: `src/routes/invoices.js`
- Key generation: `scripts/new-api-key.js`
- Tests: `tests/apiKeyAuth.test.js`, `tests/invoice-ownership.test.js`,
  `tests/config.test.js`, `tests/smes.test.js`

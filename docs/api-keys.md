# API Keys

This document describes the API key authentication contract used by
Liquifact-backend: how keys are configured, the request headers, the roles and
SME binding rules, the error codes, and where the authentication is applied.

There is no key-management HTTP endpoint. Keys are provisioned with the
`API_KEYS` environment variable and validated on each request by
`src/middleware/auth.js`. Only SHA-256 hashes are stored in configuration; raw
keys are never logged or returned.

## Configuring keys

`API_KEYS` is a comma-separated list of entries in one of two forms:

```
id:role:sha256hex
id:sme:sha256hex:SME_...
```

- `id`: 1-64 letters, digits, `_` or `-`. Recorded as `createdBy` on invoices.
- `role`: `sme`, `investor` or `admin`.
- `sha256hex`: 64-character hexadecimal SHA-256 hash of the raw key.
- `smeId` (optional fourth segment): an SME id matching
  `^SME_[A-Za-z0-9-]{1,64}$`. Only allowed when `role` is `sme`.

Example:

```
API_KEYS=acme-sme:sme:<sha256hex>:SME_3f1c2a4b-1111-2222-3333-444455556666,ops-admin:admin:<sha256hex>
```

Invalid entries (wrong number of segments, unknown role, bad hash, a fourth
segment on a non-`sme` key, or an invalid `smeId`) fail configuration loading
with `ConfigError`.

Generate a key and its configuration line with:

```
npm run apikey:new -- --role sme --id acme-sme --sme-id SME_...
```

`--sme-id` (alias `--sme`) is optional and is only accepted for `--role sme`.
Without it the script emits the unbound `id:role:hash` form.

## Request contract

Send the key in either header:

```
Authorization: Bearer <key>
X-API-Key: <key>
```

On success the middleware attaches a principal to the request:

```json
{
  "keyId": "acme-sme",
  "role": "sme",
  "smeId": "SME_3f1c2a4b-1111-2222-3333-444455556666"
}
```

`smeId` is present only on keys bound to an SME.

## SME key binding

A bound `sme` key may only create invoices for its own SME id on
`POST /api/invoices`:

- If the body omits `smeId`, the bound SME id is used.
- If the body contains a different `smeId`, the request fails with
  `403 SME_KEY_MISMATCH` (`application/problem+json`).
- The normal SME existence and verification checks still apply.

Unbound `sme` keys keep their legacy behaviour unless
`REQUIRE_SME_KEY_BINDING=true` is set. With that flag, an unbound `sme` key
cannot create invoices and receives `403 SME_KEY_BINDING_REQUIRED`.
Admin keys are not restricted by key binding.

For invoice mutations (cancel and document upload), `assertOwnerOrAdmin`
accepts an `sme` key when either:

- `invoice.createdBy` equals the key id, or
- the key is bound to an SME and `invoice.smeId` equals that bound SME id.

Otherwise the request fails with `403 NOT_INVOICE_OWNER`.

### Flags

| Variable | Default | Effect |
|----------|---------|--------|
| `REQUIRE_SME_VERIFICATION` | `false` | Requires a verified `smeId` on invoice creation and copies name/address from the SME record. |
| `REQUIRE_SME_KEY_BINDING` | `false` | Rejects unbound `sme` API keys on invoice creation. |

## Error codes

| Status | Code | Condition |
|--------|------|-----------|
| `401` | `UNAUTHENTICATED` | Missing, malformed or unknown API key. Includes `WWW-Authenticate: Bearer`. |
| `403` | `FORBIDDEN` | Valid key, but the role is not allowed on the route. |
| `403` | `SME_KEY_MISMATCH` | A bound key tried to create an invoice for another `smeId`. |
| `403` | `SME_KEY_BINDING_REQUIRED` | `REQUIRE_SME_KEY_BINDING=true` and the key is not bound to an SME. |
| `403` | `NOT_INVOICE_OWNER` | The SME key does not own the invoice and is not bound to its SME. |
| `503` | `AUTH_NOT_CONFIGURED` | Production with an empty `API_KEYS` (fails closed). |

Denied authentication attempts are written to the audit log as `auth.denied`
without raw keys or key hashes.

## Security notes

- Key lookup hashes the presented value and compares in constant time across
  every configured entry.
- Error responses never echo the submitted key or its hash.
- Bound SME keys cannot impersonate another verified SME by changing `smeId`
  in the request body.

## Testing

Coverage lives in `tests/apiKeyAuth.test.js`,
`tests/invoice-ownership.test.js`, `tests/config.test.js` and
`tests/smes.test.js`.

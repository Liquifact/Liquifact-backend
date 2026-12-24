'use strict';

/**
 * @fileoverview Error catalog and RFC 7807 problem+json helpers.
 *
 * `ERROR_CATALOG` is the single source of truth for error codes; every code
 * maps to a fixed HTTP status, title, and description. `ApiError` turns one of
 * those entries (optionally with a per-request `detail`) into a throwable that
 * the global error handler renders as `application/problem+json`. `sendProblem`
 * renders directly, for handlers that cannot throw.
 *
 * @module errors
 */

const ERROR_BASE_URI = 'https://liquifact-backend.vercel.app/errors/';

const ERROR_CATALOG = {
  INTERNAL: {
    title: 'Internal Server Error',
    status: 500,
    description: 'An unexpected error occurred.',
  },
  BAD_REQUEST: {
    title: 'Bad Request',
    status: 400,
    description: 'The request could not be understood.',
  },
  UNAUTHORIZED: {
    title: 'Unauthorized',
    status: 401,
    description: 'Missing or invalid authentication.',
  },
  FORBIDDEN: {
    title: 'Forbidden',
    status: 403,
    description: 'The authenticated caller is not allowed to perform this action.',
  },
  NOT_FOUND: {
    title: 'Not Found',
    status: 404,
    description: 'The requested resource does not exist.',
  },
  CONFLICT: {
    title: 'Conflict',
    status: 409,
    description: 'The request conflicts with the current state of the resource.',
  },
  UNPROCESSABLE: {
    title: 'Unprocessable Entity',
    status: 422,
    description: 'The request was understood but could not be processed.',
  },
  METHOD_NOT_ALLOWED: {
    title: 'Method Not Allowed',
    status: 405,
    description: 'The HTTP method is not supported for this route.',
  },
  INVALID_JSON: {
    title: 'Malformed JSON',
    status: 400,
    description: 'The request body contains invalid JSON syntax.',
  },
  PAYLOAD_TOO_LARGE: {
    title: 'Payload Too Large',
    status: 413,
    description: 'The request body exceeds the maximum allowed size of 100 KB.',
  },
  UNSUPPORTED_MEDIA_TYPE: {
    title: 'Unsupported Media Type',
    status: 415,
    description: 'The request Content-Type is not supported. Use application/json.',
  },
  VALIDATION_FAILED: {
    title: 'Validation Failed',
    status: 400,
    description: 'One or more request fields failed validation.',
  },
  INVALID_STATUS_FILTER: {
    title: 'Invalid Status Filter',
    status: 400,
    description: 'The status query parameter must be one of: open, funded, settled, cancelled.',
  },
  INVOICE_NOT_FOUND: {
    title: 'Invoice Not Found',
    status: 404,
    description: 'No invoice exists with the given identifier.',
  },
  INVOICE_NOT_OPEN: {
    title: 'Invoice Not Open',
    status: 409,
    description: 'The operation requires the invoice to be in open status.',
  },
  DUPLICATE_INVOICE: {
    title: 'Duplicate Invoice',
    status: 409,
    description: 'An invoice with the same invoice number already exists for this SME.',
  },
  POSSIBLE_DUPLICATE: {
    title: 'Possible Duplicate Invoice',
    status: 409,
    description: 'An invoice with the same SME, debtor, amount and due date already exists; confirm it is not a duplicate to proceed.',
  },
  SME_ID_REQUIRED: {
    title: 'SME ID Required',
    status: 400,
    description: 'An smeId is required when SME verification is enabled.',
  },
  SME_NOT_FOUND: {
    title: 'SME Not Found',
    status: 404,
    description: 'No SME exists with the given identifier.',
  },
  SME_NOT_VERIFIED: {
    title: 'SME Not Verified',
    status: 403,
    description: 'Only verified SMEs may create invoices.',
  },
  SME_SUSPENDED: {
    title: 'SME Suspended',
    status: 409,
    description: 'The linked SME is suspended or rejected and its invoices cannot be funded.',
  },
  INVOICE_MATURED: {
    title: 'Invoice Matured',
    status: 409,
    description: 'The invoice has reached or passed its maturity date.',
  },
  EXCEEDS_CAPACITY: {
    title: 'Exceeds Capacity',
    status: 422,
    description: 'The requested amount exceeds the remaining funding capacity of the invoice.',
  },
  INVESTOR_REQUIRED: {
    title: 'Investor Required',
    status: 400,
    description: 'An investor address is required to fund an invoice.',
  },
  INVALID_INVESTOR_ADDRESS: {
    title: 'Invalid Investor Address',
    status: 400,
    description: 'The provided investor address is not a valid Stellar public key.',
  },
  SELF_FUNDING_NOT_ALLOWED: {
    title: 'Self-Funding Not Allowed',
    status: 422,
    description: 'The SME cannot fund their own invoice.',
  },
  INVESTOR_NOT_ALLOWLISTED: {
    title: 'Investor Not Allowlisted',
    status: 403,
    description: 'The investor address is not allowlisted on the linked escrow contract.',
  },
  ALLOWLIST_UNAVAILABLE: {
    title: 'Allowlist Check Unavailable',
    status: 503,
    description: 'Unable to verify investor allowlist status against the linked escrow contract.',
  },
  INVALID_AMOUNT: {
    title: 'Invalid Amount',
    status: 400,
    description: 'The amount must be a positive decimal string with at most 7 fractional digits.',
  },
  INVALID_AS_OF: {
    title: 'Invalid As-Of Date',
    status: 400,
    description: 'The asOf parameter must be a valid date in YYYY-MM-DD format.',
  },
  INVALID_CURSOR: {
    title: 'Invalid Cursor',
    status: 400,
    description: 'The cursor parameter must be a valid opaque pagination cursor (1–100 items per page).',
  },
  INVALID_LIMIT: {
    title: 'Invalid Limit',
    status: 400,
    description: 'The limit parameter must be an integer between 1 and 100.',
  },
  INVALID_DIGEST: {
    title: 'Invalid Digest',
    status: 400,
    description: 'The sha256 field must be a 64-character hexadecimal string.',
  },
  NO_FILE: {
    title: 'No File Provided',
    status: 400,
    description: 'No file was found in the multipart upload.',
  },
  FILE_TOO_LARGE: {
    title: 'File Too Large',
    status: 413,
    description: 'The uploaded file exceeds the maximum size of 5 MiB.',
  },
  UPLOAD_ERROR: {
    title: 'Upload Error',
    status: 400,
    description: 'An error occurred while processing the file upload.',
  },
  DOCUMENT_EXISTS: {
    title: 'Document Already Exists',
    status: 409,
    description: 'A document has already been uploaded for this invoice.',
  },
  DOCUMENT_NOT_FOUND: {
    title: 'Document Not Found',
    status: 404,
    description: 'No document has been uploaded for this invoice.',
  },
  DOCUMENT_EVICTED: {
    title: 'Document Evicted',
    status: 410,
    description: 'The document was evicted from the store to make room for a new entry.',
  },
  UNSAFE_PDF: {
    title: 'Unsafe PDF',
    status: 422,
    description: 'The uploaded PDF contains active content (/JavaScript or /Launch) and was rejected.',
  },
  ESCROW_LIVE_UNAVAILABLE: {
    title: 'Escrow Live Read Unavailable',
    status: 503,
    description: 'The live escrow read from Soroban RPC failed and strict mode was requested.',
  },
  ESCROW_READ_FAILED: {
    title: 'Escrow Read Failed',
    status: 502,
    description: 'The Soroban RPC read operation failed.',
  },
  NOT_ON_CHAIN: {
    title: 'Invoice Not On Chain',
    status: 409,
    description: 'The invoice is not tracked on-chain, so it cannot be reconciled against escrow state.',
  },
  RECONCILIATION_REPORT_NOT_FOUND: {
    title: 'Reconciliation Report Not Found',
    status: 404,
    description: 'No scheduled reconciliation report is available yet.',
  },
  INVALID_CONTRACT_ID: {
    title: 'Invalid Contract ID',
    status: 400,
    description: 'The supplied contract ID is not a valid Stellar contract address.',
  },
  ALREADY_LINKED: {
    title: 'Invoice Already Linked',
    status: 409,
    description: 'The invoice is already linked to a different escrow contract.',
  },
  CONTRACT_IN_USE: {
    title: 'Contract Already In Use',
    status: 409,
    description: 'The escrow contract is already linked to another invoice.',
  },
  ESCROW_NOT_FOUND: {
    title: 'Escrow Not Found',
    status: 422,
    description: 'The contract could not be read as a valid escrow.',
  },
  ESCROW_TERMS_MISMATCH: {
    title: 'Escrow Terms Mismatch',
    status: 422,
    description: 'The on-chain escrow terms do not match the invoice.',
  },
  ESCROW_STATE_MISMATCH: {
    title: 'Escrow State Mismatch',
    status: 409,
    description: 'The on-chain escrow state does not permit this invoice transition.',
  },
  NOT_LINKED: {
    title: 'Escrow Not Linked',
    status: 404,
    description: 'The invoice does not have a linked escrow contract.',
  },
  ESCROW_STATE_MISMATCH: {
    title: 'Escrow State Mismatch',
    status: 409,
    description: 'The linked on-chain escrow status does not permit this invoice transition.',
  },
  FUNDING_EXCEEDS_CAPACITY: {
    title: 'Funding Exceeds Capacity',
    status: 422,
    description: 'The contribution exceeds the remaining funding capacity of the invoice (set allowPartial to cap it).',
  },
  INVALID_STATE_TRANSITION: {
    title: 'Invalid State Transition',
    status: 409,
    description: 'The requested transition is not allowed from the current invoice state.',
  },
  REFUND_NOT_FOUND: {
    title: 'Refund Not Found',
    status: 404,
    description: 'The invoice has no refund with the given identifier.',
  },
  REFUND_ALREADY_COMPLETED: {
    title: 'Refund Already Completed',
    status: 409,
    description: 'The refund was already marked as completed.',
  },
  UNAUTHENTICATED: {
    title: 'Unauthenticated',
    status: 401,
    description: 'Authentication is required or the provided credentials are invalid.',
  },
  AUTH_NOT_CONFIGURED: {
    title: 'API Key Authentication Not Configured',
    status: 503,
    description: 'API key authentication is not configured for this deployment.',
  },
  ADMIN_TOKEN_NOT_CONFIGURED: {
    title: 'Admin Token Not Configured',
    status: 503,
    description: 'The admin API token is not configured for this deployment.',
  },
  NOT_INVOICE_OWNER: {
    title: 'Not Invoice Owner',
    status: 403,
    description: 'Only the SME key that created the invoice may mutate it.',
  },
  SME_KEY_MISMATCH: {
    title: 'SME Key Mismatch',
    status: 403,
    description: 'The API key is bound to a different SME than the requested smeId.',
  },
  SME_KEY_BINDING_REQUIRED: {
    title: 'SME Key Binding Required',
    status: 403,
    description: 'SME API keys must be bound to an SME when REQUIRE_SME_KEY_BINDING=true.',
  },
  MALFORMED_JSON: {
    title: 'Malformed JSON',
    status: 400,
    description: 'The request body contains invalid JSON syntax.',
  },
  PRECONDITION_FAILED: {
    title: 'Precondition Failed',
    status: 412,
    description: 'The If-Match precondition did not match the current version of the invoice.',
  },
  PRECONDITION_REQUIRED: {
    title: 'Precondition Required',
    status: 428,
    description: 'This operation requires an If-Match header carrying the current invoice version.',
  },
  ROUTE_NOT_FOUND: {
    title: 'Route Not Found',
    status: 404,
    description: 'The requested endpoint does not exist.',
  },
  RATE_LIMIT_EXCEEDED: {
    title: 'Too Many Requests',
    status: 429,
    description: 'Too many requests were sent in a given time window. Wait for Retry-After seconds before retrying.',
  },
  WEBHOOK_NOT_FOUND: {
    title: 'Webhook Not Found',
    status: 404,
    description: 'No webhook subscription exists with the given identifier.',
  },
  INDEXER_BUSY: {
    title: 'Indexer Busy',
    status: 409,
    description: 'An indexer run is already in progress; retry the request later.',
  },
  INDEXER_RUN_FAILED: {
    title: 'Indexer Run Failed',
    status: 500,
    description: 'The indexer run failed unexpectedly; check the server logs for details.',
  },
  RECONCILIATION_RUN_FAILED: {
    title: 'Reconciliation Run Failed',
    status: 500,
    description: 'The reconciliation run failed unexpectedly; check the server logs for details.',
  },
  MATURITY_BUSY: {
    title: 'Maturity Sweep Busy',
    status: 409,
    description: 'A maturity sweep is already in progress; retry the request later.',
  },
  RECONCILIATION_BUSY: {
    title: 'Reconciliation Busy',
    status: 409,
    description: 'A reconciliation run is already in progress; retry the request later.',
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    title: 'Idempotency Key Required',
    status: 400,
    description: 'An Idempotency-Key header is required when IDEMPOTENCY_REQUIRED=true.',
  },
  INVALID_IDEMPOTENCY_KEY: {
    title: 'Invalid Idempotency Key',
    status: 400,
    description: 'The Idempotency-Key header must be 8-128 characters using letters, digits, underscore or hyphen.',
  },
  IDEMPOTENCY_IN_PROGRESS: {
    title: 'Idempotency Key In Progress',
    status: 409,
    description: 'A request with this Idempotency-Key is still in progress; retry after the delay in Retry-After.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    title: 'Idempotency Key Reused',
    status: 422,
    description: 'The Idempotency-Key was already used with a different request payload.',
  },
};

class ApiError extends Error {
  constructor(status, code, title, { detail, errors, extra } = {}) {
    super(title);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.title = title;
    this.detail = detail;
    this.errors = errors;
    this.extra = extra;
  }

  toProblem(req) {
    const problem = {
      type: `${ERROR_BASE_URI}${this.code}`,
      title: this.title,
      status: this.status,
      code: this.code,
      instance: req?.originalUrl || '',
    };
    if (this.detail !== undefined) { problem.detail = this.detail; }
    if (this.errors !== undefined) { problem.errors = this.errors; }
    if (this.extra !== undefined) { Object.assign(problem, this.extra); }
    problem.error = this.extra?.error || this.title;
    if (req?.id) { problem.requestId = req.id; }
    return problem;
  }
}

function badRequest(code, detail, errors) {
  const entry = ERROR_CATALOG[code];
  if (!entry) { throw new Error(`Unknown error code: ${code}`); }
  return new ApiError(entry.status, code, entry.title, { detail, errors });
}

function notFound(code, detail) {
  const entry = ERROR_CATALOG[code];
  if (!entry) { throw new Error(`Unknown error code: ${code}`); }
  return new ApiError(entry.status, code, entry.title, { detail });
}

function conflict(code, detail) {
  const entry = ERROR_CATALOG[code];
  if (!entry) { throw new Error(`Unknown error code: ${code}`); }
  return new ApiError(entry.status, code, entry.title, { detail });
}

function unprocessable(code, detail) {
  const entry = ERROR_CATALOG[code];
  if (!entry) { throw new Error(`Unknown error code: ${code}`); }
  return new ApiError(entry.status, code, entry.title, { detail });
}

function internal(detail) {
  return new ApiError(500, 'INTERNAL', ERROR_CATALOG.INTERNAL.title, { detail });
}

function sendProblem(req, res, code, { status, detail, errors, extra } = {}) {
  const entry = ERROR_CATALOG[code];
  if (!entry) { throw new Error(`Unknown error code: ${code}`); }
  const error = new ApiError(status || entry.status, code, entry.title, { detail, errors, extra });
  return res.status(error.status).set('Content-Type', 'application/problem+json').json(error.toProblem(req));
}

function getCatalogEntry(code) {
  return ERROR_CATALOG[code] || null;
}

function getAllCatalogEntries() {
  return Object.entries(ERROR_CATALOG).map(([code, entry]) => ({ code, ...entry }));
}

module.exports = {
  ApiError,
  ERROR_CATALOG,
  ERROR_BASE_URI,
  badRequest,
  notFound,
  conflict,
  unprocessable,
  internal,
  sendProblem,
  getCatalogEntry,
  getAllCatalogEntries,
};

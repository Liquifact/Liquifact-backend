'use strict';

const config = require('./config');
const { SORTS } = require('./services/invoice-query');
const { EVENT_TYPES } = require('./indexer/decode');

const { OpenApiGeneratorV3 } = require('@asteasolutions/zod-to-openapi');
const { registry } = require('./schemas');

/**
 * Component schemas generated once from the zod registry (src/schemas), the
 * same schemas the routes validate with, so docs cannot drift from behaviour.
 */
const GENERATED_SCHEMAS = new OpenApiGeneratorV3(registry.definitions).generateComponents().components.schemas;

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const Invoice = ref('Invoice');

/**
 * Optimistic concurrency: fund/settle/cancel/escrow-link honor an optional
 * If-Match header carrying the invoice's strong ETag. A missing header yields
 * 428 only when REQUIRE_IF_MATCH=true; a stale value yields 412.
 */
const IfMatchHeader = {
  name: 'If-Match',
  in: 'header',
  required: false,
  description: 'Strong ETag of the invoice version the client last read (e.g. `"3"`). Mismatch returns 412 PRECONDITION_FAILED; absence returns 428 when REQUIRE_IF_MATCH=true.',
  schema: { type: 'string', example: '"3"' },
};

const FundingError = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    code: { type: 'string', enum: ['FUNDING_EXCEEDS_CAPACITY', 'INVALID_AMOUNT', 'SME_SUSPENDED'] },
    remainingCapacity: { type: 'string', pattern: '^\\d+(\\.\\d{1,7})?$', description: 'Remaining capacity at the time of rejection (decimal string)' },
  },
};

/** Result of one maturity sweep. */
const MaturitySweepResult = {
  type: 'object',
  required: ['checkedAt', 'graceDays', 'scanned', 'alerts', 'alertedInvoiceIds'],
  properties: {
    checkedAt: { type: 'string', format: 'date-time' },
    graceDays: { type: 'integer', minimum: 0, description: 'Days tolerated after the due date (MATURITY_GRACE_DAYS)' },
    scanned: { type: 'integer', description: 'Number of invoices inspected' },
    alerts: { type: 'integer', description: 'Number of invoice.overdue events emitted' },
    alertedInvoiceIds: { type: 'array', items: { type: 'string' } },
  },
};

/** Fund request body, generated from the FundInvoiceBody zod schema. */
const FundRequest = GENERATED_SCHEMAS.FundInvoiceBody;

const FundResponse = {
  type: 'object',
  properties: {
    data: Invoice,
    accepted: { type: 'string', description: 'Decimal string; present only when allowPartial is true and the amount was capped' },
    rejected: { type: 'string', description: 'Decimal string; present only when allowPartial is true and the amount was capped' },
  },
};

const Escrow = {
  type: 'object',
  properties: {
    invoice_id: { type: 'string' },
    amount: { type: 'string', description: 'Exact 7-decimal stroops' },
    sme_address: { type: 'string' },
    yield_bps: { type: 'integer' },
    status: { type: 'integer', description: '4 means cancelled' },
  },
};

const LinkError = {
  type: 'object',
  properties: {
    code: { type: 'string' },
    error: { type: 'string' },
    mismatches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          expected: { type: 'string', nullable: true },
          actual: { type: 'string', nullable: true },
        },
      },
    },
  },
};

/** Optional admin override body for settle/cancel on escrow-linked invoices. */
const ForceTransitionRequest = {
  type: 'object',
  properties: {
    force: { type: 'boolean', description: 'Admin override: bypasses the on-chain escrow state check. Requires a non-empty `reason`.' },
    reason: { type: 'string', description: 'Audited reason explaining why the on-chain check was bypassed.' },
  },
};

const InvestorPosition = {
  type: 'object',
  required: [
    'investor', 'contractId', 'contribution', 'contributionDecimal', 'claimablePayout', 'claimablePayoutDecimal',
    'claimed', 'effectiveYieldBps', 'claimNotBefore', 'claimNotBeforeIso', 'allowlist', 'latestLedger',
  ],
  properties: {
    investor: { type: 'string' },
    contractId: { type: 'string' },
    contribution: { type: 'string', description: 'Raw stroops' },
    contributionDecimal: { type: 'string', description: 'Amount with 7 decimals applied' },
    claimablePayout: { type: 'string', description: 'Raw stroops' },
    claimablePayoutDecimal: { type: 'string' },
    claimed: { type: 'boolean' },
    effectiveYieldBps: { type: 'integer' },
    claimNotBefore: { type: 'integer' },
    claimNotBeforeIso: { type: 'string', format: 'date-time', nullable: true },
    allowlist: {
      type: 'object',
      required: ['active', 'allowlisted', 'eligible'],
      properties: { active: { type: 'boolean' }, allowlisted: { type: 'boolean' }, eligible: { type: 'boolean' } },
    },
    latestLedger: { type: 'integer' },
  },
};

const json = (schema) => ({ content: { 'application/json': { schema } } });
const problemJson = (schema) => ({ content: { 'application/problem+json': { schema } } });

const Problem = {
  type: 'object',
  required: ['type', 'title', 'status', 'code', 'instance', 'requestId'],
  properties: {
    type: { type: 'string', format: 'uri', description: 'A URI reference that identifies the problem type' },
    title: { type: 'string', description: 'A short, human-readable summary of the problem type' },
    status: { type: 'integer', description: 'The HTTP status code generated by the origin server for this occurrence of the problem' },
    code: { type: 'string', description: 'A stable, machine-readable error code' },
    requestId: { type: 'string', description: 'The request identifier also returned in the X-Request-Id response header' },
    detail: { type: 'string', description: 'A human-readable explanation specific to this occurrence of the problem' },
    instance: { type: 'string', format: 'uri', description: 'A URI reference that identifies the specific occurrence of the problem' },
    errors: {
      type: 'array',
      description: 'Optional array of per-field validation errors',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: {
          field: { type: 'string', description: 'The field name that failed validation' },
          message: { type: 'string', description: 'A human-readable validation error message' },
        },
      },
    },
    error: { type: 'string', description: 'Legacy field equal to title for backward compatibility (will be removed in next release)' },
  },
};

const PreconditionFailedProblem = {
  ...Problem,
  properties: {
    ...Problem.properties,
    code: { type: 'string', enum: ['PRECONDITION_FAILED'] },
  },
};

const PreconditionRequiredProblem = {
  ...Problem,
  properties: {
    ...Problem.properties,
    code: { type: 'string', enum: ['PRECONDITION_REQUIRED'] },
  },
};

const EscrowLiveUnavailableProblem = {
  type: 'object',
  required: ['type', 'title', 'status', 'code', 'instance', 'requestId'],
  properties: {
    type: { type: 'string', format: 'uri' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string', enum: ['ESCROW_LIVE_UNAVAILABLE'] },
    requestId: { type: 'string', description: 'The request identifier also returned in the X-Request-Id response header' },
    detail: { type: 'string' },
    instance: { type: 'string', format: 'uri' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
    error: { type: 'string' },
  },
};

const ValidationFailedProblem = {
  type: 'object',
  required: ['type', 'title', 'status', 'code', 'instance', 'requestId'],
  properties: {
    type: { type: 'string', format: 'uri' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string', enum: ['VALIDATION_FAILED'] },
    requestId: { type: 'string', description: 'The request identifier also returned in the X-Request-Id response header' },
    detail: { type: 'string' },
    instance: { type: 'string', format: 'uri' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
    error: { type: 'string' },
  },
};

const ErrorCatalogEntry = {
  type: 'object',
  required: ['code', 'title', 'status', 'description', 'type'],
  properties: {
    code: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    description: { type: 'string' },
    type: { type: 'string', format: 'uri' },
  },
};

const ErrorBody = {
  type: 'object',
  properties: { error: { type: 'string' }, detail: { type: 'string' }, details: { type: 'array', items: { type: 'string' } } },
};
const DuplicateProblem = {
  type: 'object',
  required: ['type', 'title', 'status', 'code', 'instance', 'requestId', 'existingId'],
  properties: {
    ...Problem.properties,
    code: { type: 'string', enum: ['DUPLICATE_INVOICE', 'POSSIBLE_DUPLICATE', 'IDEMPOTENCY_IN_PROGRESS'] },
    existingId: { type: 'string', pattern: '^[A-Za-z0-9_]{1,32}$', description: 'ID of the invoice that collided' },
  },
};

const DocumentMeta = {
  type: 'object',
  properties: {
    sha256Hex: { type: 'string', description: 'SHA-256 hex digest of the PDF bytes', example: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
    sizeBytes: { type: 'integer', description: 'File size in bytes', example: 12345 },
    uploadedAt: { type: 'string', format: 'date-time', description: 'ISO 8601 upload timestamp' },
    originalName: { type: 'string', description: 'Sanitised original filename (≤120 chars)', example: 'invoice-001.pdf' },
  },
};

/** Raw stroop amount as a decimal integer string (7 decimals). */
const StroopString = { type: 'string', pattern: '^\\d+$', example: '1000000000' };

/** Amount converted to whole units with a fixed 7 decimal places. */
const Refund = {
  type: 'object',
  required: ['id', 'invoiceId', 'investor', 'amount', 'status', 'source', 'createdAt', 'completedAt'],
  properties: {
    id: { type: 'string', example: 'RFD_0001' },
    invoiceId: { type: 'string', example: 'INV_0002' },
    investor: { type: 'string', description: 'Stellar address owed the refund' },
    amount: { type: 'string', pattern: '^\\d+(\\.\\d{1,7})?$', example: '18000', description: 'Total principal owed back, as a decimal string in the invoice currency' },
    status: { type: 'string', enum: ['pending', 'completed'] },
    source: { type: 'string', enum: ['api', 'chain'], description: 'Whether the API or an on-chain event cancelled the invoice' },
    createdAt: { type: 'string', format: 'date-time' },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const DecimalString = { type: 'string', pattern: '^\\d+\\.\\d{7}$', example: '100.0000000' };

/**
 * Typed escrow state returned identically by the live (Soroban RPC) and
 * snapshot read paths.
 */
const EscrowState = {
  type: 'object',
  required: [
    'invoiceId',
    'admin',
    'smeAddress',
    'amount',
    'fundingTarget',
    'fundedAmount',
    'amountDecimal',
    'fundingTargetDecimal',
    'fundedAmountDecimal',
    'yieldBps',
    'maturity',
    'maturityIso',
    'status',
    'statusCode',
  ],
  properties: {
    invoiceId: { type: 'string', example: 'INV_0001' },
    admin: { type: 'string', example: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5' },
    smeAddress: { type: 'string', example: 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5' },
    amount: { ...StroopString, description: 'Raw amount in stroops (7 decimals)' },
    fundingTarget: { ...StroopString, description: 'Raw funding target in stroops' },
    fundedAmount: { ...StroopString, description: 'Raw funded amount in stroops' },
    amountDecimal: { ...DecimalString, description: 'Amount as a fixed 7-decimal string' },
    fundingTargetDecimal: { ...DecimalString, description: 'Funding target as a fixed 7-decimal string' },
    fundedAmountDecimal: { ...DecimalString, description: 'Funded amount as a fixed 7-decimal string' },
    yieldBps: { type: 'integer', minimum: 0, maximum: 10000, example: 800 },
    maturity: { type: 'integer', minimum: 0, description: 'Maturity as unix seconds', example: 1800132005 },
    maturityIso: { type: 'string', format: 'date-time', example: '2027-01-17T00:13:25.000Z' },
    status: {
      type: 'string',
      enum: ['open', 'funded', 'settled', 'withdrawn', 'cancelled', 'unknown'],
      description: 'Human-readable status; unknown contract codes map to "unknown"',
    },
    statusCode: { type: 'integer', minimum: 0, description: 'Raw contract status code (0 open, 1 funded, 2 settled, 3 withdrawn, 4 cancelled)' },
  },
};

/** Response of GET /api/escrow/live. */
const EscrowLiveResponse = {
  type: 'object',
  required: ['source', 'contractId', 'network', 'escrow'],
  properties: {
    source: { type: 'string', enum: ['soroban-rpc', 'snapshot'], description: 'Where the payload came from' },
    contractId: { type: 'string' },
    network: { type: 'string', example: 'testnet' },
    escrow: { $ref: '#/components/schemas/EscrowState' },
    latestLedger: { type: 'integer', description: 'Ledger the live read came from (present only when source is soroban-rpc)' },
    snapshotCapturedAt: { type: 'string', format: 'date-time', description: 'When the fallback snapshot was captured (present only when source is snapshot)' },
    warning: {
      type: 'object',
      required: ['code'],
      description: 'Present only when the live read failed and the snapshot was served',
      properties: { code: { type: 'string', enum: ['LIVE_READ_FAILED'] } },
    },
  },
};

/** Response of GET /health and GET /healthz. */
const HealthResponse = {
  type: 'object',
  required: ['status', 'service', 'version', 'timestamp', 'uptimeSeconds'],
  properties: {
    status: { type: 'string', enum: ['ok'], description: 'Always "ok": the liveness probe never checks dependencies' },
    service: { type: 'string', example: 'liquifact-api' },
    version: { type: 'string', example: '1.0.0' },
    timestamp: { type: 'string', format: 'date-time' },
    uptimeSeconds: { type: 'integer', minimum: 0, description: 'Seconds since the process started' },
  },
};

/** Short, non-sensitive failure codes reported by the readiness checks. */
const ReadinessErrorCode = {
  type: 'string',
  enum: ['TIMEOUT', 'PASSPHRASE_MISMATCH', 'STALE_LEDGER', 'CONTRACT_NOT_FOUND', 'RPC_ERROR'],
  description: 'Present only on the failing check; raw upstream messages are never returned',
};

/** Response of GET /ready. */
const ReadinessResponse = {
  type: 'object',
  required: ['status', 'checks'],
  properties: {
    status: { type: 'string', enum: ['ready', 'not_ready'] },
    checks: {
      type: 'object',
      required: ['rpc', 'network', 'ledger', 'contract'],
      properties: {
        rpc: {
          type: 'object',
          required: ['ok'],
          description: 'The Soroban RPC answers and reports itself as healthy',
          properties: {
            ok: { type: 'boolean' },
            latencyMs: { type: 'integer', minimum: 0, description: 'Round-trip time of the health call' },
            error: ReadinessErrorCode,
          },
        },
        network: {
          type: 'object',
          required: ['ok', 'expected', 'actual'],
          description: 'The RPC serves the network the API is configured for',
          properties: {
            ok: { type: 'boolean' },
            expected: { type: 'string', description: 'Configured network passphrase' },
            actual: { type: 'string', nullable: true, description: 'Network passphrase reported by the RPC' },
            error: ReadinessErrorCode,
          },
        },
        ledger: {
          type: 'object',
          required: ['ok'],
          description: 'The latest ledger is recent enough to be served by a healthy node',
          properties: {
            ok: { type: 'boolean' },
            sequence: { type: 'integer', nullable: true, description: 'Sequence of the latest ledger' },
            ageSeconds: {
              type: 'integer',
              nullable: true,
              minimum: 0,
              description: 'Age of the latest ledger; null when the RPC does not expose a ledger close time',
            },
            error: ReadinessErrorCode,
          },
        },
        contract: {
          type: 'object',
          required: ['ok'],
          description: 'The configured escrow contract is deployed on the RPC network',
          properties: {
            ok: { type: 'boolean' },
            error: ReadinessErrorCode,
          },
        },
      },
    },
  },
};
const Mismatch = {
  type: 'object',
  properties: {
    field: { type: 'string', example: 'fundedAmount' },
    investor: { type: 'string', description: 'Investor address for an investorContribution mismatch' },
    expected: { type: 'string', description: 'Expected contribution in stroops, summed from off-chain records' },
    actual: { type: 'string', description: 'Actual contribution in stroops read from the linked contract' },
    offChain: { example: '1000000000' },
    onChain: { example: '0' },
    severity: { type: 'string', enum: ['critical', 'warning'] },
  },
  required: ['field', 'offChain', 'onChain', 'severity'],
};

const ReconciliationResult = {
  type: 'object',
  properties: {
    invoiceId: { type: 'string', example: 'INV_0001' },
    contractId: { type: 'string', example: 'CDQCKR2YU...' },
    status: {
      type: 'string',
      enum: ['in_sync', 'drift', 'missing_on_chain', 'error'],
    },
    code: { type: 'string', example: 'RPC_ERROR', description: 'Only present when status is error' },
    detail: {
      type: 'string',
      enum: ['RPC_TIMEOUT', 'RPC_ERROR'],
      description:
        'Short failure code (status=error only): RPC_TIMEOUT when the Soroban RPC read timed out, ' +
        'RPC_ERROR for any other read failure. Raw RPC error messages are logged server-side and never returned.',
    },
    mismatches: { type: 'array', items: Mismatch },
  },
  required: ['invoiceId', 'contractId', 'status', 'mismatches'],
};

const ReconciliationReport = {
  type: 'object',
  properties: {
    checkedAt: { type: 'string', format: 'date-time' },
    summary: {
      type: 'object',
      properties: {
        inSync: { type: 'integer' },
        drift: { type: 'integer' },
        missing: { type: 'integer' },
        error: { type: 'integer' },
      },
      required: ['inSync', 'drift', 'missing', 'error'],
    },
    results: { type: 'array', items: ReconciliationResult },
  },
  required: ['checkedAt', 'summary', 'results'],
};

const AuditEntry = {
  type: 'object',
  description:
    'One append-only audit record. `hash` = sha256(prevHash + canonicalJSON(entry without hash)); the first entry ' +
    'links to a prevHash of 64 zeros.',
  required: ['seq', 'at', 'action', 'resourceType', 'outcome', 'statusCode', 'prevHash', 'hash'],
  properties: {
    seq: { type: 'integer', example: 3 },
    at: { type: 'string', format: 'date-time' },
    action: { type: 'string', example: 'invoice.fund' },
    resourceType: { type: 'string', example: 'invoice' },
    resourceId: { type: 'string', nullable: true, example: 'INV_0002' },
    actor: { type: 'string', example: 'anonymous' },
    ip: { type: 'string', nullable: true, description: 'Client IP truncated to /24 (IPv4) or /48 (IPv6)', example: '203.0.113.0/24' },
    requestId: { type: 'string', nullable: true },
    outcome: { type: 'string', enum: ['success', 'rejected'] },
    statusCode: { type: 'integer', example: 200 },
    before: { type: 'object', nullable: true, additionalProperties: true },
    after: { type: 'object', nullable: true, additionalProperties: true },
    metadata: { type: 'object', nullable: true, additionalProperties: true },
    prevHash: { type: 'string', example: '0000000000000000000000000000000000000000000000000000000000000000' },
    hash: { type: 'string' },
  },
};

const AuditList = {
  type: 'object',
  required: ['data', 'count', 'nextAfter'],
  properties: {
    data: { type: 'array', items: { $ref: '#/components/schemas/AuditEntry' } },
    count: { type: 'integer' },
    nextAfter: { type: 'integer', nullable: true, description: 'Pass as `after` to get the next page; null on the last page' },
  },
};

const AuditVerification = {
  type: 'object',
  required: ['valid'],
  properties: {
    valid: { type: 'boolean' },
    entries: { type: 'integer', description: 'Number of entries checked (when valid)' },
    brokenAt: { type: 'integer', description: 'seq of the first entry that fails verification (when not valid)' },
  },
};

const adminSecurity = [{ adminBearer: [] }];
const adminErrors = {
  401: { description: 'Missing or invalid admin token', ...json(ErrorBody) },
  503: { description: 'ADMIN_API_TOKEN is not configured on the server', ...json(ErrorBody) },
};

const WebhookSubscription = {
  type: 'object',
  properties: {
    id: { type: 'string', example: 'wh_a1b2c3d4e5f6a7b8' },
    url: { type: 'string', format: 'uri', example: 'https://example.com/hooks' },
    events: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['invoice.created', 'invoice.funding_received', 'invoice.funded', 'invoice.settled', 'invoice.cancelled', 'invoice.refund_recorded', 'invoice.reconciliation_drift', 'invoice.overdue'],
      },
    },
    status: { type: 'string', enum: ['enabled', 'disabled', 'half-open'] },
    consecutiveFailures: { type: 'integer', minimum: 0 },
    disabledAt: { type: 'string', format: 'date-time', nullable: true },
    disabledReason: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time', description: 'Last URL/events update, when one has occurred' },
  },
};

const WebhookCreatedResponse = {
  type: 'object',
  properties: {
    id: { type: 'string', example: 'wh_a1b2c3d4e5f6a7b8' },
    secret: {
      type: 'string',
      description: 'base64url-encoded 32-byte signing secret. Shown once, store it securely.',
      example: 'abc123...',
    },
    url: { type: 'string', format: 'uri' },
    events: { type: 'array', items: { type: 'string' } },
    createdAt: { type: 'string', format: 'date-time' },
  },
};

const DeliveryAttempt = {
  type: 'object',
  properties: {
    attempt: { type: 'integer', example: 1 },
    status: { type: 'integer', nullable: true, example: 200 },
    durationMs: { type: 'integer', example: 142 },
    error: { type: 'string', nullable: true },
  },
};

const DeliveryRecord = {
  type: 'object',
  properties: {
    deliveryId: { type: 'string', example: 'dlv_a1b2c3d4e5f6' },
    eventId: { type: 'string', example: 'evt_a1b2c3d4e5f6a7b8' },
    eventType: { type: 'string', example: 'invoice.created' },
    webhookId: { type: 'string' },
    url: { type: 'string', format: 'uri' },
    status: { type: 'string', enum: ['pending', 'delivered', 'failed'] },
    attempts: { type: 'array', items: DeliveryAttempt },
    createdAt: { type: 'string', format: 'date-time' },
  },
};

const IdempotencyKeyParam = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description:
    'Idempotency key for safe retries (8-128 chars: letters, digits, _ and -). A repeat with the same key and ' +
    'payload replays the first response; required when IDEMPOTENCY_REQUIRED=true.',
  schema: { type: 'string', minLength: 8, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
};

const IdempotencyHeaders = {
  'Idempotency-Key': { description: 'Echo of the request Idempotency-Key', schema: { type: 'string' } },
  'Idempotent-Replayed': {
    description: 'Present with value "true" when the response is a replay of a cached request',
    schema: { type: 'string' },
  },
};

const IdempotencyProblem = problemJson({ $ref: '#/components/schemas/Problem' });

/**
 * Shared idempotency failures. Every code is also resolvable through
 * GET /errors/{code}; the legacy `error` field repeats the code.
 */
const IdempotencyErrors = {
  400: {
    description: 'IDEMPOTENCY_KEY_REQUIRED or INVALID_IDEMPOTENCY_KEY: the key is missing when required, or not 8-128 letters, digits, _ or -',
    ...IdempotencyProblem,
  },
  409: {
    description: 'IDEMPOTENCY_IN_PROGRESS: a request with this key is still in flight; retry after Retry-After',
    headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'string' } } },
    ...IdempotencyProblem,
  },
  422: {
    description: 'IDEMPOTENCY_KEY_REUSED: the key was already used with a different payload',
    ...IdempotencyProblem,
  },
};

const authProblem = (codes) => ({
  type: 'object',
  required: ['type', 'title', 'status', 'code', 'instance', 'error'],
  properties: {
    ...Problem.properties,
    code: { type: 'string', description: 'A stable, machine-readable error code', enum: codes },
  },
});

const UnauthenticatedProblem = authProblem(['UNAUTHENTICATED']);
const ForbiddenProblem = authProblem(['FORBIDDEN']);
const AuthNotConfiguredProblem = authProblem(['AUTH_NOT_CONFIGURED']);
const UnauthorizedProblem = authProblem(['UNAUTHORIZED']);
const AdminTokenNotConfiguredProblem = authProblem(['ADMIN_TOKEN_NOT_CONFIGURED']);

const NotInvoiceOwnerProblem = authProblem(['NOT_INVOICE_OWNER']);

/** Mutating operations guarded by `requireRole` (src/middleware/auth.js) and the roles they accept. */
const API_KEY_OPERATIONS = [
  ['/api/invoices', 'post', ['sme', 'admin']],
  ['/api/invoices/{id}/fund', 'post', ['investor', 'admin']],
  ['/api/invoices/{id}/settle', 'post', ['admin']],
  ['/api/invoices/{id}/cancel', 'post', ['sme', 'admin']],
  ['/api/invoices/{id}/refunds/{refundId}/complete', 'post', ['admin']],
  ['/api/invoices/{id}/document', 'post', ['sme', 'admin']],
  ['/api/invoices/{id}/document', 'get', ['sme', 'investor', 'admin']],
  ['/api/invoices/{id}/document/meta', 'get', ['sme', 'investor', 'admin']],
  ['/api/escrow/attestations/verify', 'post', ['sme', 'investor', 'admin']],
  ['/api/smes', 'post', ['sme', 'admin']],
];

/**
 * Applies the ApiKeyAuth scheme and its 401/403/503 responses to every
 * API-key-guarded operation.
 *
 * @param {object} spec OpenAPI document
 * @returns {object} the same document
 */
function applyApiKeySecurity(spec) {
  for (const [path, method, roles] of API_KEY_OPERATIONS) {
    const operation = spec.paths[path] && spec.paths[path][method];
    if (!operation) {
      continue;
    }
    operation.security = [{ ApiKeyAuth: [] }];
    operation.description = `${operation.description ? `${operation.description} ` : ''}Requires an API key with role: ${roles.join(' or ')}.`;
    // Keep any route-specific 403 codes (e.g. SME_NOT_VERIFIED) alongside FORBIDDEN.
    const existing403 = operation.responses[403];
    const ownershipScoped =
      path === '/api/invoices/{id}/cancel' ||
      path === '/api/invoices/{id}/document' ||
      path === '/api/invoices/{id}/document/meta';
    const extraCodes = existing403
      ? [...new Set(existing403.description.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) || [])]
      : [];
    const forbiddenCodes = [
      ...new Set([
        'FORBIDDEN',
        ...(ownershipScoped ? ['NOT_INVOICE_OWNER'] : []),
        ...extraCodes,
      ]),
    ];
    operation.responses = {
      ...operation.responses,
      401: { description: 'Missing, malformed or unknown API key', ...problemJson(authProblem(['UNAUTHENTICATED'])) },
      403: {
        description: `API key role not allowed (needs ${roles.join(' or ')})${existing403 ? `; or ${existing403.description}` : ''}`,
        ...problemJson(authProblem(forbiddenCodes)),
      },
      503: { description: 'API_KEYS not configured in production (fail closed)', ...problemJson(authProblem(['AUTH_NOT_CONFIGURED'])) },
    };
  }
  return spec;
}

// Built documents are memoised per base URL (bounded, since the base URL can come from the Host header).
const SPEC_CACHE_LIMIT = 16;
const specCache = new Map();

/**
 * Builds the OpenAPI document for the given public base URL.
 *
 * @param {string} baseUrl server URL to advertise
 * @returns {object} OpenAPI 3.0 document
 */
function buildSpec(baseUrl) {
  if (specCache.has(baseUrl)) {
    return specCache.get(baseUrl);
  }
  const spec = createSpec(baseUrl);
  if (specCache.size >= SPEC_CACHE_LIMIT) {
    specCache.delete(specCache.keys().next().value);
  }
  specCache.set(baseUrl, spec);
  return spec;
}

/**
 * Creates the OpenAPI document for the given public base URL.
 *
 * @param {string} baseUrl server URL to advertise
 * @returns {object} OpenAPI 3.0 document
 */
/**
 * Builds the maturity sweep operation, shared by POST and GET.
 *
 * @param {string} summary operation summary
 * @returns {object} OpenAPI operation
 */
function maturitySweepOperation(summary) {
  const problem = problemJson({ $ref: '#/components/schemas/Problem' });
  return {
    tags: ['Internal'],
    summary,
    description:
      'Finds funded invoices more than MATURITY_GRACE_DAYS past their due date, records overdueNotifiedAt, and ' +
      'emits one invoice.overdue webhook event per invoice; later runs do not repeat it. ' +
      'Protected by Bearer CRON_SECRET; returns 404 when CRON_SECRET is unset.',
    security: [{ cronBearer: [] }],
    responses: {
      200: { description: 'Sweep summary', ...json(MaturitySweepResult) },
      401: { description: 'Missing or invalid CRON_SECRET bearer token', ...problem },
      404: { description: 'Endpoint not available (CRON_SECRET not configured)', ...json(ErrorBody) },
      409: {
        description: 'A maturity sweep is already in progress (MATURITY_BUSY)',
        headers: { 'Retry-After': { schema: { type: 'string' } } },
        ...problem,
      },
      500: { description: 'Maturity sweep failed', ...problem },
    },
  };
}

function createSpec(baseUrl) {
  return applyApiKeySecurity({
    openapi: '3.0.3',
    info: {
      title: 'LiquiFact API',
      version: config.version,
      description:
        'Invoice liquidity network on Stellar. SMEs tokenize invoices, investors fund them, and a Soroban escrow ' +
        `contract holds funds until settlement. Escrow contract (${config.network}): ${config.contractId}`,
    },
    servers: [{ url: baseUrl }],
    tags: [
      { name: 'System' },
      { name: 'Invoices' },
      { name: 'Investors' },
      { name: 'Escrow' },
      { name: 'Reconciliation' },
      { name: 'Internal' },
      { name: 'Audit' },
      { name: 'Webhooks' },
      { name: 'SMEs' },
    ],
    components: {
      parameters: { IfMatch: IfMatchHeader },
      securitySchemes: {
        ApiKeyAuth: {
          type: 'http',
          scheme: 'bearer',
          description:
            'API key (`Authorization: Bearer <key>` or `X-API-Key: <key>`) configured in API_KEYS with a role: ' +
            'sme, investor or admin. Required on mutating invoice/SME/attestation routes; GET routes are public.',
        },
        adminBearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'Shared admin secret: `Authorization: Bearer <ADMIN_API_TOKEN>`',
        },
        cronBearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'Scheduler secret: `Authorization: Bearer <CRON_SECRET>`',
        },
      },
      schemas: {
        ...GENERATED_SCHEMAS,
        Problem,
        UnauthenticatedProblem,
        ForbiddenProblem,
        AuthNotConfiguredProblem,
        UnauthorizedProblem,
        AdminTokenNotConfiguredProblem,
        PreconditionFailedProblem,
        PreconditionRequiredProblem,
        NotInvoiceOwnerProblem,
        ErrorCatalogEntry,
        ValidationFailedProblem,
        EscrowLiveUnavailableProblem,
        FundingError,
        FundRequest,
        FundResponse,
        Escrow,
        ForceTransitionRequest,
        LinkError,
        InvestorPosition,
        Refund,
        DecodedEscrowEvent: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: { type: 'string' },
            investor: { type: 'string' },
            ledger: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
            decoded: { type: 'object' },
          },
        },
        QuarantinedEscrowEvent: {
          type: 'object',
          required: ['id', 'ledger', 'txHash', 'contractId', 'error', 'quarantinedAt'],
          properties: {
            id: { type: 'string', description: 'Raw Soroban event id.' },
            ledger: { type: 'integer', description: 'Ledger sequence of the failed event.' },
            ledgerClosedAt: { type: 'string', description: 'ISO-8601 ledger close timestamp.' },
            txHash: { type: 'string', description: 'Originating transaction hash.' },
            contractId: { type: 'string', description: 'Originating escrow contract id.' },
            error: { type: 'string', description: 'Error message thrown by decodeEvent().' },
            topic: {
              type: 'array',
              nullable: true,
              items: { type: 'string', nullable: true },
              description: 'Raw event topics serialized as base64 XDR.',
            },
            value: {
              type: 'string',
              nullable: true,
              description: 'Raw event value serialized as base64 XDR.',
            },
            quarantinedAt: { type: 'string', format: 'date-time', description: 'Timestamp when the event was quarantined.' },
          },
        },
        EscrowState,
        EscrowLiveResponse,
        HealthResponse,
        ReadinessResponse,
        AuditEntry,
        AuditList,
        AuditVerification,
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Liveness probe',
          description: 'Dependency-free liveness probe. It never calls the Soroban RPC.',
          responses: { 200: { description: 'Service is up', ...json({ $ref: '#/components/schemas/HealthResponse' }) } },
        },
      },
      '/ready': {
        get: {
          tags: ['System'],
          summary: 'Readiness probe (Soroban RPC, network, ledger freshness, contract)',
          description:
            'Runs four checks in parallel against the configured Soroban RPC: `rpc` (the RPC reports itself ' +
            'healthy), `network` (the RPC serves the configured network passphrase), `ledger` (the latest ledger ' +
            `is at most READY_MAX_LEDGER_AGE_SECONDS old, default 60) and \`contract\` (the configured escrow ` +
            'contract is deployed). Every check is bounded by READY_CHECK_TIMEOUT_MS (default 2000) and the ' +
            'result is reused for READY_CACHE_SECONDS (default 10) so probes cannot hammer the RPC. A failing ' +
            'check reports a short error code (TIMEOUT, PASSPHRASE_MISMATCH, STALE_LEDGER, CONTRACT_NOT_FOUND, ' +
            'RPC_ERROR); raw upstream messages are never returned.',
          responses: {
            200: { description: 'All checks passed', ...json({ $ref: '#/components/schemas/ReadinessResponse' }) },
            503: { description: 'At least one check failed', ...json({ $ref: '#/components/schemas/ReadinessResponse' }) },
          },
        },
      },
      '/errors/{code}': {
        get: {
          tags: ['System'],
          summary: 'Get error catalog entry by code',
          parameters: [
            { name: 'code', in: 'path', required: true, schema: { type: 'string' }, description: 'Error code to look up' },
          ],
          responses: {
            200: { description: 'Error catalog entry', ...json({ $ref: '#/components/schemas/ErrorCatalogEntry' }) },
            404: { description: 'Error code not found in catalog', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/stats': {
        get: {
          tags: ['System'],
          summary: 'Marketplace statistics grouped by asset (no FX conversion)',
          description: 'Overdue counts and overdue outstanding principal include only funded invoices whose dueDate is before today UTC. Currencies are never combined.',
          parameters: [{ name: 'currency', in: 'query', schema: { type: 'string', pattern: '^[a-zA-Z0-9]{1,12}$' }, description: 'Exact asset code; an unknown valid code returns empty statistics. Repeated values are rejected.' }],
          responses: {
            200: {
              description: 'Statistics for the selected currency, or all currencies',
              ...json({
                type: 'object',
                required: ['invoices', 'open', 'overdue', 'byStatus', 'byCurrency', 'generatedAt', 'deprecated'],
                properties: {
                  invoices: { type: 'integer', minimum: 0 },
                  open: { type: 'integer', minimum: 0 },
                  overdue: { type: 'integer', minimum: 0, description: 'Count of funded invoices past their due date' },
                  byStatus: {
                    type: 'object',
                    required: ['open', 'funded', 'settled', 'cancelled'],
                    properties: Object.fromEntries(['open', 'funded', 'settled', 'cancelled'].map((key) => [key, { type: 'integer', minimum: 0 }])),
                  },
                  byCurrency: {
                    type: 'object',
                    additionalProperties: {
                      type: 'object',
                      required: ['invoices', 'faceValue', 'funded', 'outstanding', 'overdue', 'overdueOutstanding', 'weightedYieldBps'],
                      properties: {
                        invoices: { type: 'integer', minimum: 0, description: 'Includes cancelled invoices in this currency' },
                        faceValue: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'Non-cancelled principal, as a decimal string' },
                        funded: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'Non-cancelled funded principal' },
                        outstanding: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'Funded principal of invoices currently in funded status' },
                        overdue: { type: 'integer', minimum: 0, description: 'Funded invoices past their due date in this currency' },
                        overdueOutstanding: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'Funded principal of overdue invoices in this currency' },
                        weightedYieldBps: { type: 'integer', minimum: 0, maximum: 10000, description: 'Principal-weighted, rounded basis points; zero for zero principal' },
                      },
                    },
                  },
                  generatedAt: { type: 'string', format: 'date-time' },
                  totalFaceValue: { type: 'string', deprecated: true, description: 'Compatibility alias of deprecated.totalFaceValue for one release only (decimal string)' },
                  totalFunded: { type: 'string', deprecated: true, description: 'Compatibility alias of deprecated.totalFunded for one release only (decimal string)' },
                  averageYieldBps: { type: 'number', deprecated: true, description: 'Compatibility alias of deprecated.averageYieldBps for one release only' },
                  deprecated: {
                    type: 'object', deprecated: true,
                    description: 'Legacy mixed-currency calculations retained here for one release only. Not meaningful financial totals.',
                    required: ['totalFaceValue', 'totalFunded', 'averageYieldBps'],
                    properties: {
                      totalFaceValue: { type: 'string', deprecated: true },
                      totalFunded: { type: 'string', deprecated: true },
                      averageYieldBps: { type: 'number', deprecated: true },
                    },
                  },
                },
              }),
            },
            400: { description: 'Invalid or repeated currency', ...problemJson(ValidationFailedProblem) },
          },
        },
      },
      '/api/invoices': {
        get: {
          tags: ['Invoices'],
          summary: 'List invoices',
          description: 'Each invoice includes derived `overdue` and `daysOverdue` fields. Use `overdue=true` to keep only funded invoices past their due date.',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
            { name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 2048 }, description: 'Opaque base64url cursor from nextCursor; bound to sort. Reuse the same filters.' },
            { name: 'status', in: 'query', schema: { type: 'string', pattern: '^(open|funded|settled|cancelled)(,(open|funded|settled|cancelled))*$' }, description: 'Comma-separated invoice statuses' },
            { name: 'currency', in: 'query', schema: { type: 'string', pattern: '^[a-zA-Z0-9]{1,12}$' }, description: 'Case-sensitive asset code' },
            { name: 'sme', in: 'query', schema: { type: 'string', minLength: 1, maxLength: 120 }, description: 'Case-insensitive name substring' },
            ...['minAmount', 'maxAmount'].map((name) => ({ name, in: 'query', schema: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', maxLength: 128 }, description: 'Inclusive exact decimal bound, without exponent notation' })),
            ...['minYieldBps', 'maxYieldBps'].map((name) => ({ name, in: 'query', schema: { type: 'integer', minimum: 0, maximum: 10000 }, description: 'Inclusive yield bound in basis points' })),
            ...['dueBefore', 'dueAfter'].map((name) => ({ name, in: 'query', schema: { type: 'string', format: 'date' }, description: 'Inclusive real calendar date, YYYY-MM-DD' })),
            { name: 'onChain', in: 'query', schema: { type: 'boolean' } },
            { name: 'overdue', in: 'query', schema: { type: 'boolean' }, description: 'true keeps only funded invoices past their due date; false keeps every other invoice' },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: SORTS, default: '-createdAt' }, description: 'Primary order; ties always use ascending id. Unknown and repeated query parameters are rejected.' },
          ],
          responses: {
            200: { description: 'Filtered invoice page', ...json({ type: 'object', required: ['data', 'count', 'total', 'nextCursor'], properties: { data: { type: 'array', maxItems: 100, items: Invoice }, count: { type: 'integer', minimum: 0, description: 'Page length (legacy meaning preserved)' }, total: { type: 'integer', minimum: 0, description: 'Filtered count before applying cursor and limit' }, nextCursor: { type: 'string', nullable: true, description: 'Null when no further records remain' } } }) },
            400: {
              description: 'Invalid/unknown/repeated query parameter or malformed/sort-mismatched cursor (VALIDATION_FAILED or INVALID_CURSOR)',
              ...problemJson({
                type: 'object',
                required: ['type', 'title', 'status', 'code', 'instance'],
                properties: {
                  ...Problem.properties,
                  code: { type: 'string', enum: ['VALIDATION_FAILED', 'INVALID_CURSOR'] },
                  details: { type: 'object', additionalProperties: { type: 'string' }, description: 'Parameter name -> message' },
                },
              }),
            },
          },
        },
        post: {
          tags: ['Invoices'],
          summary: 'Submit an invoice for financing',
          description: 'Every attempt, accepted or rejected, is recorded in the audit log as `invoice.create`.',
          parameters: [IdempotencyKeyParam],
          requestBody: { required: true, ...json(GENERATED_SCHEMAS.CreateInvoiceBody) },
          responses: {
            201: { description: 'Created', headers: IdempotencyHeaders, ...json({ type: 'object', properties: { data: Invoice } }) },
            400: {
              description: 'Validation failed (VALIDATION_FAILED, unknown keys rejected), SME_ID_REQUIRED (REQUIRE_SME_VERIFICATION=true without smeId), or IDEMPOTENCY_KEY_REQUIRED / INVALID_IDEMPOTENCY_KEY',
              ...problemJson(authProblem(['VALIDATION_FAILED', 'SME_ID_REQUIRED', 'IDEMPOTENCY_KEY_REQUIRED', 'INVALID_IDEMPOTENCY_KEY'])),
            },
            403: { description: 'SME_KEY_MISMATCH, SME_KEY_BINDING_REQUIRED or SME_NOT_VERIFIED', ...json(ref('ErrorResponse')) },
            403: { description: 'SME_NOT_VERIFIED (REQUIRE_SME_VERIFICATION=true and the SME is not verified)', ...problemJson(authProblem(['SME_NOT_VERIFIED'])) },
            404: { description: 'SME_NOT_FOUND (unknown smeId)', ...problemJson(authProblem(['SME_NOT_FOUND'])) },
            409: {
              description: 'Duplicate invoice (DUPLICATE_INVOICE) or possible duplicate receivable (POSSIBLE_DUPLICATE) with existingId, or IDEMPOTENCY_IN_PROGRESS (retry after Retry-After)',
              headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'string' } } },
              ...problemJson(DuplicateProblem),
            },
            415: { description: 'Content-Type must be application/json (UNSUPPORTED_MEDIA_TYPE)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: IdempotencyErrors[422],
          },
        },
      },
      '/api/invoices/{id}': {
        get: {
          tags: ['Invoices'],
          summary: 'Get an invoice',
          parameters: [{ name: 'id', in: 'path', required: true, schema: GENERATED_SCHEMAS.InvoiceIdParam.properties.id }],
          responses: {
            200: { description: 'Invoice', ...json({ type: 'object', properties: { data: Invoice } }) },
            400: { description: 'Invalid id (VALIDATION_FAILED)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Not found', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/quote': {
        get: {
          tags: ['Invoices'],
          summary: 'Quote an investment contribution and annualised returns',
          description: 'Coupon uses floor(principal minor units × yieldBps / 10,000), matching escrow. The protocol fee is shown separately and is deducted from SME withdrawal on-chain, so it is not subtracted from investor payout. Effective annualisation uses floating-point arithmetic solely as a comparison metric.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'amount', in: 'query', required: true, description: 'Positive decimal contribution, with at most 7 fractional digits', schema: { type: 'string', pattern: '^(?:0|[1-9]\\d*)(?:\\.\\d{1,7})?$' } },
            { name: 'asOf', in: 'query', required: false, description: 'Valuation date in UTC; defaults to today UTC', schema: { type: 'string', format: 'date' } },
            { name: 'investor', in: 'query', required: false, description: 'Optional Stellar investor G-address to check allowlist eligibility against a linked escrow', schema: { type: 'string' } },
          ],
          responses: {
            200: { description: 'Investment quote; monetary values are decimal strings', ...json({
              type: 'object',
              required: ['invoiceId', 'currency', 'principal', 'yieldBps', 'coupon', 'payout', 'protocolFeeBps', 'daysToMaturity', 'simpleAnnualisedBps', 'effectiveAnnualisedBps', 'maturity', 'asOf'],
              properties: {
                invoiceId: { type: 'string' }, currency: { type: 'string' },
                principal: { type: 'string', pattern: '^\\d+(?:\\.\\d{1,7})?$' },
                yieldBps: { type: 'integer', minimum: 0, maximum: 10000 },
                coupon: { type: 'string', pattern: '^\\d+(?:\\.\\d{1,7})?$' },
                payout: { type: 'string', pattern: '^\\d+(?:\\.\\d{1,7})?$' },
                protocolFeeBps: { type: 'integer', minimum: 0 }, daysToMaturity: { type: 'integer', minimum: 1 },
                simpleAnnualisedBps: { type: 'integer', minimum: 0 }, effectiveAnnualisedBps: { type: 'integer', minimum: 0 },
                maturity: { type: 'string', format: 'date' }, asOf: { type: 'string', format: 'date' },
                eligibility: {
                  type: 'object',
                  description: 'Present when the investor query parameter is supplied',
                  properties: {
                    checked: { type: 'boolean' },
                    active: { type: 'boolean' },
                    allowlisted: { type: 'boolean', nullable: true },
                    eligible: { type: 'boolean', nullable: true },
                    reason: { type: 'string', enum: ['ALLOWLIST_UNAVAILABLE'] },
                  },
                },
              },
            }) },
            400: { description: 'Invalid amount or asOf', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Unknown invoice', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            409: { description: 'Invoice is not open, has matured, or its linked SME is suspended/rejected (SME_SUSPENDED)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: { description: 'Contribution exceeds remaining capacity', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/fund': {
        post: {
          tags: ['Invoices'],
          summary: 'Record an investor contribution (demo, off-chain)',
          description:
            'Every attempt, accepted or rejected (400, 404, 409, 422), is recorded in the audit log as `invoice.fund`, ' +
            'with the invoice `fundedAmount` and `status` before and after. A contribution is either accepted in full ' +
            'or rejected with a 422; set allowPartial to true to explicitly cap it at the remaining capacity.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, IdempotencyKeyParam],
          requestBody: { required: true, ...json(FundRequest) },
          responses: {
            200: { description: 'Updated invoice', headers: IdempotencyHeaders, ...json(FundResponse) },
            400: {
              description: 'Invalid amount (non-finite, non-positive, above face value), missing/invalid investor, ' +
                'unknown body key or invalid id (VALIDATION_FAILED), or IDEMPOTENCY_KEY_REQUIRED / INVALID_IDEMPOTENCY_KEY',
              ...json(FundingError),
            },
            403: {
              description: 'Investor is not allowlisted on the linked escrow contract (INVESTOR_NOT_ALLOWLISTED)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
            404: { description: 'Not found', ...json(ErrorBody) },
            409: {
              description: 'Invoice not open, linked SME is suspended/rejected (SME_SUSPENDED), or IDEMPOTENCY_IN_PROGRESS (retry after Retry-After)',
              headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'string' } } },
              ...json(ErrorBody),
            },
            415: { description: 'Content-Type must be application/json (UNSUPPORTED_MEDIA_TYPE)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: {
              description: 'Contribution exceeds remaining capacity, self-funding not allowed, or IDEMPOTENCY_KEY_REUSED',
              ...json(FundingError),
            },
            503: {
              description: 'Linked escrow allowlist could not be read from Soroban RPC (ALLOWLIST_UNAVAILABLE)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
          },
        },
      },
      '/api/invoices/{id}/escrow': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['Invoices', 'Escrow'],
          summary: 'Admin-only verified link of a deployed escrow to an invoice',
          description:
            'Simulates get_escrow on the supplied contract and verifies invoice ID, exact 7-decimal stroop amount, ' +
            'SME address when supplied, yield and non-cancelled status. Repeating an existing identical link is idempotent.',
          security: [{ adminBearer: [] }],
          requestBody: {
            required: true,
            ...json({
              type: 'object',
              required: ['contractId'],
              properties: { contractId: { type: 'string', description: 'Valid Stellar C-address' } },
            }),
          },
          responses: {
            200: { description: 'Invoice linked or already linked to the same contract', ...json({ type: 'object', properties: { data: Invoice } }) },
            400: { description: 'INVALID_CONTRACT_ID', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            401: { description: 'UNAUTHORIZED', ...problemJson(authProblem(['UNAUTHORIZED'])) },
            404: { description: 'INVOICE_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            409: { description: 'ALREADY_LINKED or CONTRACT_IN_USE', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            412: { description: 'PRECONDITION_FAILED', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: {
              description: 'ESCROW_TERMS_MISMATCH or ESCROW_NOT_FOUND',
              ...problemJson({
                allOf: [
                  { $ref: '#/components/schemas/Problem' },
                  { type: 'object', properties: { mismatches: LinkError.properties.mismatches } },
                ],
              }),
            },
            428: { description: 'PRECONDITION_REQUIRED', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            503: { description: 'ADMIN_TOKEN_NOT_CONFIGURED', ...problemJson(authProblem(['ADMIN_TOKEN_NOT_CONFIGURED'])) },
          },
        },
        get: {
          tags: ['Invoices', 'Escrow'],
          summary: 'Read this invoice\u2019s linked on-chain escrow',
          responses: {
            200: {
              description: 'Decoded get_escrow response',
              ...json({ type: 'object', properties: { contractId: { type: 'string' }, escrow: Escrow } }),
            },
            404: { description: 'INVOICE_NOT_FOUND or NOT_LINKED', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: { description: 'ESCROW_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/settle': {
        post: {
          tags: ['Invoices'],
          summary: 'Mark a fully funded invoice as settled',
          description:
            'Every attempt, accepted or rejected, is recorded in the audit log as `invoice.settle`. Settling also records one payout allocation per investor; see `/api/invoices/{id}/payouts`. ' +
            'When the invoice is linked to an escrow contract, the on-chain escrow state is read via `get_escrow` and decoded: settling requires the escrow to be settled on-chain. ' +
            'An admin may bypass this with `{ "force": true, "reason": "..." }`; the bypass is audited alongside the on-chain status. ' +
            'RPC failures return 503 ESCROW_READ_FAILED.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { ...json(ForceTransitionRequest) },
          responses: {
            200: { description: 'Invoice settled', ...json({ type: 'object', properties: { data: Invoice } }) },
            404: { description: 'Not found', ...json(ErrorBody) },
            409: {
              description: 'Invoice not funded, or the linked escrow is not settled on-chain (ESCROW_STATE_MISMATCH)',
              ...json(ErrorBody),
            },
            503: {
              description: 'Linked escrow could not be read from Soroban RPC (ESCROW_READ_FAILED)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
          },
        },
      },
      '/api/invoices/{id}/cancel': {
        post: {
          tags: ['Invoices'],
          summary: 'Cancel an open or funded invoice',
          description:
            'Every attempt, accepted or rejected, is recorded in the audit log as `invoice.cancel`. ' +
            'Records one pending refund per investor, each audited as `invoice.refund.record` and emitted as `invoice.refund_recorded`. ' +
            'When the invoice is linked to an escrow contract, the on-chain escrow state is read via `get_escrow` and decoded: cancelling requires the escrow to be cancelled on-chain, ' +
            'or open with zero funded amount. An admin or the SME owner may bypass this with `{ "force": true, "reason": "..." }`; the bypass is audited alongside the on-chain status. ' +
            'RPC failures return 503 ESCROW_READ_FAILED.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { ...json(ForceTransitionRequest) },
          responses: {
            200: { description: 'Invoice cancelled', ...json({ type: 'object', properties: { data: Invoice } }) },
            403: { description: 'NOT_INVOICE_OWNER', ...problemJson({ $ref: '#/components/schemas/NotInvoiceOwnerProblem' }) },
            404: { description: 'Not found', ...json(ErrorBody) },
            409: {
              description: 'Invoice not cancellable, or the linked escrow is not cancellable on-chain (ESCROW_STATE_MISMATCH)',
              ...json(ErrorBody),
            },
            503: {
              description: 'Linked escrow could not be read from Soroban RPC (ESCROW_READ_FAILED)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
          },
        },
      },
      '/api/invoices/{id}/refunds': {
        get: {
          tags: ['Invoices'],
          summary: 'List investor refunds of a cancelled invoice',
          description: 'One refund per investor, recorded when the invoice was cancelled. Empty for invoices that are not cancelled or had no contributions.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Refunds in the order they were recorded',
              ...json({
                type: 'object',
                required: ['data', 'decimals'],
                properties: {
                  data: { type: 'array', items: { $ref: '#/components/schemas/Refund' } },
                  decimals: { type: 'integer', example: 7 },
                },
              }),
            },
            400: { description: 'Invalid invoice id', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Not found', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/refunds/{refundId}/complete': {
        post: {
          tags: ['Invoices'],
          summary: 'Mark an investor refund as completed',
          description: 'Every attempt, accepted or rejected, is recorded in the audit log as `invoice.refund.complete`.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'refundId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            200: { description: 'Refund completed', ...json({ type: 'object', properties: { data: { $ref: '#/components/schemas/Refund' } } }) },
            400: { description: 'Invalid invoice id', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'INVOICE_NOT_FOUND or REFUND_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            409: { description: 'REFUND_ALREADY_COMPLETED', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/contributions': {
        get: {
          tags: ['Invoices'],
          summary: 'List contributions for an invoice',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
            { name: 'cursor', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            200: {
              description: 'Contributions and totals',
              ...json({
                type: 'object',
                properties: {
                  data: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        investor: { type: 'string' },
                        amount: { type: 'number' },
                        createdAt: { type: 'string', format: 'date-time' },
                      },
                    },
                  },
                  totals: {
                    type: 'object',
                    properties: {
                      funded: { type: 'number' },
                      investors: { type: 'integer' },
                    },
                  },
                  nextCursor: { type: 'string' },
                },
              }),
            },
            400: { description: 'Invalid limit or cursor', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Not found', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/payouts': {
        get: {
          tags: ['Invoices'],
          summary: 'List per-investor payout allocations for a settled invoice',
          description:
            'Allocations are recorded once, when the invoice settles. Per row and in total, payout = principal + coupon - fee, ' +
            'where fee is PROTOCOL_FEE_BPS of principal plus coupon. Rounding dust is assigned deterministically, so rows sum ' +
            'exactly to the totals. `data` is empty until the invoice settles. A row becomes claimed when the indexer sees the ' +
            'investor\u2019s `investor_payout_claimed` event.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'One row per investor, ordered by address; monetary values are decimal strings',
              ...json({
                type: 'object',
                required: ['invoiceId', 'status', 'currency', 'data', 'totals', 'decimals'],
                properties: {
                  invoiceId: { type: 'string' },
                  status: { type: 'string', enum: ['open', 'funded', 'settled', 'cancelled'] },
                  currency: { type: 'string' },
                  data: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['investor', 'principal', 'coupon', 'fee', 'payout', 'createdAt', 'claimed', 'claimedAt', 'claimTxHash'],
                      properties: {
                        investor: { type: 'string' },
                        principal: { type: 'string' },
                        coupon: { type: 'string' },
                        fee: { type: 'string' },
                        payout: { type: 'string' },
                        createdAt: { type: 'string', format: 'date-time' },
                        claimed: { type: 'boolean' },
                        claimedAt: { type: 'string', format: 'date-time', nullable: true },
                        claimTxHash: { type: 'string', nullable: true },
                      },
                    },
                  },
                  totals: {
                    type: 'object',
                    required: ['principal', 'coupon', 'fee', 'payout', 'investors'],
                    properties: {
                      principal: { type: 'string' },
                      coupon: { type: 'string' },
                      fee: { type: 'string' },
                      payout: { type: 'string' },
                      investors: { type: 'integer' },
                    },
                  },
                  decimals: { type: 'integer' },
                },
              }),
            },
            400: { description: 'Invalid id (VALIDATION_FAILED)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Not found', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/investors/{address}/portfolio': {
        get: {
          tags: ['Investors'],
          summary: 'Investor portfolio summary, expected and realised returns',
          parameters: [
            { name: 'address', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { type: 'string', pattern: '^(open|funded|settled|cancelled)(,(open|funded|settled|cancelled))*$' }, description: 'Comma-separated invoice statuses' },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
            { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'Invoice ID from the previous page nextCursor' },
          ],
          responses: {
            200: {
              description: 'Investor portfolio',
              ...json({
                type: 'object',
                required: ['investor', 'positions', 'totalsByCurrency', 'nextCursor'],
                properties: {
                  investor: { type: 'string' },
                  positions: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        invoiceId: { type: 'string' },
                        status: { type: 'string', enum: ['open', 'funded', 'settled', 'cancelled'] },
                        currency: { type: 'string' },
                        principal: { type: 'number' },
                        yieldBps: { type: 'integer' },
                        dueDate: { type: 'string', format: 'date' },
                        expectedCoupon: { oneOf: [{ type: 'number' }, { type: 'string' }] },
                        expectedPayout: { type: 'number' },
                        realisedPayout: { type: 'string', description: 'Net payout from the recorded allocation; present only on settled invoices' },
                        refundStatus: {
                          type: 'string',
                          enum: ['refundPending', 'refunded'],
                          description: 'Present only on cancelled positions',
                        },
                      },
                    },
                  },
                  nextCursor: { type: 'string', nullable: true, description: 'Invoice ID for the next page, or null when no more positions remain' },
                  totalsByCurrency: {
                    type: 'object',
                    description: 'Outstanding totals; cancelled positions are excluded',
                    additionalProperties: {
                      type: 'object',
                      properties: {
                        principal: { type: 'number' },
                        expectedCoupon: { type: 'number' },
                        expectedPayout: { type: 'number' },
                      },
                    },
                  },
                },
              }),
            },
            400: { description: 'Invalid investor address or query parameter', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/document': {
        post: {
          tags: ['Invoices'],
          summary: 'Upload a PDF document for an invoice',
          description:
            'Accepts a single `multipart/form-data` upload with field name `file`. ' +
            'Validates PDF magic bytes (`%PDF-` header and `%%EOF` trailer) and rejects unsafe ' +
            'PDFs containing `/JavaScript` or `/Launch` actions. Computes a SHA-256 digest. ' +
            'Only allowed while the invoice is `open`. A second upload for an invoice that already ' +
            'has a document returns 409 `DOCUMENT_EXISTS` unless `replace=true` is supplied.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Invoice ID' },
            {
              name: 'replace',
              in: 'query',
              required: false,
              schema: { type: 'boolean', default: false },
              description: 'Replace an existing document (admin or owning SME only).',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary', description: 'The PDF file (max 5 MiB)' },
                  },
                },
              },
            },
          },
          responses: {
            201: {
              description: 'Document accepted; returns metadata including SHA-256 digest. When another invoice document was evicted, `warning` and `evictedInvoiceId` are included.',
              ...json({
                type: 'object',
                properties: {
                  data: DocumentMeta,
                  warning: { type: 'string', enum: ['DOCUMENT_EVICTED'], description: 'Present when another invoice document was evicted to make room for this upload' },
                  evictedInvoiceId: { type: 'string', description: 'ID of the invoice whose document metadata was cleared' },
                },
              }),
            },
            400: { description: 'NO_FILE (missing file field) or UPLOAD_ERROR (extra file field)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            403: { description: 'NOT_INVOICE_OWNER', ...problemJson({ $ref: '#/components/schemas/NotInvoiceOwnerProblem' }) },
            404: { description: 'INVOICE_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            409: { description: 'CONFLICT (invoice not open) or DOCUMENT_EXISTS (document already uploaded; pass replace=true to overwrite)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            409: { description: 'CONFLICT (invoice not open)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            413: { description: 'FILE_TOO_LARGE (exceeds the 5 MiB limit)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            415: { description: 'UNSUPPORTED_MEDIA_TYPE (not a valid PDF)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: { description: 'UNSAFE_PDF (contains /JavaScript or /Launch)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
        get: {
          tags: ['Invoices'],
          summary: 'Download the invoice PDF document',
          description: 'Streams the stored PDF with correct security headers.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Invoice ID' }],
          responses: {
            200: {
              description: 'PDF binary stream',
              headers: {
                'Content-Disposition': { schema: { type: 'string' }, description: 'attachment; filename="<sanitised name>"' },
                'X-Content-Type-Options': { schema: { type: 'string' }, description: 'nosniff' },
                ETag: { schema: { type: 'string' }, description: '"<sha256Hex>"' },
              },
              content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
            },
            404: { description: 'INVOICE_NOT_FOUND or DOCUMENT_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/invoices/{id}/document/meta': {
        get: {
          tags: ['Invoices'],
          summary: 'Invoice document metadata + attestation hash',
          description:
            'Returns document metadata and `attestationHash`, the same SHA-256 hex ' +
            'digest suitable for passing to `bind_primary_attestation_hash(digest: BytesN<32>)` on the Soroban escrow contract.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Invoice ID' }],
          responses: {
            200: {
              description: 'Document metadata with on-chain attestation hash',
              ...json({
                type: 'object',
                properties: {
                  data: {
                    allOf: [
                      DocumentMeta,
                      {
                        type: 'object',
                        properties: {
                          attestationHash: {
                            type: 'string',
                            description: 'SHA-256 hex digest, same as sha256Hex; pass to bind_primary_attestation_hash',
                            example: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
                          },
                        },
                      },
                    ],
                  },
                },
              }),
            },
            404: { description: 'INVOICE_NOT_FOUND or DOCUMENT_NOT_FOUND', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/audit': {
        get: {
          tags: ['Audit'],
          summary: 'List audit log entries (admin)',
          description:
            'Oldest first. Filters are optional and combine with AND. Page with `after` set to the previous ' +
            'response\'s `nextAfter`; keep the same filters on every page.',
          security: adminSecurity,
          parameters: [
            { name: 'resourceId', in: 'query', schema: { type: 'string' }, description: 'Only entries for this resource' },
            { name: 'action', in: 'query', schema: { type: 'string' }, description: 'Only this action, e.g. invoice.fund' },
            { name: 'actor', in: 'query', schema: { type: 'string' }, description: 'Only entries by this actor (API key id, or "anonymous")' },
            {
              name: 'outcome',
              in: 'query',
              schema: { type: 'string', enum: ['success', 'rejected', 'error'] },
              description: 'Only entries with this outcome. `error` is reserved; no entry records it yet.',
            },
            {
              name: 'from',
              in: 'query',
              schema: { type: 'string', format: 'date-time' },
              description: 'Only entries at or after this ISO 8601 timestamp (time zone required), e.g. 2026-11-23T10:00:00Z',
            },
            {
              name: 'to',
              in: 'query',
              schema: { type: 'string', format: 'date-time' },
              description: 'Only entries at or before this ISO 8601 timestamp (time zone required). Must not be earlier than `from`.',
            },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'after', in: 'query', schema: { type: 'integer', minimum: 0 }, description: 'Only entries with seq greater than this' },
          ],
          responses: {
            200: { description: 'A page of entries', ...json({ $ref: '#/components/schemas/AuditList' }) },
            400: { description: 'Invalid query parameter', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/audit/verify': {
        get: {
          tags: ['Audit'],
          summary: 'Verify the audit hash chain (admin)',
          description:
            'Recomputes every retained entry\'s hash and checks the links between them, starting from the oldest ' +
            'retained entry\'s prevHash.',
          security: adminSecurity,
          responses: {
            200: { description: 'Chain verification result', ...json({ $ref: '#/components/schemas/AuditVerification' }) },
            ...adminErrors,
          },
        },
      },
      '/api/escrow': {
        get: {
          tags: ['Escrow'],
          summary: 'Deployed escrow contract metadata (decoded deploy snapshot)',
          responses: {
            200: {
              description: 'Contract info with the deploy snapshot decoded as EscrowState',
              ...json({
                type: 'object',
                required: ['contractId', 'network', 'snapshot'],
                properties: {
                  contractId: { type: 'string' },
                  network: { type: 'string' },
                  rpcUrl: { type: 'string' },
                  explorer: { type: 'string' },
                  snapshot: { $ref: '#/components/schemas/EscrowState' },
                  snapshotCapturedAt: { type: 'string', format: 'date-time' },
                },
              }),
            },
          },
        },
      },
      '/api/escrow/investors/{address}': {
        get: {
          tags: ['Escrow'],
          summary: 'Query an investor position from the deployed Soroban escrow',
          description:
            'Seven read-only contract view simulations plus the latest ledger. Concurrent cache misses for the same ' +
            'address share a single in-flight read (single-flight); responses are cached for 5 seconds per address ' +
            '(maximum 1000 addresses). X-Cache reports hit, miss or coalesced.',
          parameters: [{
            name: 'address',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Stellar G-account or C-contract address (muxed addresses rejected)',
          }],
          responses: {
            200: {
              description: 'Investor position snapshot',
              ...json({ $ref: '#/components/schemas/InvestorPosition' }),
              headers: { 'X-Cache': { description: 'hit, miss or coalesced', schema: { type: 'string', enum: ['hit', 'miss', 'coalesced'] } } },
            },
            400: { description: 'INVALID_INVESTOR_ADDRESS', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            502: {
              description: 'ESCROW_READ_FAILED (no partial data)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
              headers: { 'X-Cache': { description: 'miss or coalesced', schema: { type: 'string', enum: ['miss', 'coalesced'] } } },
            },
          },
        },
      },

      '/api/escrow/events': {
        get: {
          tags: ['Escrow'],
          summary: 'List decoded escrow contract events',
          description: 'Returns decoded Soroban escrow contract events stored by the indexer. Supports filtering by type, investor address, contractId, invoiceId, and fromLedger. Uses cursor-based pagination via limit and after parameters.',
          parameters: [
            { name: 'type', in: 'query', schema: { type: 'string', enum: EVENT_TYPES, description: 'Filter events by decoded event type.' } },
            { name: 'investor', in: 'query', schema: { type: 'string', description: 'Filter events by investor Stellar address (G...).' } },
            { name: 'contractId', in: 'query', schema: { type: 'string', description: 'Filter events by originating escrow contract id (must be a valid Stellar C-address).' } },
            { name: 'invoiceId', in: 'query', schema: { type: 'string', pattern: '^[A-Za-z0-9_]{1,32}$', description: 'Filter events by invoice id (1–32 alphanumeric/underscore characters).' } },
            { name: 'fromLedger', in: 'query', schema: { type: 'integer', minimum: 0, description: 'Include only events at or after this ledger sequence.' } },
            { name: 'toLedger', in: 'query', schema: { type: 'integer', minimum: 0, description: 'Include only events at or before this ledger sequence.' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Maximum number of events to return (1-200).' } },
            { name: 'after', in: 'query', schema: { type: 'string', description: 'Return events after this event id (cursor-based pagination).' } },
          ],
          responses: {
            200: {
              description: 'Paginated list of decoded escrow events',
              ...json({
                type: 'object',
                required: ['data', 'nextCursor'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/DecodedEscrowEvent' },
                    description: 'List of decoded escrow events.'
                  },
                  nextCursor: {
                    type: 'string',
                    nullable: true,
                    description: 'Cursor for the next page; null when no further records remain.'
                  },
                },
              }),
            },
            400: {
              description: 'Invalid query parameter (VALIDATION_FAILED, INVALID_LIMIT, INVALID_CURSOR, or INVALID_INVESTOR_ADDRESS)',
              ...problemJson({
                type: 'object',
                required: ['type', 'title', 'status', 'code', 'instance'],
                properties: {
                  type: { type: 'string', format: 'uri' },
                  title: { type: 'string' },
                  status: { type: 'integer' },
                  code: { type: 'string', enum: ['VALIDATION_FAILED', 'INVALID_LIMIT', 'INVALID_CURSOR', 'INVALID_INVESTOR_ADDRESS'] },
                  detail: { type: 'string' },
                  instance: { type: 'string', format: 'uri' },
                },
              }),
            },
          },
        },
      },

      '/api/escrow/events/quarantine': {
        get: {
          tags: ['Escrow'],
          summary: 'List quarantined undecodable escrow events (admin)',
          description: 'Returns raw escrow events that failed to decode during indexing. Bounded list with cursor-based pagination. Requires admin bearer token.',
          security: adminSecurity,
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Maximum number of quarantined events to return (1-200).' } },
            { name: 'after', in: 'query', schema: { type: 'string', description: 'Return quarantined events after this event id (cursor-based pagination).' } },
          ],
          responses: {
            200: {
              description: 'Paginated list of quarantined escrow events',
              ...json({
                type: 'object',
                required: ['data', 'nextCursor', 'total'],
                properties: {
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/QuarantinedEscrowEvent' },
                  },
                  nextCursor: { type: 'string', nullable: true },
                  total: { type: 'integer' },
                },
              }),
            },
            400: { description: 'Invalid query parameter or cursor', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            401: { description: 'Admin token required', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            503: { description: 'Admin API not configured', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },

      '/api/escrow/events/quarantine/{id}/retry': {
        post: {
          tags: ['Escrow'],
          summary: 'Retry decoding a quarantined escrow event (admin)',
          description: 'Attempts to re-decode a quarantined raw escrow event. On success, appends the decoded event to the event store, syncs invoice state, and removes the entry from quarantine. Requires admin bearer token.',
          security: adminSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Quarantined event id.' },
          ],
          responses: {
            200: {
              description: 'Event decoded and ingested',
              ...json({
                type: 'object',
                required: ['retried', 'appended', 'event'],
                properties: {
                  retried: { type: 'boolean' },
                  appended: { type: 'boolean' },
                  event: { $ref: '#/components/schemas/DecodedEscrowEvent' },
                },
              }),
            },
            401: { description: 'Admin token required', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Quarantined event not found', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: { description: 'Event still failed to decode', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            503: { description: 'Admin API not configured', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/escrow/live': {
        get: {
          tags: ['Escrow'],
          summary: 'Live escrow state read from Soroban RPC (falls back to deploy snapshot)',
          description:
            'Returns the same typed EscrowState from both paths: the live Soroban RPC read and the deploy ' +
            'snapshot fallback. Set `strict=true` to fail instead of falling back to the snapshot.',
          parameters: [
            {
              name: 'strict',
              in: 'query',
              required: false,
              description: 'When true, respond 503 instead of falling back to the deploy snapshot',
              schema: { type: 'boolean', default: false },
            },
          ],
          responses: {
            200: { description: 'Escrow state (live read, or snapshot fallback with a warning)', ...json({ $ref: '#/components/schemas/EscrowLiveResponse' }) },
            400: { description: 'Invalid query parameter', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            503: {
              description: 'Live read failed and strict mode was requested',
              ...problemJson(EscrowLiveUnavailableProblem),
            },
          },
        },
      },
      '/api/escrow/attestations': {
        get: {
          tags: ['Escrow'],
          summary: 'On-chain attestation log (paginated)',
          description:
            'Returns the primary attestation hash and a page of the append-only attestation log. ' +
            'Page size is capped at 20 (MAX_ATTESTATION_READ_PAGE). Use `nextCursor` to fetch subsequent pages.',
          parameters: [
            {
              name: 'cursor',
              in: 'query',
              description: 'Zero-based start index for the log page (default: 0)',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
            {
              name: 'limit',
              in: 'query',
              description: 'Number of log entries to return (1 to 20, default: 20)',
              schema: { type: 'integer', minimum: 1, maximum: 20, default: 20 },
            },
          ],
          responses: {
            200: {
              description: 'Attestation state',
              ...json({
                type: 'object',
                properties: {
                  primary: {
                    type: 'string',
                    nullable: true,
                    description: 'Lowercase hex SHA-256 of the primary attestation, or null if not set',
                    example: 'a'.repeat(64),
                  },
                  log: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        index: { type: 'integer', description: 'Zero-based position in the append log' },
                        digest: { type: 'string', description: 'Lowercase 64-char hex SHA-256' },
                        revoked: { type: 'boolean' },
                      },
                      required: ['index', 'digest', 'revoked'],
                    },
                  },
                  total: {
                    type: 'integer',
                    nullable: true,
                    description: 'Total number of log entries, or null if unavailable',
                  },
                  nextCursor: {
                    type: 'integer',
                    nullable: true,
                    description: 'Start index for the next page, or null if this is the last page',
                  },
                },
                required: ['primary', 'log', 'total', 'nextCursor'],
              }),
            },
            400: { description: 'Invalid cursor or limit', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            502: { description: 'Soroban RPC read failed', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/escrow/attestations/verify': {
        post: {
          tags: ['Escrow'],
          summary: 'Verify a document digest against on-chain attestations',
          description:
            'Accepts either a JSON body `{ sha256: "<64 hex>" }` or a `multipart/form-data` upload ' +
            '(file ≤ 5 MiB, hashed with SHA-256 while streaming, the file is never stored). ' +
            'Returns whether the digest matches the primary hash or a non-revoked log entry.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['sha256'],
                  properties: {
                    sha256: {
                      type: 'string',
                      description: '64-character hex SHA-256 digest to verify',
                      example: 'a'.repeat(64),
                    },
                  },
                },
              },
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  properties: {
                    file: {
                      type: 'string',
                      format: 'binary',
                      description: 'Document file (≤ 5 MiB). The server hashes it with SHA-256 and discards the bytes.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'Verification result',
              ...json({
                type: 'object',
                properties: {
                  sha256: { type: 'string', description: 'The digest that was checked (normalised to lowercase)' },
                  match: {
                    type: 'string',
                    enum: ['primary', 'log', 'none'],
                    description: '"primary" if it matches the primary hash, "log" if found in the append log, "none" otherwise',
                  },
                  index: {
                    type: 'integer',
                    nullable: true,
                    description: 'Zero-based log index when match is "log"; omitted otherwise',
                  },
                  revoked: {
                    type: 'boolean',
                    description: 'true if the matched log entry has been revoked',
                  },
                  verified: {
                    type: 'boolean',
                    description: 'true when match !== "none" && !revoked',
                  },
                },
                required: ['sha256', 'match', 'revoked', 'verified'],
              }),
            },
            400: { description: 'Invalid or missing digest (INVALID_DIGEST / NO_FILE)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            413: { description: 'Uploaded file exceeds 5 MiB', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            502: { description: 'Soroban RPC read failed', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/reconciliation': {
        get: {
          tags: ['Reconciliation'],
          summary: 'Reconcile all on-chain invoices against escrow state',
          description:
            'For every invoice with onChain: true, reads get_escrow from the Soroban RPC and reports ' +
            'field-level mismatches, including per-investor get_contribution checks. RPC reads are deduplicated per ' +
            'contract/investor pair and bounded to 4 concurrent calls. ' +
            'Always returns 200; individual RPC failures are reported per-invoice with status "error".',
          responses: {
            200: {
              description: 'Reconciliation report',
              ...json(ReconciliationReport),
            },
          },
        },
      },
      '/api/reconciliation/{invoiceId}': {
        get: {
          tags: ['Reconciliation'],
          summary: 'Reconcile one invoice against escrow state',
          description: 'Set `investors=true` to compare each off-chain investor contribution total with get_contribution on the invoice contract.',
          parameters: [
            { name: 'invoiceId', in: 'path', required: true, schema: { type: 'string' } },
            {
              name: 'investors',
              in: 'query',
              required: false,
              schema: { type: 'boolean', default: false },
              description: 'Include per-investor contribution checks against the linked contract.',
            },
          ],
          responses: {
            200: {
              description: 'Reconciliation result for the invoice',
              ...json(ReconciliationResult),
            },
            404: {
              description: 'Invoice not found (code INVOICE_NOT_FOUND)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
            409: {
              description: 'Invoice is not tracked on-chain, onChain: false (code NOT_ON_CHAIN)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
          },
        },
      },
      '/api/reconciliation/latest': {
        get: {
          tags: ['Reconciliation'],
          summary: 'Get the latest scheduled reconciliation report',
          description:
            'Returns the report cached by POST /api/internal/reconciliation/run together with its age. ' +
            'Admin token required; 404 when no scheduled run has completed yet.',
          security: adminSecurity,
          responses: {
            200: {
              description: 'Cached reconciliation report and age',
              ...json({
                type: 'object',
                required: ['report', 'ageMs', 'ageSeconds'],
                properties: {
                  report: ReconciliationReport,
                  checkedAt: { type: 'string', format: 'date-time' },
                  ageMs: { type: 'integer', nullable: true, description: 'Milliseconds since report.checkedAt' },
                  ageSeconds: { type: 'integer', nullable: true, description: 'ageMs floored to seconds' },
                },
              }),
            },
            401: { description: 'Missing or invalid admin token', ...json(ErrorBody) },
            404: {
              description: 'No reconciliation report available (code RECONCILIATION_REPORT_NOT_FOUND)',
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
            503: { description: 'ADMIN_API_TOKEN is not configured on the server', ...json(ErrorBody) },
          },
        },
      },
      '/api/internal/reconciliation/run': {
        post: {
          tags: ['Internal', 'Reconciliation'],
          summary: 'Run scheduled reconciliation and emit drift alerts',
          description:
            'Runs reconcileAll(), caches the report for GET /api/reconciliation/latest, and emits one ' +
            'invoice.reconciliation_drift webhook event per invoice transitioning from in_sync to drift/error. ' +
            'Protected by Bearer CRON_SECRET; returns 404 when CRON_SECRET is unset.',
          security: [{ cronBearer: [] }],
          responses: {
            200: {
              description: 'Reconciliation report with alert counts',
              ...json({
                type: 'object',
                required: [...ReconciliationReport.required, 'alerts', 'alertedInvoiceIds'],
                properties: {
                  ...ReconciliationReport.properties,
                  alerts: { type: 'integer', description: 'Number of drift webhook events emitted' },
                  alertedInvoiceIds: { type: 'array', items: { type: 'string' } },
                },
              }),
            },
            401: { description: 'Missing or invalid CRON_SECRET bearer token', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Endpoint not available (CRON_SECRET not configured)', ...json(ErrorBody) },
            409: {
              description: 'A reconciliation run is already in progress (RECONCILIATION_BUSY). Retry after Retry-After.',
              headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'string' } } },
              ...problemJson({ $ref: '#/components/schemas/Problem' }),
            },
            500: { description: 'Reconciliation run failed', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/internal/indexer/run': {
        post: {
          tags: ['Internal'],
          summary: 'Trigger one escrow event indexer pass',
          description:
            'Pages through Soroban RPC events, persists the indexer cursor, and returns a run summary. ' +
            'Protected by Bearer CRON_SECRET; returns 404 when CRON_SECRET is unset.',
          security: [{ cronBearer: [] }],
          requestBody: {
            required: false,
            ...json({
              type: 'object',
              properties: {
                maxPages: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
              },
            }),
          },
          responses: {
            200: {
              description: 'Indexer run completed',
              ...json({
                type: 'object',
                properties: {
                  ingested: { type: 'integer' },
                  skipped: { type: 'integer' },
                  applied: { type: 'integer' },
                  ignored: { type: 'integer' },
                  decodeFailures: { type: 'integer' },
                  cursor: { type: 'string', nullable: true },
                  cursors: {
                    type: 'object',
                    additionalProperties: { type: 'string', nullable: true },
                  },
                  contracts: { type: 'array', items: { type: 'string' } },
                  latestLedger: { type: 'integer' },
                },
              }),
            },
            400: { description: 'Invalid maxPages (must be an integer from 1 to 20)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            401: { description: 'Missing or invalid CRON_SECRET bearer token', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'Endpoint not available (CRON_SECRET not configured)', ...json(ErrorBody) },
            409: { description: 'An indexer run is already in progress', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            500: { description: 'Indexer run failed', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
          },
        },
      },
      '/api/internal/maturity/run': {
        post: maturitySweepOperation('Flag overdue funded invoices and emit invoice.overdue'),
        get: maturitySweepOperation('Run the maturity sweep from a GET-only scheduler such as Vercel Cron'),
      },
      '/api/smes': {
        get: {
          tags: ['SMEs'],
          summary: 'List SMEs with status filter and pagination (admin)',
          description: 'Lists all SME records with optional status filtering and cursor-based pagination. PII fields (contactEmail, registrationNumber) are included for admins.',
          security: adminSecurity,
          parameters: [
            {
              name: 'status',
              in: 'query',
              schema: { type: 'string', enum: ['pending', 'verified', 'rejected', 'suspended'] },
              description: 'Filter SMEs by review status.',
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
              description: 'Maximum number of SMEs to return (1-100).',
            },
            {
              name: 'cursor',
              in: 'query',
              schema: { type: 'string' },
              description: 'Cursor to paginate results after this SME ID.',
            },
          ],
          responses: {
            200: {
              description: 'Paginated list of SMEs.',
              ...json({
                type: 'object',
                required: ['data', 'nextCursor'],
                properties: {
                  data: { type: 'array', items: ref('SmeRecord') },
                  nextCursor: { type: 'string', nullable: true },
                },
              }),
            },
            400: { description: 'Invalid query parameters (INVALID_STATUS, INVALID_LIMIT, INVALID_CURSOR)', ...json(ref('ErrorResponse')) },
            401: { description: 'UNAUTHORIZED: admin token required', ...json(ref('ErrorResponse')) },
            503: { description: 'ADMIN_TOKEN_NOT_CONFIGURED', ...json(ref('ErrorResponse')) },
          },
        },
        post: {
          tags: ['SMEs'],
          summary: 'Register an SME for KYB review',
          description:
            'Creates the SME with status `pending`. contactEmail and registrationNumber are PII and are only returned to admins. ' +
            'Supports the same Idempotency-Key contract as invoice creation: repeating the key with the same payload replays ' +
            'the original 201 (Idempotent-Replayed: true), while reusing it with a different payload returns 422.',
          parameters: [IdempotencyKeyParam],
          requestBody: { required: true, ...json(ref('CreateSmeRequest')) },
          responses: {
            201: { description: 'SME created (pending review)', headers: IdempotencyHeaders, ...json({ type: 'object', properties: { data: ref('SmeRecord') } }) },
            400: {
              description: 'Invalid SME fields (VALIDATION_FAILED), or IDEMPOTENCY_KEY_REQUIRED / INVALID_IDEMPOTENCY_KEY',
              ...IdempotencyProblem,
            },
            409: {
              description: 'SME_DUPLICATE: same country + registration number, or same Stellar address; or IDEMPOTENCY_IN_PROGRESS',
              headers: { 'Retry-After': { description: 'Seconds to wait before retrying', schema: { type: 'string' } } },
              ...json(ref('ErrorResponse')),
            },
            415: { description: 'Content-Type must be application/json', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            422: IdempotencyErrors[422],
          },
        },
      },
      '/api/smes/{id}': {
        get: {
          tags: ['SMEs'],
          summary: 'Get an SME',
          description: 'contactEmail and registrationNumber are omitted unless a valid admin token is presented.',
          security: [{ adminBearer: [] }, {}],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: { description: 'SME record (PII omitted for non-admin callers)', ...json({ type: 'object', properties: { data: ref('SmeRecord') } }) },
            404: { description: 'SME_NOT_FOUND', ...json(ref('ErrorResponse')) },
          },
        },
      },
      '/api/smes/{id}/review': {
        post: {
          tags: ['SMEs'],
          summary: 'Review an SME (admin)',
          description: 'Allowed transitions: pending → verified | rejected, verified → suspended. Each decision is appended to reviewHistory.',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, ...json(ref('ReviewSmeRequest')) },
          responses: {
            200: { description: 'Review recorded', ...json({ type: 'object', properties: { data: ref('SmeRecord') } }) },
            400: { description: 'Invalid review request (VALIDATION_FAILED)', ...problemJson({ $ref: '#/components/schemas/Problem' }) },
            404: { description: 'SME_NOT_FOUND', ...json(ref('ErrorResponse')) },
            409: { description: 'INVALID_TRANSITION', ...json(ref('ErrorResponse')) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks': {
        post: {
          tags: ['Webhooks'],
          summary: 'Register a webhook subscription',
          description:
            'Requires `Authorization: Bearer <ADMIN_API_TOKEN>`. Returns 503 if ADMIN_API_TOKEN is not configured. ' +
            'Deliveries are signed with the returned secret (`LiquiFact-Signature: t=<unix>,v1=<hex>`). ' +
            'During a rotation grace window the header carries two `v1` values (new and previous); see ' +
            '`POST /api/webhooks/{id}/rotate-secret`.',
          security: adminSecurity,
          requestBody: {
            required: true,
            ...json({
              type: 'object',
              required: ['url', 'events'],
              properties: {
                url: {
                  type: 'string',
                  format: 'uri',
                  description: 'HTTPS endpoint to receive events. HTTP allowed only for localhost in non-production.',
                  example: 'https://example.com/hooks',
                },
                events: {
                  type: 'array',
                  items: {
                    type: 'string',
                    enum: ['invoice.created', 'invoice.funding_received', 'invoice.funded', 'invoice.settled', 'invoice.cancelled', 'invoice.refund_recorded', 'invoice.reconciliation_drift', 'invoice.overdue'],
                  },
                  example: ['invoice.created', 'invoice.funded'],
                },
              },
            }),
          },
          responses: {
            201: {
              description: 'Subscription created. The `secret` field is shown exactly once, store it securely.',
              ...json({ type: 'object', properties: { data: WebhookCreatedResponse } }),
            },
            400: { description: 'Validation failed (bad URL, invalid events, SSRF)', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
        get: {
          tags: ['Webhooks'],
          summary: 'List webhook subscriptions',
          security: adminSecurity,
          responses: {
            200: {
              description: 'List of subscriptions (secrets not included)',
              ...json({ type: 'object', properties: { data: { type: 'array', items: WebhookSubscription } } }),
            },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/ping': {
        post: {
          tags: ['Webhooks'],
          summary: 'Send a signed test delivery to a webhook',
          description: 'Queues a webhook.ping event signed with the webhook secret. Works for disabled webhooks and does not affect circuit-breaker state.',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            202: {
              description: 'Ping accepted and queued for asynchronous delivery',
              ...json({ type: 'object', properties: { data: { type: 'object', properties: {
                deliveryId: { type: 'string' }, eventId: { type: 'string' }, status: { type: 'string', enum: ['pending'] },
              } } } }),
            },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}': {
        get: {
          tags: ['Webhooks'],
          summary: 'Get a webhook subscription',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Webhook subscription (secret not included)',
              ...json({ type: 'object', properties: { data: WebhookSubscription } }),
            },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
        patch: {
          tags: ['Webhooks'],
          summary: 'Update a webhook subscription URL and/or events',
          description:
            'Requires `Authorization: Bearer <ADMIN_API_TOKEN>`. Changes the subscription in place: the id, ' +
            'signing secret and delivery history are preserved. A new URL is re-validated against the SSRF ' +
            'rules and its pinned IP/host are refreshed; private/reserved addresses are rejected with 400.',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            ...json({
              type: 'object',
              minProperties: 1,
              properties: {
                url: {
                  type: 'string',
                  format: 'uri',
                  description: 'New HTTPS endpoint (http only for localhost outside production). Re-validated for SSRF.',
                  example: 'https://example.com/new-hook',
                },
                events: {
                  type: 'array',
                  minItems: 1,
                  uniqueItems: true,
                  items: {
                    type: 'string',
                    enum: ['invoice.created', 'invoice.funding_received', 'invoice.funded', 'invoice.settled', 'invoice.cancelled', 'invoice.reconciliation_drift'],
                  },
                  example: ['invoice.created', 'invoice.funded'],
                },
              },
            }),
          },
          responses: {
            200: {
              description: 'Subscription updated; id, secret and deliveries unchanged',
              ...json({ type: 'object', properties: { data: WebhookSubscription } }),
            },
            400: { description: 'Validation failed (bad URL, SSRF, invalid events, empty body)', ...json(ErrorBody) },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
        delete: {
          tags: ['Webhooks'],
          summary: 'Delete a webhook subscription',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            204: { description: 'Deleted' },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/rotate-secret': {
        post: {
          tags: ['Webhooks'],
          summary: 'Rotate a webhook signing secret',
          description: 'Returns the new secret exactly once; the previous secret stops signing immediately.',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Secret rotated; store the new secret securely',
              ...json({
                type: 'object',
                properties: {
                  data: {
                    type: 'object',
                    required: ['id', 'secret', 'rotatedAt'],
                    properties: {
                      id: { type: 'string' },
                      secret: { type: 'string', description: 'Returned once; store securely' },
                      rotatedAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              }),
            },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/rotate-secret': {
        post: {
          tags: ['Webhooks'],
          summary: 'Rotate a webhook signing secret with an optional grace window',
          description:
            'Requires `Authorization: Bearer <ADMIN_API_TOKEN>`. Returns the new secret exactly once. ' +
            'For `graceSeconds` (0-86400, default 3600) after rotation, deliveries carry ' +
            '`LiquiFact-Signature: t=<unix>,v1=<new>,v1=<old>` so receivers can update without downtime. ' +
            'After the window only the new `v1` value is emitted; receivers should accept any matching `v1`. ' +
            'Neither the current nor the previous secret is ever returned by GET.',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: false,
            ...json({
              type: 'object',
              properties: {
                graceSeconds: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 86400,
                  default: 3600,
                  description: 'Seconds the previous secret remains valid for signing. 0 disables the grace window.',
                  example: 3600,
                },
              },
            }),
          },
          responses: {
            200: {
              description: 'Secret rotated. The `secret` field is shown exactly once; previous secret is never exposed.',
              ...json({
                type: 'object',
                properties: {
                  data: {
                    type: 'object',
                    required: ['id', 'secret', 'rotatedAt', 'graceSeconds', 'previousSecretExpiresAt'],
                    properties: {
                      id: { type: 'string', example: 'wh_a1b2c3d4e5f6a7b8' },
                      secret: { type: 'string', description: 'New base64url-encoded 32-byte secret. Shown once.', example: 'abc123...' },
                      rotatedAt: { type: 'string', format: 'date-time' },
                      graceSeconds: { type: 'integer', minimum: 0, maximum: 86400, example: 3600 },
                      previousSecretExpiresAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              }),
            },
            400: { description: 'Invalid graceSeconds (must be 0-86400)', ...json(ErrorBody) },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/enable': {
        post: {
          tags: ['Webhooks'],
          summary: 'Re-enable a disabled webhook subscription and reset its failure counter',
          security: adminSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Webhook enabled',
              ...json({ type: 'object', properties: { data: WebhookSubscription } }),
            },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/deliveries': {
        get: {
          tags: ['Webhooks'],
          summary: 'Delivery records for a webhook, optionally filtered by status and limited to 1–50 records',
          security: adminSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'delivered', 'failed'] } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 } },
          ],
          responses: {
            200: {
              description: 'Delivery log (most recent first)',
              ...json({ type: 'object', properties: { data: { type: 'array', items: DeliveryRecord } } }),
            },
            404: { description: 'Webhook not found', ...json(ErrorBody) },
            400: { description: 'Invalid status or limit', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
      '/api/webhooks/{id}/deliveries/{deliveryId}/replay': {
        post: {
          tags: ['Webhooks'],
          summary: 'Replay a webhook delivery',
          description:
            'Re-signs the stored raw event body with a fresh timestamp, preserves the original eventId for deduplication, and appends a new delivery record.',
          security: adminSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'deliveryId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            202: {
              description: 'Replay accepted and queued for asynchronous delivery',
              ...json({
                type: 'object',
                properties: {
                  data: {
                    type: 'object',
                    properties: {
                      deliveryId: { type: 'string', example: 'dlv_a1b2c3d4e5f6' },
                      eventId: { type: 'string', example: 'evt_1a2b3c4d5e6f7a8b' },
                      replayedFrom: { type: 'string', example: 'dlv_001122334455' },
                      status: { type: 'string', enum: ['pending'] },
                    },
                  },
                },
              }),
            },
            404: { description: 'Webhook or delivery not found', ...json(ErrorBody) },
            409: { description: 'Delivery is still pending or payload is unavailable', ...json(ErrorBody) },
            ...adminErrors,
          },
        },
      },
    },
  });
}

module.exports = { buildSpec };

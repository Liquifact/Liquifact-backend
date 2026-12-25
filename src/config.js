'use strict';

const net = require('net');
const { StrKey } = require('@stellar/stellar-sdk');

class ConfigError extends Error {
  /**
   * @param {string[]} errors
   */
  constructor(errors) {
    const message = `Invalid configuration:\n  - ${errors.join('\n  - ')}`;
    super(message);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

const DEFAULT_CONTRACT_ID = 'CDQCKR2YU6IVQ4GYPBMXBPZ4FGFQB5H25AI7ZSETHS2CZ5ZRCWQDSO6P';
const DEFAULT_FRONTEND_URL = 'https://liquifact-frontend.vercel.app';

const PRESETS = {
  testnet: {
    networkPassphrase: 'Test SDF Network ; September 2015',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    explorerBaseUrl: 'https://stellar.expert/explorer/testnet',
  },
  public: {
    networkPassphrase: 'Public Global Stellar Network ; September 2015',
    rpcUrl: null, // must be provided
    explorerBaseUrl: 'https://stellar.expert/explorer/public',
  },
  mainnet: {
    networkPassphrase: 'Public Global Stellar Network ; September 2015',
    rpcUrl: null, // must be provided
    explorerBaseUrl: 'https://stellar.expert/explorer/public',
  },
  futurenet: {
    networkPassphrase: 'Test SDF Future Network ; October 2022',
    rpcUrl: 'https://rpc-futurenet.stellar.org',
    explorerBaseUrl: 'https://stellar.expert/explorer/futurenet',
  },
};

/**
 * Validates whether a string is a valid URL.
 * @param {string} val
 * @returns {URL|null}
 */
function tryParseUrl(val) {
  try {
    return new URL(val);
  } catch {
    return null;
  }
}

/**
 * Validates CORS origin: scheme://host[:port] with no path, or '*'
 * @param {string} origin
 * @returns {boolean}
 */
function isValidCorsOrigin(origin) {
  if (origin === '*') {
    return true;
  }
  const parsed = tryParseUrl(origin);
  if (!parsed) {
    return false;
  }
  if (!parsed.protocol || !parsed.host) {
    return false;
  }
  // Origin must have no path (or just '/'), no search, no hash
  if (parsed.pathname && parsed.pathname !== '/') {
    return false;
  }
  if (parsed.search || parsed.hash) {
    return false;
  }
  // Ensure the reconstructed origin matches the trimmed origin (ignoring trailing slash)
  const normalized = origin.endsWith('/') ? origin.slice(0, -1) : origin;
  return parsed.origin === normalized;
}

/**
 * Validates RPC URL: must be https:// or http://localhost (or 127.0.0.1)
 * @param {string} urlStr
 * @returns {boolean}
 */
function isValidRpcUrl(urlStr) {
  const parsed = tryParseUrl(urlStr);
  if (!parsed) {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  if (parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  }
  return false;
}

// Roles an API key can carry. `admin` is accepted wherever a role is required.
const ROLES = ['sme', 'investor', 'admin'];

// Format of an SME identifier accepted in a bound API key entry.
const SME_ID_PATTERN = /^SME_[A-Za-z0-9-]{1,64}$/;

// Accepted LOG_LEVEL values, lowest to highest severity.
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

// Known placeholder secrets rejected in production
const KNOWN_SECRET_PLACEHOLDERS = new Set(['change-me', 'change_me', 'secret', 'changeme', 'placeholder']);

/**
 * Validates secret strength in production: at least 32 characters and not a known placeholder.
 * Does not include the secret value in the error message.
 *
 * @param {string} name environment variable name
 * @param {string|undefined} value secret value
 * @param {string[]} errors accumulated errors
 */
function validateProductionSecret(name, value, errors) {
  if (value === undefined || value === '') {
    return;
  }
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (KNOWN_SECRET_PLACEHOLDERS.has(lower)) {
    errors.push(`${name} cannot be a known placeholder in production`);
  } else if (trimmed.length < 32) {
    errors.push(`${name} must be at least 32 characters in production`);
  }
}

/**
 * Parses `API_KEYS` (`id:role:sha256hex`, comma separated). SME keys may add a
 * fourth segment (`id:sme:sha256hex:SME_...`) to bind the key to one SME.
 * Only SHA-256 hashes are kept; raw keys are never stored. Problems are pushed
 * to `errors` so a malformed entry fails startup with a clear message.
 *
 * @param {string|undefined} raw raw `API_KEYS` value
 * @param {string[]} errors accumulated configuration errors
 * @returns {{ id: string, role: string, hash: string, smeId?: string }[]} parsed entries
 */
function parseApiKeys(raw, errors) {
  if (!raw || !raw.trim()) {
    return [];
  }
  const keys = [];
  raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((entry, index) => {
      const parts = entry.split(':');
      const label = `API_KEYS entry #${index + 1}`;
      if (parts.length !== 3 && parts.length !== 4) {
        errors.push(`${label} must have the form id:role:sha256hex (optionally id:sme:sha256hex:SME_...)`);
        return;
      }
      const [id, role, hash, smeId] = parts;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        errors.push(`${label} has an invalid id (expected 1-64 letters, digits, "_" or "-")`);
      } else if (!ROLES.includes(role)) {
        errors.push(`${label} ("${id}") has unknown role "${role}" (expected ${ROLES.join('|')})`);
      } else if (!/^[0-9a-f]{64}$/i.test(hash)) {
        errors.push(`${label} ("${id}") must store a 64-character hex SHA-256 hash`);
      } else if (parts.length === 4 && role !== 'sme') {
        errors.push(`${label} ("${id}") has an smeId fourth segment, which is only allowed for role "sme"`);
      } else if (parts.length === 4 && !SME_ID_PATTERN.test(smeId)) {
        errors.push(`${label} ("${id}") has an invalid smeId (expected "SME_" followed by 1-64 letters, digits or "-")`);
      } else {
        keys.push({ id, role, hash: hash.toLowerCase(), ...(smeId ? { smeId } : {}) });
      }
    });
  return keys;
}

/**
 * Reads an integer environment value.
 *
 * @param {string|undefined} raw raw environment value
 * @param {number} fallback value used when the variable is unset or invalid
 * @param {number} [min] smallest accepted value
 * @returns {number} the configured value
 */
function envInt(raw, fallback, min = 0) {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    return fallback;
  }
  return value;
}

const TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Validates one token in a `TRUST_PROXY` CIDR/IP/subnet list.
 * Accepts IPv4/IPv6 addresses, IPv4/IPv6 CIDRs, and Express/proxy-addr
 * subnet presets (`loopback`, `linklocal`, `uniquelocal`).
 *
 * @param {string} token trimmed entry
 * @returns {boolean} whether the token is a valid proxy address/range
 */
function isValidProxyEntry(token) {
  if (!token) {
    return false;
  }
  const lower = token.toLowerCase();
  if (TRUST_PROXY_PRESETS.has(lower)) {
    return true;
  }
  const slashIndex = token.indexOf('/');
  if (slashIndex === -1) {
    return net.isIP(token) !== 0;
  }
  if (token.indexOf('/', slashIndex + 1) !== -1) {
    return false;
  }
  const addr = token.slice(0, slashIndex);
  const prefixRaw = token.slice(slashIndex + 1);
  if (!/^\d+$/.test(prefixRaw)) {
    return false;
  }
  const prefix = Number(prefixRaw);
  if (net.isIPv4(addr)) {
    return prefix >= 0 && prefix <= 32;
  }
  if (net.isIPv6(addr)) {
    return prefix >= 0 && prefix <= 128;
  }
  return false;
}

/**
 * Parses `TRUST_PROXY` for Express `app.set('trust proxy', ...)`.
 *
 * Accepted values:
 *   - unset / empty: `1` when `VERCEL=1`, otherwise `false`
 *   - `'false'`: `false`
 *   - non-negative integer string (e.g. `'0'`, `'1'`, `'2'`): hop count number
 *   - comma-separated IP / CIDR / subnet preset list (e.g. `'loopback, 10.0.0.0/8'`)
 *
 * `'true'` and any malformed values are rejected so startup fails with `ConfigError`.
 *
 * @param {string|undefined} raw raw `TRUST_PROXY` value
 * @param {Record<string, string|undefined>} env environment object
 * @param {string[]} errors accumulated configuration errors
 * @returns {boolean|number|string} Express `trust proxy` setting
 */
function parseTrustProxy(raw, env, errors) {
  if (raw === undefined || raw.trim() === '') {
    return env.VERCEL === '1' ? 1 : false;
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'false') {
    return false;
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (Number.isSafeInteger(hops)) {
      return hops;
    }
  }
  const tokens = trimmed.split(',').map((t) => t.trim());
  if (tokens.every((token) => isValidProxyEntry(token))) {
    return tokens.map((t) => (TRUST_PROXY_PRESETS.has(t.toLowerCase()) ? t.toLowerCase() : t)).join(', ');
  }
  errors.push(
    `TRUST_PROXY must be "false", a non-negative integer hop count, or a comma-separated list of IPs/CIDRs/presets (got "${raw}")`,
  );
  return false;
}

/**
 * Parses a boolean environment flag ("true"/"1" => true).
 *
 * @param {string|undefined} raw raw environment value
 * @param {boolean} fallback value used when unset
 * @returns {boolean}
 */
function envBool(raw, fallback = false) {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  return raw.trim().toLowerCase() === 'true' || raw.trim() === '1';
}

/**
 * Reads a live boolean flag from `process.env` for values that tests and
 * operators toggle at runtime. Centralised here so no other module reads
 * `process.env` directly.
 *
 * @param {string} name environment variable name
 * @returns {boolean}
 */
function liveFlag(name) {
  const raw = process.env[name];
  return raw === 'true' || raw === '1';
}

/**
 * Reads a live non-negative integer from `process.env`, falling back silently
 * for invalid values (boot-time validation happens in loadConfig).
 *
 * @param {string} name environment variable name
 * @param {number} fallback value used when unset or invalid
 * @returns {number}
 */
function liveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Loads, normalizes and validates configuration from an environment object.
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {object} validated config object
 */
function loadConfig(env = process.env) {
  const errors = [];

  // 1. Port
  let port = 3001;
  if (env.PORT !== undefined && env.PORT !== '') {
    const parsedPort = Number(env.PORT);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      errors.push(`PORT must be an integer between 1 and 65535 (got "${env.PORT}")`);
    } else {
      port = parsedPort;
    }
  }

  // 2. Network & Presets
  const rawNetwork = env.STELLAR_NETWORK ? env.STELLAR_NETWORK.trim().toLowerCase() : 'testnet';
  const knownNetworks = ['testnet', 'mainnet', 'public', 'futurenet', 'custom'];
  if (!knownNetworks.includes(rawNetwork)) {
    errors.push(`STELLAR_NETWORK must be one of ${knownNetworks.join(', ')} (got "${rawNetwork}")`);
  }

  const preset = PRESETS[rawNetwork];

  // Passphrase
  let networkPassphrase = env.STELLAR_NETWORK_PASSPHRASE;
  if (preset) {
    if (networkPassphrase && networkPassphrase !== preset.networkPassphrase) {
      errors.push(
        `STELLAR_NETWORK_PASSPHRASE mismatch for network "${rawNetwork}": expected "${preset.networkPassphrase}" or unset, got "${networkPassphrase}"`,
      );
    }
    networkPassphrase = networkPassphrase || preset.networkPassphrase;
  } else if (rawNetwork === 'custom') {
    if (!networkPassphrase) {
      errors.push('STELLAR_NETWORK_PASSPHRASE is required when STELLAR_NETWORK=custom');
    }
  }

  // RPC URL
  let rpcUrl = env.SOROBAN_RPC_URL;
  if (!rpcUrl && preset && preset.rpcUrl) {
    rpcUrl = preset.rpcUrl;
  }
  if (!rpcUrl) {
    errors.push(`SOROBAN_RPC_URL is required for network "${rawNetwork}"`);
  } else if (!isValidRpcUrl(rpcUrl)) {
    errors.push(`SOROBAN_RPC_URL must be a valid https:// URL or http://localhost (got "${rpcUrl}")`);
  }

  // Explorer Base URL
  let explorerBaseUrl = env.STELLAR_EXPLORER_URL;
  if (!explorerBaseUrl && preset) {
    explorerBaseUrl = preset.explorerBaseUrl;
  }
  if (!explorerBaseUrl && rawNetwork === 'custom') {
    errors.push('STELLAR_EXPLORER_URL is required when STELLAR_NETWORK=custom');
  }

  // Contract ID
  const contractId = env.ESCROW_CONTRACT_ID || DEFAULT_CONTRACT_ID;
  if (!contractId || !StrKey.isValidContract(contractId)) {
    errors.push(`ESCROW_CONTRACT_ID must be a valid Stellar contract address starting with 'C' (got "${contractId}")`);
  }

  // Source account used to build read-only Soroban simulations (never signs or submits).
  const simulationSourceAccount = env.SIMULATION_SOURCE_ACCOUNT || 'GA7TXEBMEPQCLHIYCWDN7RKAO5IMRD2UV7O7TZXMEW6VZUMEXNR4XBB5';
  if (!StrKey.isValidEd25519PublicKey(simulationSourceAccount)) {
    errors.push(`SIMULATION_SOURCE_ACCOUNT must be a valid Stellar G-address (got "${simulationSourceAccount}")`);
  }

  // Explorer URL derived
  let explorerUrl = '';
  if (explorerBaseUrl && contractId) {
    const base = explorerBaseUrl.endsWith('/') ? explorerBaseUrl.slice(0, -1) : explorerBaseUrl;
    explorerUrl = `${base}/contract/${contractId}`;
  }

  // Frontend URL
  const frontendUrl = env.FRONTEND_URL || DEFAULT_FRONTEND_URL;
  const parsedFrontend = tryParseUrl(frontendUrl);
  if (!parsedFrontend || !['http:', 'https:'].includes(parsedFrontend.protocol)) {
    errors.push(`FRONTEND_URL must be an absolute URL (got "${frontendUrl}")`);
  }

  // Public API Base URL
  let publicApiBaseUrl = env.PUBLIC_API_BASE_URL;
  if (publicApiBaseUrl) {
    const parsedPublicApi = tryParseUrl(publicApiBaseUrl);
    if (!parsedPublicApi || !['http:', 'https:'].includes(parsedPublicApi.protocol)) {
      errors.push(`PUBLIC_API_BASE_URL must be an absolute URL (got "${publicApiBaseUrl}")`);
    }
  }

  // CORS Allowed Origins
  // CORS_ORIGINS is a deprecated alias, used only when CORS_ALLOWED_ORIGINS is unset (docs/runbook-cors.md).
  const rawCors = env.CORS_ALLOWED_ORIGINS !== undefined && env.CORS_ALLOWED_ORIGINS !== ''
    ? env.CORS_ALLOWED_ORIGINS
    : (env.CORS_ORIGINS !== undefined && env.CORS_ORIGINS !== '' ? env.CORS_ORIGINS : '*');
  const corsOrigins = rawCors
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (corsOrigins.length === 0) {
    errors.push('CORS_ALLOWED_ORIGINS must contain at least one origin or "*"');
  } else {
    for (const origin of corsOrigins) {
      if (!isValidCorsOrigin(origin)) {
        errors.push(`CORS_ALLOWED_ORIGINS contains invalid origin "${origin}"`);
      }
    }
  }

  // Production check for CORS '*'
  const isProduction = env.NODE_ENV === 'production';
  const allowAnyOrigin = env.ALLOW_ANY_ORIGIN === 'true';
  if (isProduction && corsOrigins.includes('*') && !allowAnyOrigin) {
    errors.push(
      'CORS_ALLOWED_ORIGINS cannot include "*" in production unless ALLOW_ANY_ORIGIN=true is explicitly set',
    );
  }

  const rateLimitValue = (name, fallback, max) => {
    const raw = env[name];
    if (raw === undefined || raw === '') { return fallback; }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > max) {
      errors.push(`${name} must be an integer between 1 and ${max} (got "${raw}")`);
      return fallback;
    }
    return value;
  };

  // Strict integer parser for operator-facing numeric settings: a set-but-
  // invalid value fails startup instead of silently falling back to a
  // default (e.g. PROTOCOL_FEE_BPS=25bps quoting a 0 fee).
  const strictInt = (name, fallback, min, max = Number.POSITIVE_INFINITY) => {
    const raw = env[name];
    if (raw === undefined || raw === '') {
      return fallback;
    }
    const value = Number(raw);
    const rangeText = Number.isFinite(max) ? `between ${min} and ${max}` : `of at least ${min}`;
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`${name} must be an integer ${rangeText} (got "${raw}")`);
      return fallback;
    }
    return value;
  };

  // Transaction wait (ms) for `?wait=true`, bounded by Vercel's function
  // limits (1-25000). Values above the cap are rejected rather than clamped.
  const txWaitMs = strictInt('TX_WAIT_MS', 20000, 1, 25000);

  // Protocol fee in basis points (0-10000, default 0).
  const protocolFeeBps = strictInt('PROTOCOL_FEE_BPS', 0, 0, 10000);

  // Graceful shutdown timeout (ms, positive integer, default 10000).
  let shutdownTimeoutMs = 10000;
  if (env.SHUTDOWN_TIMEOUT_MS !== undefined && env.SHUTDOWN_TIMEOUT_MS !== '') {
    const parsedShutdownTimeout = Number(env.SHUTDOWN_TIMEOUT_MS);
    if (!Number.isInteger(parsedShutdownTimeout) || parsedShutdownTimeout < 1) {
      errors.push(`SHUTDOWN_TIMEOUT_MS must be a positive integer (got "${env.SHUTDOWN_TIMEOUT_MS}")`);
    } else {
      shutdownTimeoutMs = parsedShutdownTimeout;
    }
  }

  // Log level (debug | info | warn | error, default info).
  let logLevel = 'info';
  if (env.LOG_LEVEL !== undefined && env.LOG_LEVEL.trim() !== '') {
    const normalizedLevel = env.LOG_LEVEL.trim().toLowerCase();
    if (!LOG_LEVELS.includes(normalizedLevel)) {
      errors.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${env.LOG_LEVEL}")`);
    } else {
      logLevel = normalizedLevel;
    }
  }

  // API keys for mutating routes (see middleware/auth.js)
  const apiKeys = parseApiKeys(env.API_KEYS, errors);

  // Maximum number of webhook subscriptions (positive integer, default 100).
  let webhooksMax = 100;
  if (env.WEBHOOKS_MAX !== undefined && env.WEBHOOKS_MAX !== '') {
    const parsedMax = Number(env.WEBHOOKS_MAX);
    if (!Number.isInteger(parsedMax) || parsedMax < 1) {
      errors.push(`WEBHOOKS_MAX must be a positive integer (got "${env.WEBHOOKS_MAX}")`);
    } else {
      webhooksMax = parsedMax;
    }
  }



  // Strict boolean parser: only true/false/1/0 accepted, anything else fails startup.
  const strictBool = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') {
      return fallback;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
    errors.push(`${name} must be "true" or "false" (got "${raw}")`);
    return fallback;
  };
  const rateLimit = {
    windowMs: rateLimitValue('RATE_LIMIT_WINDOW_MS', 60000, 86400000),
    max: rateLimitValue('RATE_LIMIT_MAX', 60, 1000000),
    maxClients: rateLimitValue('RATE_LIMIT_MAX_CLIENTS', 10000, 1000000),
    adminAuthWindowMs: rateLimitValue('ADMIN_AUTH_RATE_LIMIT_WINDOW_MS', 60000, 86400000),
    adminAuthMax: rateLimitValue('ADMIN_AUTH_RATE_LIMIT_MAX', 10, 1000000),
  };

  const webhookFailureThreshold = strictInt('WEBHOOK_FAILURE_THRESHOLD', 10, 1);
  const webhookCooldownMs = strictInt('WEBHOOK_COOLDOWN_MS', 300000, 0);
  const webhookRawBodyMaxAgeMs = strictInt('WEBHOOK_RAW_BODY_MAX_AGE_MS', 86400000, 0);

  let webhooksFile = null;
  if (env.WEBHOOKS_FILE !== undefined && env.WEBHOOKS_FILE !== '') {
    const candidate = env.WEBHOOKS_FILE.trim();
    if (!candidate) {
      errors.push('WEBHOOKS_FILE must be a non-empty file path');
    } else if (candidate.includes('\0')) {
      errors.push('WEBHOOKS_FILE must not contain NUL bytes');
    } else {
      webhooksFile = candidate;
    }
  }

  // Readiness probe: per-check timeout, maximum accepted ledger age and how
  // long a probe result may be reused before the RPC is called again.
  const readyCheckTimeoutMs = strictInt('READY_CHECK_TIMEOUT_MS', 2000, 1);
  const readyMaxLedgerAgeSeconds = strictInt('READY_MAX_LEDGER_AGE_SECONDS', 60, 1);
  const readyCacheSeconds = strictInt('READY_CACHE_SECONDS', 10, 0);

  const positiveIntValue = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') { return fallback; }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) {
      errors.push(`${name} must be a positive integer (got "${raw}")`);
      return fallback;
    }
    return value;
  };
  const auditMaxEntries = positiveIntValue('AUDIT_MAX_ENTRIES', 10000);
  const auditRotateBytes = positiveIntValue('AUDIT_ROTATE_BYTES', 0);

  let auditLogFile = null;
  if (env.AUDIT_LOG_FILE !== undefined && env.AUDIT_LOG_FILE !== '') {
    const candidate = env.AUDIT_LOG_FILE.trim();
    if (!candidate) {
      errors.push('AUDIT_LOG_FILE must be a non-empty file path');
    } else if (candidate.includes('\0')) {
      errors.push('AUDIT_LOG_FILE must not contain NUL bytes');
    } else {
      auditLogFile = candidate;
    }
  }

  // Allowlist check mode for off-chain funding of escrow-linked invoices (on | off, default on).
  let allowlistCheck = 'on';
  if (env.ALLOWLIST_CHECK !== undefined && env.ALLOWLIST_CHECK.trim() !== '') {
    const normalizedAllowlist = env.ALLOWLIST_CHECK.trim().toLowerCase();
    if (normalizedAllowlist !== 'on' && normalizedAllowlist !== 'off') {
      errors.push(`ALLOWLIST_CHECK must be "on" or "off" (got "${env.ALLOWLIST_CHECK}")`);
    } else {
      allowlistCheck = normalizedAllowlist;
    }
  }
  const allowlistCacheTtlMs = envInt(env.ALLOWLIST_CACHE_TTL_MS, 15000, 0);

  // Invoice document upload limit (positive integer, default 5 MiB).
  const maxDocumentBytes = strictInt('MAX_DOCUMENT_BYTES', 5 * 1024 * 1024, 1);

  // Idempotency store bounds (positive integers).
  const idempotencyMaxEntries = strictInt('IDEMPOTENCY_MAX_ENTRIES', 10000, 1);
  const idempotencyTtlSeconds = strictInt('IDEMPOTENCY_TTL_SECONDS', 86400, 1);

  // Webhook delivery queue bounds (positive integers).
  const webhookConcurrency = strictInt('WEBHOOK_CONCURRENCY', 8, 1);
  const webhookQueueMax = strictInt('WEBHOOK_QUEUE_MAX', 1000, 1);

  // First ledger the escrow indexer queries from (non-negative integer).
  const indexerStartLedger = strictInt('INDEXER_START_LEDGER', 0, 0);

  // Optional JSON persistence file for invoices/contributions (see src/data).
  const dataFile = env.DATA_FILE?.trim() || null;
  const dataFileOnCorrupt = (env.DATA_FILE_ON_CORRUPT || (isProduction ? 'fail' : 'reseed')).trim().toLowerCase();
  if (!['fail', 'reseed'].includes(dataFileOnCorrupt)) errors.push('DATA_FILE_ON_CORRUPT must be either fail or reseed');

  // Optional bearer token guarding GET /metrics (falls back to ADMIN_API_TOKEN).
  const metricsToken = env.METRICS_TOKEN || null;

  // Access logging toggle; disabled by default in tests unless enabled.
  const accessLog = strictBool('ACCESS_LOG', false);

  // Runtime-toggleable flags; validated at boot and re-read per request via
  // the getters below so tests and operators can flip them without a restart.
  const idempotencyRequired = strictBool('IDEMPOTENCY_REQUIRED', false);
  const requireSmeVerification = strictBool('REQUIRE_SME_VERIFICATION', false);

  // Explicit indexer contract id (alternative to ESCROW_CONTRACT_ID).
  const sorobanContractId = env.SOROBAN_CONTRACT_ID?.trim() || null;
  if (sorobanContractId && !StrKey.isValidContract(sorobanContractId)) {
    errors.push(`SOROBAN_CONTRACT_ID must be a valid Stellar contract address starting with 'C' (got "${sorobanContractId}")`);
  }

  // Express trust proxy setting (default: 1 hop on Vercel, false otherwise).
  const trustProxy = parseTrustProxy(env.TRUST_PROXY, env, errors);

  // Load demo invoices/contributions on store startup (default: true in development/test, false in production).
  const seedDemoData = envBool(env.SEED_DEMO_DATA, !isProduction);

  // Secret strength validation in production
  if (isProduction) {
    validateProductionSecret('ADMIN_API_TOKEN', env.ADMIN_API_TOKEN, errors);
    validateProductionSecret('CRON_SECRET', env.CRON_SECRET, errors);
  }

  if (errors.length > 0) {
    throw new ConfigError(errors);
  }

  let version = '1.0.0';
  try {
    version = require('../package.json').version;
  } catch {
    // fallback if package.json not found
  }

  return {
    port,
    network: rawNetwork,
    rpcUrl,
    networkPassphrase,
    contractId,
    simulationSourceAccount,
    explorerUrl,
    frontendUrl,
    publicApiBaseUrl,
    corsOrigins,
    txWaitMs,
    protocolFeeBps,
    // Days after an invoice's due date before the maturity sweep reports it as overdue.
    graceDays: envInt(env.MATURITY_GRACE_DAYS, 0, 0),
    indexerStateFile: env.INDEXER_STATE_FILE?.trim() || null,
    documentStoreDir: env.DOCUMENT_STORE_DIR?.trim() || null,
    seedDemoData,
    shutdownTimeoutMs,
    logLevel,
    auditMaxEntries,
    auditLogFile,
    auditRotateBytes,
    webhooksMax,
    webhooksFile,
    webhookRawBodyMaxAgeMs,
    webhookFailureThreshold,
    webhookCooldownMs,
    // Optimistic concurrency: when true, fund/settle/cancel/escrow-link
    // mutations must send an If-Match header (428 Precondition Required otherwise).
    requireIfMatch: envBool(env.REQUIRE_IF_MATCH, false),
    // When true, POST /api/invoices rejects unbound SME API keys so every SME
    // key must be bound to an SME id (id:sme:sha256hex:SME_...).
    requireSmeKeyBinding: envBool(env.REQUIRE_SME_KEY_BINDING, false),
    allowlistCheck,
    allowlistCacheTtlMs,
    trustProxy,
    // Readiness probe: per-check timeout, maximum accepted ledger age and how
    // long a probe result may be reused before the RPC is called again.
    readyCheckTimeoutMs,
    readyMaxLedgerAgeSeconds,
    readyCacheSeconds,
    nodeEnv: env.NODE_ENV || 'development',
    ROLES,
    apiKeys,
    devApiKey: env.DEV_API_KEY || '',
    adminApiToken: env.ADMIN_API_TOKEN || null,
    cronSecret: env.CRON_SECRET || null,
    rateLimit,
    version,
    maxDocumentBytes,
    idempotencyMaxEntries,
    idempotencyTtlSeconds,
    idempotencyRequired,
    requireSmeVerification,
    webhookConcurrency,
    webhookQueueMax,
    indexerStartLedger,
    dataFile,
    dataFileOnCorrupt,
    metricsToken,
    accessLog,
    sorobanContractId,
    // Per-request getters for values that must remain readable after boot
    // (tests and operators toggle them at runtime). All live `process.env`
    // reads stay inside this module.
    isIdempotencyRequired: () => liveFlag('IDEMPOTENCY_REQUIRED'),
    isSmeVerificationRequired: () => liveFlag('REQUIRE_SME_VERIFICATION'),
    isAccessLogEnabled: () => liveFlag('ACCESS_LOG'),
    getMetricsToken: () => process.env.METRICS_TOKEN || process.env.ADMIN_API_TOKEN || null,
    getIndexerStartLedger: () => liveInt('INDEXER_START_LEDGER', 0),
    getIndexerContractId: () => String(process.env.SOROBAN_CONTRACT_ID ?? contractId ?? '').trim(),
  };
}

const config = loadConfig();

module.exports = config;
module.exports.loadConfig = loadConfig;
module.exports.ConfigError = ConfigError;

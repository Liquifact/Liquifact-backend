'use strict';

const { loadConfig, ConfigError } = require('../src/config');

describe('loadConfig', () => {
  const baseValidContract = 'CDQCKR2YU6IVQ4GYPBMXBPZ4FGFQB5H25AI7ZSETHS2CZ5ZRCWQDSO6P';

  test('default (empty env) config matches existing defaults', () => {
    const config = loadConfig({});
    expect(config.port).toBe(3001);
    expect(config.network).toBe('testnet');
    expect(config.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(config.networkPassphrase).toBe('Test SDF Network ; September 2015');
    expect(config.contractId).toBe(baseValidContract);
    expect(config.explorerUrl).toBe(
      `https://stellar.expert/explorer/testnet/contract/${baseValidContract}`,
    );
    expect(config.frontendUrl).toBe('https://liquifact-frontend.vercel.app');
    expect(config.corsOrigins).toEqual(['*']);
    expect(config.indexerStateFile).toBeNull();
    expect(config.seedDemoData).toBe(true);
    expect(config.trustProxy).toBe(false);
    expect(config.adminApiToken).toBeNull();
    expect(config.cronSecret).toBeNull();
    expect(config.webhookFailureThreshold).toBe(10);
    expect(config.webhookCooldownMs).toBe(300000);
    expect(config.version).toBeDefined();
  });

  test('loads webhook breaker settings from environment', () => {
    const config = loadConfig({
      WEBHOOK_FAILURE_THRESHOLD: '4',
      WEBHOOK_COOLDOWN_MS: '120000',
    });
    expect(config.webhookFailureThreshold).toBe(4);
    expect(config.webhookCooldownMs).toBe(120000);
  });

  test('mainnet preset derives explorerUrl containing /public/ and uses public passphrase', () => {
    const config = loadConfig({
      STELLAR_NETWORK: 'mainnet',
      SOROBAN_RPC_URL: 'https://rpc.example',
    });
    expect(config.network).toBe('mainnet');
    expect(config.rpcUrl).toBe('https://rpc.example');
    expect(config.networkPassphrase).toBe('Public Global Stellar Network ; September 2015');
    expect(config.explorerUrl).toContain('/public/');
    expect(config.explorerUrl).toBe(
      `https://stellar.expert/explorer/public/contract/${baseValidContract}`,
    );
  });

  test('public preset derives explorerUrl containing /public/', () => {
    const config = loadConfig({
      STELLAR_NETWORK: 'public',
      SOROBAN_RPC_URL: 'https://rpc.example',
    });
    expect(config.network).toBe('public');
    expect(config.explorerUrl).toContain('/public/');
  });

  test('futurenet preset derives explorerUrl containing /futurenet/ and default RPC', () => {
    const config = loadConfig({
      STELLAR_NETWORK: 'futurenet',
    });
    expect(config.network).toBe('futurenet');
    expect(config.rpcUrl).toBe('https://rpc-futurenet.stellar.org');
    expect(config.networkPassphrase).toBe('Test SDF Future Network ; October 2022');
    expect(config.explorerUrl).toContain('/futurenet/');
  });

  test('custom network allows custom values and succeeds when all are provided', () => {
    const config = loadConfig({
      STELLAR_NETWORK: 'custom',
      SOROBAN_RPC_URL: 'https://custom-rpc.example',
      STELLAR_NETWORK_PASSPHRASE: 'Custom Passphrase ; 2026',
      STELLAR_EXPLORER_URL: 'https://custom-explorer.example',
    });
    expect(config.network).toBe('custom');
    expect(config.rpcUrl).toBe('https://custom-rpc.example');
    expect(config.networkPassphrase).toBe('Custom Passphrase ; 2026');
    expect(config.explorerUrl).toBe(
      `https://custom-explorer.example/contract/${baseValidContract}`,
    );
  });

  test('localhost http RPC is allowed', () => {
    const config = loadConfig({
      SOROBAN_RPC_URL: 'http://localhost:8000',
    });
    expect(config.rpcUrl).toBe('http://localhost:8000');

    const configIp = loadConfig({
      SOROBAN_RPC_URL: 'http://127.0.0.1:8000',
    });
    expect(configIp.rpcUrl).toBe('http://127.0.0.1:8000');
  });

  test('reads INDEXER_STATE_FILE as the persistent indexer state path', () => {
    const config = loadConfig({ INDEXER_STATE_FILE: ' /var/lib/liquifact/indexer.ndjson ' });
    expect(config.indexerStateFile).toBe('/var/lib/liquifact/indexer.ndjson');
  });

  describe('SEED_DEMO_DATA', () => {
    const prodEnv = {
      NODE_ENV: 'production',
      ALLOW_ANY_ORIGIN: 'true',
      CORS_ALLOWED_ORIGINS: '*',
    };

    test('defaults to true in development and test, false in production', () => {
      expect(loadConfig({}).seedDemoData).toBe(true);
      expect(loadConfig({ NODE_ENV: 'development' }).seedDemoData).toBe(true);
      expect(loadConfig({ NODE_ENV: 'test' }).seedDemoData).toBe(true);
      expect(loadConfig(prodEnv).seedDemoData).toBe(false);
    });

    test('explicit value overrides the environment default', () => {
      expect(loadConfig({ ...prodEnv, SEED_DEMO_DATA: 'true' }).seedDemoData).toBe(true);
      expect(loadConfig({ ...prodEnv, SEED_DEMO_DATA: '1' }).seedDemoData).toBe(true);
      expect(loadConfig({ NODE_ENV: 'test', SEED_DEMO_DATA: 'false' }).seedDemoData).toBe(false);
      expect(loadConfig({ NODE_ENV: 'test', SEED_DEMO_DATA: '0' }).seedDemoData).toBe(false);
    });
  });

  describe('table-driven validation failures', () => {
    const cases = [
      {
        name: 'invalid contract id',
        env: { ESCROW_CONTRACT_ID: 'CNOPE' },
        expectedError: 'ESCROW_CONTRACT_ID must be a valid Stellar contract address',
      },
      {
        name: 'passphrase mismatch on preset',
        env: {
          STELLAR_NETWORK: 'testnet',
          STELLAR_NETWORK_PASSPHRASE: 'Wrong Passphrase',
        },
        expectedError: 'STELLAR_NETWORK_PASSPHRASE mismatch for network "testnet"',
      },
      {
        name: 'mainnet without RPC',
        env: { STELLAR_NETWORK: 'mainnet' },
        expectedError: 'SOROBAN_RPC_URL is required for network "mainnet"',
      },
      {
        name: 'custom network without required fields',
        env: { STELLAR_NETWORK: 'custom' },
        expectedError: 'SOROBAN_RPC_URL is required for network "custom"',
      },
      {
        name: 'PORT=abc',
        env: { PORT: 'abc' },
        expectedError: 'PORT must be an integer between 1 and 65535',
      },
      {
        name: 'PORT out of range (< 1)',
        env: { PORT: '0' },
        expectedError: 'PORT must be an integer between 1 and 65535',
      },
      {
        name: 'PORT out of range (> 65535)',
        env: { PORT: '70000' },
        expectedError: 'PORT must be an integer between 1 and 65535',
      },
      {
        name: 'http:// non-local RPC',
        env: { SOROBAN_RPC_URL: 'http://insecure-rpc.example.org' },
        expectedError: 'SOROBAN_RPC_URL must be a valid https:// URL or http://localhost',
      },
      {
        name: 'bad CORS origin with path',
        env: { CORS_ALLOWED_ORIGINS: 'https://example.com/api' },
        expectedError: 'CORS_ALLOWED_ORIGINS contains invalid origin "https://example.com/api"',
      },
      {
        name: 'bad CORS origin invalid format',
        env: { CORS_ALLOWED_ORIGINS: 'not-a-url' },
        expectedError: 'CORS_ALLOWED_ORIGINS contains invalid origin "not-a-url"',
      },
      {
        name: '* in production rejected by default',
        env: {
          NODE_ENV: 'production',
          CORS_ALLOWED_ORIGINS: '*',
        },
        expectedError: 'CORS_ALLOWED_ORIGINS cannot include "*" in production unless ALLOW_ANY_ORIGIN=true',
      },
      {
        name: 'unknown network',
        env: { STELLAR_NETWORK: 'unknown-net' },
        expectedError: 'STELLAR_NETWORK must be one of',
      },
      {
        name: 'invalid FRONTEND_URL',
        env: { FRONTEND_URL: 'invalid-frontend' },
        expectedError: 'FRONTEND_URL must be an absolute URL',
      },
      {
        name: 'invalid PUBLIC_API_BASE_URL',
        env: { PUBLIC_API_BASE_URL: 'ftp://not-http-api' },
        expectedError: 'PUBLIC_API_BASE_URL must be an absolute URL',
      },
    ];

    test.each(cases)('$name', ({ env, expectedError }) => {
      expect(() => loadConfig(env)).toThrow(ConfigError);
      try {
        loadConfig(env);
      } catch (err) {
        expect(err.message).toContain(expectedError);
        expect(err.errors.some((e) => e.includes(expectedError))).toBe(true);
      }
    });
  });

  test('production allows * only when ALLOW_ANY_ORIGIN=true', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      ALLOW_ANY_ORIGIN: 'true',
      CORS_ALLOWED_ORIGINS: '*',
    });
    expect(config.corsOrigins).toEqual(['*']);
  });

  test('multiple errors reported together', () => {
    try {
      loadConfig({
        PORT: 'abc',
        ESCROW_CONTRACT_ID: 'CNOPE',
        STELLAR_NETWORK: 'mainnet', // missing RPC
        CORS_ALLOWED_ORIGINS: 'https://example.com/path',
      });
      // Should not reach here
      expect(true).toBe(false);
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.errors.length).toBeGreaterThanOrEqual(4);
      expect(err.errors.some((e) => e.includes('PORT must be an integer'))).toBe(true);
      expect(err.errors.some((e) => e.includes('ESCROW_CONTRACT_ID must be a valid Stellar contract'))).toBe(true);
      expect(err.errors.some((e) => e.includes('SOROBAN_RPC_URL is required'))).toBe(true);
      expect(err.errors.some((e) => e.includes('CORS_ALLOWED_ORIGINS contains invalid origin'))).toBe(true);
      expect(err.message).toContain('Invalid configuration:');
    }
  });

  describe('TRUST_PROXY', () => {
    test('defaults to false outside Vercel and 1 hop when VERCEL=1', () => {
      expect(loadConfig({}).trustProxy).toBe(false);
      expect(loadConfig({ TRUST_PROXY: '' }).trustProxy).toBe(false);
      expect(loadConfig({ VERCEL: '1' }).trustProxy).toBe(1);
      expect(loadConfig({ VERCEL: '1', TRUST_PROXY: '' }).trustProxy).toBe(1);
      expect(loadConfig({ VERCEL: '1', TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    });

    test('accepts false, hop counts, IPs, CIDRs, and subnet lists', () => {
      expect(loadConfig({ TRUST_PROXY: 'false' }).trustProxy).toBe(false);
      expect(loadConfig({ TRUST_PROXY: 'FALSE' }).trustProxy).toBe(false);
      expect(loadConfig({ TRUST_PROXY: '0' }).trustProxy).toBe(0);
      expect(loadConfig({ TRUST_PROXY: '1' }).trustProxy).toBe(1);
      expect(loadConfig({ TRUST_PROXY: '2' }).trustProxy).toBe(2);
      expect(loadConfig({ TRUST_PROXY: '127.0.0.1' }).trustProxy).toBe('127.0.0.1');
      expect(loadConfig({ TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toBe('10.0.0.0/8');
      expect(loadConfig({ TRUST_PROXY: '::1' }).trustProxy).toBe('::1');
      expect(loadConfig({ TRUST_PROXY: 'fc00::/7' }).trustProxy).toBe('fc00::/7');
      expect(loadConfig({ TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
      expect(loadConfig({ TRUST_PROXY: 'loopback, 10.0.0.0/8, fc00::/7' }).trustProxy).toBe(
        'loopback, 10.0.0.0/8, fc00::/7',
      );
    });

    test.each([
      'true',
      '-1',
      '1.5',
      'invalid',
      '10.0.0.0/33',
      '::1/129',
      '10.0.0.0/8/16',
      '10.0.0.0/',
      '127.0.0.1,',
      ',',
    ])('rejects invalid TRUST_PROXY="%s" with ConfigError', (value) => {
      expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(ConfigError);
      try {
        loadConfig({ TRUST_PROXY: value });
      } catch (err) {
        expect(err.errors.some((e) => e.includes('TRUST_PROXY'))).toBe(true);
      }
    });
  });

  describe('API_KEYS parsing and SME key binding', () => {
    const hash = 'a'.repeat(64);

    test('parses unbound keys and a bound sme key with smeId', () => {
      const config = loadConfig({
        API_KEYS: [
          `plain-sme:sme:${hash}`,
          `ops-admin:admin:${'b'.repeat(64)}`,
          `bound-sme:sme:${'c'.repeat(64)}:SME_acme-123`,
        ].join(','),
      });
      expect(config.apiKeys).toEqual([
        { id: 'plain-sme', role: 'sme', hash },
        { id: 'ops-admin', role: 'admin', hash: 'b'.repeat(64) },
        { id: 'bound-sme', role: 'sme', hash: 'c'.repeat(64), smeId: 'SME_acme-123' },
      ]);
    });

    test.each([
      ['non-sme role with fourth segment', `k1:admin:${hash}:SME_acme`],
      ['investor role with fourth segment', `k1:investor:${hash}:SME_acme`],
      ['smeId without SME_ prefix', `k1:sme:${hash}:acme`],
      ['empty smeId', `k1:sme:${hash}:`],
      ['smeId with invalid characters', `k1:sme:${hash}:SME_acme_1`],
      ['too many segments', `k1:sme:${hash}:SME_acme:extra`],
    ])('rejects %s', (_name, entry) => {
      expect(() => loadConfig({ API_KEYS: entry })).toThrow(ConfigError);
      try {
        loadConfig({ API_KEYS: entry });
      } catch (err) {
        expect(err.errors.some((e) => e.includes('API_KEYS entry #1'))).toBe(true);
      }
    });

    test('reads REQUIRE_SME_KEY_BINDING (default false)', () => {
      expect(loadConfig({}).requireSmeKeyBinding).toBe(false);
      expect(loadConfig({ REQUIRE_SME_KEY_BINDING: 'true' }).requireSmeKeyBinding).toBe(true);
      expect(loadConfig({ REQUIRE_SME_KEY_BINDING: 'false' }).requireSmeKeyBinding).toBe(false);
    });
  });

  describe('ADMIN_API_TOKEN and CRON_SECRET strength', () => {
    test('exposes adminApiToken and cronSecret on config object', () => {
      const config = loadConfig({
        ADMIN_API_TOKEN: 'dev-token',
        CRON_SECRET: 'dev-cron',
      });
      expect(config.adminApiToken).toBe('dev-token');
      expect(config.cronSecret).toBe('dev-cron');
    });

    test('non-production allows short and placeholder secrets', () => {
      expect(() =>
        loadConfig({
          NODE_ENV: 'development',
          ADMIN_API_TOKEN: 'short',
          CRON_SECRET: 'change-me',
        }),
      ).not.toThrow();

      expect(() =>
        loadConfig({
          NODE_ENV: 'test',
          ADMIN_API_TOKEN: 'secret',
          CRON_SECRET: 'short',
        }),
      ).not.toThrow();
    });

    test('production allows unset secrets', () => {
      const config = loadConfig({
        NODE_ENV: 'production',
        ALLOW_ANY_ORIGIN: 'true',
        CORS_ALLOWED_ORIGINS: '*',
      });
      expect(config.adminApiToken).toBeNull();
      expect(config.cronSecret).toBeNull();
    });

    test('production accepts secrets with at least 32 characters and non-placeholder', () => {
      const strongAdmin = 'a'.repeat(32);
      const strongCron = 'b'.repeat(40);
      const config = loadConfig({
        NODE_ENV: 'production',
        ALLOW_ANY_ORIGIN: 'true',
        CORS_ALLOWED_ORIGINS: '*',
        ADMIN_API_TOKEN: strongAdmin,
        CRON_SECRET: strongCron,
      });
      expect(config.adminApiToken).toBe(strongAdmin);
      expect(config.cronSecret).toBe(strongCron);
    });

    test.each([
      {
        name: 'short ADMIN_API_TOKEN in production',
        env: { ADMIN_API_TOKEN: 'too-short-token' },
        varName: 'ADMIN_API_TOKEN',
        forbiddenValue: 'too-short-token',
      },
      {
        name: 'placeholder change-me for ADMIN_API_TOKEN in production',
        env: { ADMIN_API_TOKEN: 'change-me' },
        varName: 'ADMIN_API_TOKEN',
        forbiddenValue: 'change-me',
      },
      {
        name: 'placeholder secret for ADMIN_API_TOKEN in production',
        env: { ADMIN_API_TOKEN: 'secret' },
        varName: 'ADMIN_API_TOKEN',
        forbiddenValue: 'secret',
      },
      {
        name: 'short CRON_SECRET in production',
        env: { CRON_SECRET: 'too-short-cron' },
        varName: 'CRON_SECRET',
        forbiddenValue: 'too-short-cron',
      },
      {
        name: 'placeholder change-me for CRON_SECRET in production',
        env: { CRON_SECRET: 'change-me' },
        varName: 'CRON_SECRET',
        forbiddenValue: 'change-me',
      },
      {
        name: 'placeholder secret for CRON_SECRET in production',
        env: { CRON_SECRET: 'secret' },
        varName: 'CRON_SECRET',
        forbiddenValue: 'secret',
      },
    ])('rejects $name with ConfigError without leaking secret', ({ env, varName, forbiddenValue }) => {
      const fullEnv = {
        NODE_ENV: 'production',
        ALLOW_ANY_ORIGIN: 'true',
        CORS_ALLOWED_ORIGINS: '*',
        ...env,
      };

      expect(() => loadConfig(fullEnv)).toThrow(ConfigError);
      try {
        loadConfig(fullEnv);
      } catch (err) {
        expect(err.message).toContain(varName);
        expect(err.message).not.toContain(forbiddenValue);
        expect(err.errors.some((e) => e.includes(varName))).toBe(true);
        expect(err.errors.every((e) => !e.includes(forbiddenValue))).toBe(true);
      }
    });
  });
});

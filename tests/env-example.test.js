'use strict';

const fs = require('fs');
const path = require('path');

// Environment variables that must be parsed and validated exclusively in
// src/config.js (boot-time fields plus runtime getters). No other module may
// read them from process.env directly.
const CENTRALISED_ENV_VARS = [
  'MAX_DOCUMENT_BYTES',
  'IDEMPOTENCY_MAX_ENTRIES',
  'IDEMPOTENCY_TTL_SECONDS',
  'IDEMPOTENCY_REQUIRED',
  'WEBHOOK_CONCURRENCY',
  'WEBHOOK_QUEUE_MAX',
  'DATA_FILE',
  'REQUIRE_SME_VERIFICATION',
  'METRICS_TOKEN',
  'ACCESS_LOG',
  'SOROBAN_CONTRACT_ID',
  'INDEXER_START_LEDGER',
];

function listSourceFiles(rootDir) {
  return fs
    .readdirSync(rootDir, { recursive: true })
    .filter((f) => f.endsWith('.js') && !f.includes('node_modules'))
    .map((f) => ({ relative: f, fullPath: path.join(rootDir, f) }));
}

function readSource(fullPath) {
  return fs.readFileSync(fullPath, 'utf8');
}

function collectEnvReferences(rootDir) {
  const references = new Set();

  for (const { fullPath } of listSourceFiles(rootDir)) {
    const source = readSource(fullPath);

    const processEnvMatches = source.match(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g);
    if (processEnvMatches) {
      for (const match of processEnvMatches) {
        references.add(match.replace('process.env.', ''));
      }
    }

    // env.X covers both config.js reads (loadConfig) and the per-request
    // getters that re-read toggleable values.
    const envMatches = source.match(/\benv\.([A-Za-z_][A-Za-z0-9_]*)/g);
    if (envMatches) {
      for (const match of envMatches) {
        references.add(match.replace('env.', ''));
      }
    }
  }

  const intrinsicExclusions = new Set(['NODE_ENV', 'PORT']);
  for (const intrinsic of intrinsicExclusions) {
    references.delete(intrinsic);
  }

  return [...references].sort();
}

function readEnvExample(rootDir) {
  const examplePath = path.join(rootDir, '.env.example');
  if (!fs.existsSync(examplePath)) {
    return new Set();
  }
  const content = fs.readFileSync(examplePath, 'utf8');
  const documented = new Set();
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {continue;}
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (match) {
      documented.add(match[1]);
    }
  }
  return documented;
}

const rootDir = path.resolve(__dirname, '..');

test('env-example documents all source-referenced environment variables', () => {
  const sourceRefs = collectEnvReferences(path.join(rootDir, 'src'));
  const documented = readEnvExample(rootDir);

  const undocumented = sourceRefs.filter((ref) => !documented.has(ref));

  expect(undocumented).toHaveLength(0, [
    'The following environment variables are referenced in source code but',
    'not documented in .env.example:',
    ...undocumented.map((ref) => `  - ${ref}`),
    '',
    'Please add these variables to .env.example with a description and',
    'placeholder value where appropriate.',
  ].join('\n'));
});

test('env reads in src/config.js are documented in .env.example', () => {
  const configPath = path.join(rootDir, 'src', 'config.js');
  const source = readSource(configPath);

  const refs = new Set();
  for (const match of source.match(/env\.([A-Za-z_][A-Za-z0-9_]*)/g) || []) {
    refs.add(match.replace('env.', ''));
  }
  for (const match of source.match(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g) || []) {
    refs.add(match.replace('process.env.', ''));
  }
  refs.delete('NODE_ENV');
  refs.delete('PORT');

  const documented = readEnvExample(rootDir);
  const undocumented = [...refs].filter((ref) => !documented.has(ref)).sort();

  expect(undocumented).toEqual([]);
});

test('centralised environment variables are only read through src/config.js', () => {
  const offenders = [];
  let configRefs = 0;

  const configFullPath = path.join(rootDir, 'src', 'config.js');

  for (const { relative, fullPath } of listSourceFiles(path.join(rootDir, 'src'))) {
    const source = readSource(fullPath);
    const isConfig = fullPath === configFullPath;
    for (const name of CENTRALISED_ENV_VARS) {
      const processEnvPattern = new RegExp(`process\\.env\\.${name}\\b`);
      const envPattern = new RegExp(`\\benv\\.${name}\\b`);
      const quotedPattern = new RegExp(`['"]${name}['"]`);
      const readsIt = processEnvPattern.test(source) || envPattern.test(source)
        || (isConfig && quotedPattern.test(source));
      if (!readsIt) {continue;}
      if (isConfig) {
        configRefs++;
      } else {
        offenders.push(`${relative} reads ${name} outside src/config.js`);
      }
    }
  }

  expect(offenders).toEqual([]);
  // Every centralised variable must be referenced somewhere inside config.js
  // (boot-time validation and/or the runtime getters).
  expect(configRefs).toBe(CENTRALISED_ENV_VARS.length);
});

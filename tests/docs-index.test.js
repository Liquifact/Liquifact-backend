'use strict';

const fs = require('fs');
const path = require('path');

const DOCS_DIR = path.join(__dirname, '..', 'docs');
const INDEX_PATH = path.join(DOCS_DIR, 'README.md');

const LINK_PATTERN = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const EXTERNAL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Extracts relative, non-anchor Markdown link targets in document order.
 *
 * @param {string} markdown document text
 * @returns {string[]} raw relative link targets
 */
function extractRelativeLinks(markdown) {
  const links = [];
  let match;
  LINK_PATTERN.lastIndex = 0;
  while ((match = LINK_PATTERN.exec(markdown)) !== null) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) {
      target = target.slice(1, -1);
    }
    if (!target || target.startsWith('#') || EXTERNAL_SCHEME.test(target)) {
      continue;
    }
    links.push(target);
  }
  return links;
}

/**
 * Returns every relative link in the markdown whose path component does not
 * point at an existing file.
 *
 * @param {string} markdown document text
 * @returns {string[]} link targets that do not resolve
 */
function findBrokenLinks(markdown) {
  return extractRelativeLinks(markdown).filter((target) => {
    const withoutFragment = target.split('#')[0].split('?')[0];
    if (!withoutFragment) {
      return false;
    }
    const resolved = path.resolve(DOCS_DIR, decodeURIComponent(withoutFragment));
    return !fs.existsSync(resolved) || !fs.statSync(resolved).isFile();
  });
}

describe('docs/README.md index', () => {
  const index = fs.readFileSync(INDEX_PATH, 'utf8');

  test('every relative link resolves to an existing file', () => {
    expect(findBrokenLinks(index)).toEqual([]);
  });

  test('validator reports a broken link', () => {
    expect(findBrokenLinks('[missing](./this-file-does-not-exist.md)')).toEqual([
      './this-file-does-not-exist.md',
    ]);
    expect(findBrokenLinks('[external](https://example.com/nope.md)')).toEqual([]);
    expect(findBrokenLinks('[anchor](#section)')).toEqual([]);
  });

  test('links every remaining file in docs/', () => {
    const expected = fs.readdirSync(DOCS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== 'README.md')
      .map((entry) => entry.name)
      .sort();
    const linked = new Set(
      extractRelativeLinks(index)
        .map((target) => path.resolve(DOCS_DIR, decodeURIComponent(target.split('#')[0].split('?')[0])))
        .filter((resolved) => path.dirname(resolved) === DOCS_DIR)
        .map((resolved) => path.basename(resolved)),
    );
    expect([...linked].sort()).toEqual(expected);
  });

  test('groups pages under the expected subject areas', () => {
    for (const heading of [
      'API',
      'Invoices',
      'Escrow/Indexer',
      'Webhooks',
      'Audit/Security',
      'Config',
      'Ops/Runbooks',
    ]) {
      expect(index).toContain(`## ${heading}`);
    }
  });
});

describe('docs cleanup invariants', () => {
  test('no PR_DESCRIPTION files remain in docs/', () => {
    const leftovers = fs.readdirSync(DOCS_DIR).filter((name) => name.startsWith('PR_DESCRIPTION_'));
    expect(leftovers).toEqual([]);
  });

  test('invoice-states.md is merged into invoice-state.md', () => {
    expect(fs.existsSync(path.join(DOCS_DIR, 'invoice-states.md'))).toBe(false);
    const doc = fs.readFileSync(path.join(DOCS_DIR, 'invoice-state.md'), 'utf8');
    expect(doc).toContain('Status: planned');
    expect(doc).toContain('## 8. Implemented Invoice State Machine');
    expect(doc).toContain('src/domain/invoice-state.js');
    expect(doc).toContain('INVALID_STATE_TRANSITION');
  });

  test('planned pages carry a Status: planned marker', () => {
    const plannedPages = fs.readdirSync(DOCS_DIR)
      .filter((name) => name.endsWith('.md') && name !== 'README.md')
      .filter((name) => {
        const doc = fs.readFileSync(path.join(DOCS_DIR, name), 'utf8');
        return /^> \*\*Status: planned\*\*/m.test(doc);
      });
    expect(plannedPages.length).toBeGreaterThan(0);
    for (const name of ['kyc-webhooks.md', 'compliance.md', 'config.md', 'invoice-state.md']) {
      expect(plannedPages).toContain(name);
    }
  });

  test('root README links the docs index', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    expect(readme).toMatch(/\]\(\.?\/?docs\/README\.md\)/);
  });
});

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_B64 =
  'WyJhcHJhIiwiZmxlZXQiLCJmbGVldEFwaSIsImV4ZWN1dGVQcm9tcHQiLCJleGVjdXRlQ29tbWFuZCIsIm1lbWJlcl9uYW1lIiwiXFxiZG9lclxcYiIsIlxcYnJldmlld2VyXFxiIiwiZ3VhcmRyYWlscyIsImFnZW50LWtpdCJd';

test('root package.json declares workspaces and engines', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.deepEqual(pkg.workspaces, ['packages/*', 'examples/*']);
  assert.equal(pkg.engines.node, '>=22.13');
  assert.equal(
    pkg.scripts.test,
    'node --test --test-concurrency=1 "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"',
  );
  assert.equal(
    pkg.scripts['test:live'],
    'node --test "packages/*/test/**/*.live.test.mjs"',
  );
});

test('repo has no forbidden third-party product names', () => {
  const forbidden = JSON.parse(
    Buffer.from(process.env.PIPEOTTER_FORBIDDEN_B64 ?? DEFAULT_B64, 'base64').toString(),
  );
  const patterns = forbidden.map((source) => new RegExp(source, 'i'));
  const files = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' })
    .trim()
    .split('\n')
    .filter(Boolean);

  const hits = [];
  for (const rel of files) {
    if (rel.startsWith('docs/superpowers/')) continue;
    const abs = path.join(ROOT, rel);
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (isBinary(buf)) continue;
    const text = buf.toString('utf8');
    const lines = text.split(/\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of patterns) {
        if (pattern.test(lines[i])) {
          hits.push(`${rel}:${i + 1}`);
        }
      }
    }
  }

  assert.equal(
    hits.length,
    0,
    hits.length ? `forbidden names found:\n${hits.join('\n')}` : undefined,
  );
});

/** @param {Buffer} buf */
function isBinary(buf) {
  const limit = Math.min(buf.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}
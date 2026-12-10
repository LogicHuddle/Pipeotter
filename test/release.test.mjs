import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, cp, mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setVersion } from '../scripts/set-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['brain-claude-code', 'cli', 'create-agent', 'runtime', 'testing'];
const FILES = { 'brain-claude-code': ['src', 'hooks'], cli: ['bin', 'src'], 'create-agent': ['bin', 'src', 'template'], runtime: ['src'], testing: ['src'] };

const readJson = async (dir, rel) => JSON.parse(await readFile(path.join(dir, rel), 'utf8'));

async function checkAgreement(dir, expected) {
  const pkgs = [];
  for (const d of DIRS) pkgs.push(await readJson(dir, `packages/${d}/package.json`));
  const version = expected ?? pkgs[0].version;
  const manifests = [
    ...pkgs,
    await readJson(dir, 'packages/create-agent/template/package.json'),
    await readJson(dir, 'examples/hello-agent/package.json'),
  ];
  for (const p of pkgs) assert.equal(p.version, version, p.name);
  for (const m of manifests) {
    for (const field of ['dependencies', 'devDependencies']) {
      for (const [name, v] of Object.entries(m[field] ?? {})) {
        if (!name.startsWith('@logichuddle/') || v.includes('{{')) continue;
        assert.equal(v, version, `${m.name} ${field} ${name}`);
      }
    }
  }
  const create = await readFile(path.join(dir, 'packages/create-agent/bin/create.mjs'), 'utf8');
  assert.equal(create.match(/const VERSION = '([^']+)'/)[1], version);
  const docker = await readFile(path.join(dir, 'packages/create-agent/template/Dockerfile'), 'utf8');
  assert.equal(docker.match(/^FROM ghcr\.io\/logichuddle\/doot-base:(\S+)$/m)[1], version);
}

test('every package is Apache-2.0 and public on npm', async () => {
  for (const d of DIRS) {
    const p = await readJson(root, `packages/${d}/package.json`);
    assert.equal(p.license, 'Apache-2.0', d);
    assert.deepEqual(p.publishConfig, { access: 'public' }, d);
    assert.equal(p.repository.url, 'git+https://github.com/LogicHuddle/doot.git', d);
    assert.equal(p.repository.directory, `packages/${d}`, d);
    for (const f of FILES[d]) assert.ok(p.files.includes(f), `${d} files includes ${f}`);
  }
});

test('LICENSE is Apache-2.0 and NOTICE names LogicHuddle', async () => {
  const lic = await readFile(path.join(root, 'LICENSE'), 'utf8');
  assert.match(lic, /Apache License/);
  assert.match(lic, /Version 2\.0, January 2004/);
  assert.match(await readFile(path.join(root, 'NOTICE'), 'utf8'), /Copyright 2026 LogicHuddle/);
  for (const d of DIRS) {
    for (const f of ['LICENSE', 'NOTICE']) {
      const a = await readFile(path.join(root, f));
      const b = await readFile(path.join(root, 'packages', d, f));
      assert.ok(a.equals(b), `${d}/${f} matches root`);
    }
  }
});

test('versions agree everywhere', async () => {
  await checkAgreement(root);
});

test('setVersion rewrites every location', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'doot-ver-'));
  for (const d of DIRS) {
    await mkdir(path.join(tmp, 'packages', d), { recursive: true });
    await cp(path.join(root, 'packages', d, 'package.json'), path.join(tmp, 'packages', d, 'package.json'));
  }
  await mkdir(path.join(tmp, 'packages/create-agent/bin'), { recursive: true });
  await cp(path.join(root, 'packages/create-agent/bin/create.mjs'), path.join(tmp, 'packages/create-agent/bin/create.mjs'));
  await mkdir(path.join(tmp, 'packages/create-agent/template'), { recursive: true });
  for (const f of ['package.json', 'Dockerfile']) {
    await cp(path.join(root, 'packages/create-agent/template', f), path.join(tmp, 'packages/create-agent/template', f));
  }
  await mkdir(path.join(tmp, 'examples/hello-agent'), { recursive: true });
  await cp(path.join(root, 'examples/hello-agent/package.json'), path.join(tmp, 'examples/hello-agent/package.json'));

  const changed = await setVersion(tmp, '1.2.3');
  assert.ok(changed.length >= 8);
  await checkAgreement(tmp, '1.2.3');
  const tpl = await readJson(tmp, 'packages/create-agent/template/package.json');
  assert.equal(tpl.version, '{{version}}');
});

test('setVersion rejects bad versions', async () => {
  for (const v of ['v1', '1.2']) {
    await assert.rejects(setVersion(root, v), /invalid version/);
  }
});

test('ci runs on PRs and pushes to main', async () => {
  const ci = await readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /^name: CI$/m);
  assert.match(ci, /^ {2}test:$/m);
  assert.match(ci, /pull_request:\n\s+branches: \[main\]/);
  assert.match(ci, /push:\n\s+branches: \[main\]/);
  for (const s of [
    'node-version: 22',
    'npm ci',
    'npm test',
    'doot.mjs validate --dir examples/hello-agent',
    'bash scripts/ci-scaffold-check.sh',
    'bash docker/smoke.sh',
  ]) {
    assert.ok(ci.includes(s), `ci.yml missing: ${s}`);
  }
});

test('ci never references a Claude token', async () => {
  const ci = await readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(!ci.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.ok(!ci.includes('ANTHROPIC_API_KEY'));
});

test('README explains creating an agent', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  for (const s of ['Create your first agent', 'npm create @logichuddle/doot-agent', 'npx doot doctor', 'npx doot dev', 'Node 22', 'SAFETY.md']) {
    assert.ok(readme.includes(s), `README missing: ${s}`);
  }
});

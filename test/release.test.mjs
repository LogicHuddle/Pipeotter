import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, cp, mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOwnPackage, setVersion } from '../scripts/set-version.mjs';
import { checkTag } from '../scripts/check-tag.mjs';
import { STEP_ICONS } from '../packages/runtime/src/pipeline/page/icons.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['brain-claude-code', 'cli', 'create-agent', 'runtime', 'testing'];
const FILES = { 'brain-claude-code': ['src', 'hooks'], cli: ['bin', 'src'], 'create-agent': ['bin', 'src', 'template', 'template-project'], runtime: ['src'], testing: ['src'] };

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
        if (!isOwnPackage(name) || v.includes('{{')) continue;
        assert.equal(v, version, `${m.name} ${field} ${name}`);
      }
    }
  }
  const create = await readFile(path.join(dir, 'packages/create-agent/src/index.mjs'), 'utf8');
  assert.equal(create.match(/const VERSION = '([^']+)'/)[1], version);
  const docker = await readFile(path.join(dir, 'packages/create-agent/template/Dockerfile'), 'utf8');
  assert.equal(docker.match(/^FROM ghcr\.io\/logichuddle\/pipeotter-base:(\S+)$/m)[1], version);
}

test('every package is Apache-2.0 and public on npm', async () => {
  for (const d of DIRS) {
    const p = await readJson(root, `packages/${d}/package.json`);
    assert.equal(p.license, 'Apache-2.0', d);
    assert.deepEqual(p.publishConfig, { access: 'public' }, d);
    assert.equal(p.repository.url, 'git+https://github.com/LogicHuddle/Pipeotter.git', d);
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

test('every package asks for Node 22.13', async () => {
  for (const dir of [...DIRS.map((d) => `packages/${d}`), 'examples/hello-agent', 'packages/create-agent/template', 'packages/create-agent/template-project']) {
    assert.deepEqual((await readJson(root, `${dir}/package.json`)).engines, { node: '>=22.13' }, dir);
  }
  // create-pipeotter has no dependencies, so it carries its own copy of the check.
  const [a, b] = await Promise.all(['cli', 'create-agent'].map((d) => readFile(path.join(root, 'packages', d, 'src/node-version.mjs'), 'utf8')));
  assert.equal(a, b);
});

test('versions agree everywhere', async () => {
  await checkAgreement(root);
});

test('setVersion rewrites every location', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'pipeotter-ver-'));
  for (const d of DIRS) {
    await mkdir(path.join(tmp, 'packages', d), { recursive: true });
    await cp(path.join(root, 'packages', d, 'package.json'), path.join(tmp, 'packages', d, 'package.json'));
  }
  await mkdir(path.join(tmp, 'packages/create-agent/src'), { recursive: true });
  await cp(path.join(root, 'packages/create-agent/src/index.mjs'), path.join(tmp, 'packages/create-agent/src/index.mjs'));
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

test('tests run on PRs, on main, and before a release', async () => {
  const y = await readFile(path.join(root, '.github/workflows/test.yml'), 'utf8');
  assert.match(y, /^name: Tests$/m);
  assert.match(y, /pull_request:\n\s+branches: \[main\]/);
  assert.match(y, /push:\n\s+branches: \[main\]/);
  assert.match(y, /^ {2}workflow_call:$/m);
  for (const s of [
    'node-version: 22',
    'npm ci',
    'npm test',
    'pipeotter.mjs validate --dir examples/hello-agent',
    'bash scripts/ci-scaffold-check.sh',
    'node scripts/local-agent.mjs create packed-project --dir',
    'node scripts/local-agent.mjs create packed-agent --agent --dir',
    'test -d "$RUNNER_TEMP/packed-project/pipelines"',
    'test -f "$RUNNER_TEMP/packed-agent/AGENT.md"',
    'bash docker/smoke.sh',
  ]) {
    assert.ok(y.includes(s), `test.yml missing: ${s}`);
  }
});

test('workflows never use a Claude or npm token', async () => {
  for (const f of ['test.yml', 'release.yml']) {
    const y = await readFile(path.join(root, '.github/workflows', f), 'utf8');
    for (const t of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'NPM_TOKEN']) {
      assert.ok(!y.includes(t), `${f} uses ${t}`);
    }
  }
});

test('README leads from nothing to a pipeline, then to a single agent', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  for (const s of ['Node 22.13', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'SAFETY.md', 'bench.keepDays', 'preapprove']) {
    assert.ok(readme.includes(s), `README missing: ${s}`);
  }
  let from = 0;
  for (const s of [
    '## Create your first pipeline',
    'not on npm yet',
    'git clone https://github.com/LogicHuddle/Pipeotter.git',
    'npm install',
    'node scripts/local-agent.mjs create my-project --dir ..',
    'cd ../my-project',
    'npx pipeotter doctor',
    'npx pipeotter dev',
    '## Create a single agent',
    'node scripts/local-agent.mjs create my-agent --agent --dir ..',
    '## Later: with npm',
    'do not work yet',
    'npm install -g pipeotter',
    'pipeotter create my-project',
    'pipeotter dev',
    'pipeotter create my-agent --agent',
    'npx pipeotter create my-project',
  ]) {
    const at = readme.indexOf(s, from);
    assert.notEqual(at, -1, `README missing, or out of order: ${s}`);
    from = at + s.length;
  }
});

test('README shows the pipeline file a new project really gets', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  const file = 'packages/create-agent/template-project/pipelines/reel-script.yaml';
  assert.ok(readme.includes(`\`\`\`yaml\n${await readFile(path.join(root, file), 'utf8')}\`\`\``));
});

test('README lists the icons a step may use', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  const line = readme.split('\n').find((text) => text.startsWith('`icon` is one of'));
  assert.deepEqual([...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]).slice(1), STEP_ICONS);
});

test('checkTag accepts the matching tag', async () => {
  const v = (await readJson(root, 'packages/runtime/package.json')).version;
  assert.deepEqual(await checkTag(root, `v${v}`), { ok: true, version: v });
});

test('checkTag rejects a mismatch naming the package', async () => {
  const r = await checkTag(root, 'v99.0.0');
  assert.equal(r.ok, false);
  assert.match(r.message, /^tag v99\.0\.0 does not match @pipeotter\/runtime version /);
});

test('checkTag rejects tags without v', async () => {
  const r = await checkTag(root, '1.2.3');
  assert.deepEqual(r, { ok: false, message: 'tag "1.2.3" must look like v<x.y.z>' });
});

test('release publishes only after the checks and tests pass', async () => {
  const y = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.match(y, /^on:\n(?: +#.*\n)* {2}release:\n {4}types: \[released\]$/m);
  assert.match(y, /^ {2}test:\n.*\n {4}needs: check\n {4}uses: \.\/\.github\/workflows\/test\.yml$/m);
  assert.match(y, /^ {2}publish-npm:\n.*\n {4}needs: \[check, test\]$/m);
  assert.match(y, /^ {2}publish-image:\n.*\n {4}needs: \[check, publish-npm\]$/m);
  assert.ok(y.includes('node scripts/check-tag.mjs "$GITHUB_REF_NAME"'));
  assert.ok(y.includes('merge-base --is-ancestor HEAD origin/main'));
  assert.ok(y.includes('id-token: write'));
  assert.ok(y.includes('packages: write'));
  assert.ok(y.includes('ghcr.io/logichuddle/pipeotter-base:${{ needs.check.outputs.version }}'));
});

test('release publishes every package, dependencies first', async () => {
  const y = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const order = y.match(/^ +for name in (.+); do$/m)[1].split(' ');
  const pkgs = await Promise.all(DIRS.map((d) => readJson(root, `packages/${d}/package.json`)));
  assert.deepEqual([...order].sort(), pkgs.map((p) => p.name).sort());
  for (const p of pkgs) {
    for (const dep of Object.keys(p.dependencies ?? {}).filter(isOwnPackage)) {
      assert.ok(order.indexOf(dep) < order.indexOf(p.name), `${dep} is published before ${p.name}`);
    }
  }
});

test('base image carries source and license labels', async () => {
  const d = await readFile(path.join(root, 'docker/Dockerfile.base'), 'utf8');
  assert.ok(d.includes('org.opencontainers.image.source="https://github.com/LogicHuddle/Pipeotter"'));
  assert.ok(d.includes('org.opencontainers.image.licenses="Apache-2.0"'));
});

test('the first publish by hand has the same order as the release', async () => {
  const y = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const doc = await readFile(path.join(root, 'docs/releasing.md'), 'utf8');
  const byHand = doc.match(/npm publish --access public([^`]+)```/)[1].match(/(?<=-w )\S+/g);
  assert.deepEqual(byHand, y.match(/^ +for name in (.+); do$/m)[1].split(' '));
});

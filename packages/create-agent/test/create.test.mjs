import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent, validateAgent } from '@logichuddle/doot-runtime/internal';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '../..');
const bin = path.join(pkgDir, 'bin', 'create.mjs');

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function runCreate(cwd, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    /** @type {boolean} */
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 15_000);
    /**
     * @param {{ code: number | null, stdout: string, stderr: string }} result
     */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin?.end();
    child.on('error', (err) => {
      finish({ code: null, stdout, stderr: stderr + String(err) });
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr });
    });
  });
}

/**
 * @param {import('node:test').TestContext} t
 */
async function tempParent(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-create-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * @param {string} dir
 */
async function linkModules(dir) {
  await fs.symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
}

/**
 * @param {string} name
 */
function createdMessage(name) {
  return `Created ${name}.
Next:
  cd ${name}
  npm install
  npx doot doctor
  npx doot dev
`;
}

test('creates a project that passes validateAgent', async (t) => {
  const parent = await tempParent(t);
  const name = 'sample-agent';
  await fs.mkdir(path.join(parent, name));

  const result = await runCreate(parent, [name]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, createdMessage(name));

  const dir = path.join(parent, name);
  await linkModules(dir);
  const agent = await loadAgent(dir);
  const validation = validateAgent(agent);
  assert.equal(validation.ok, true, validation.problems.join('\n'));
  assert.equal(agent.meta.name, name);
});

test('substitutes name in AGENT.md and package.json', async (t) => {
  const parent = await tempParent(t);
  const name = 'notes-bot';
  const result = await runCreate(parent, [name]);
  assert.equal(result.code, 0, result.stderr);

  const dir = path.join(parent, name);
  const agentMd = await fs.readFile(path.join(dir, 'AGENT.md'), 'utf8');
  const pkg = JSON.parse(
    await fs.readFile(path.join(dir, 'package.json'), 'utf8'),
  );

  assert.match(agentMd, new RegExp(`^name: ${name}$`, 'm'));
  assert.equal(agentMd.includes('{{name}}'), false);
  assert.equal(agentMd.includes('{{version}}'), false);
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, '0.1.0');
  assert.equal(JSON.stringify(pkg).includes('{{name}}'), false);
  assert.equal(JSON.stringify(pkg).includes('{{version}}'), false);
  assert.equal(pkg.dependencies['@logichuddle/doot-runtime'], '0.1.0');
  assert.equal(pkg.dependencies['@logichuddle/doot-brain-claude-code'], '0.1.0');
  assert.equal(pkg.dependencies['@logichuddle/doot-cli'], '0.1.0');
  assert.equal(pkg.devDependencies['@logichuddle/doot-testing'], '0.1.0');
  assert.equal(pkg.scripts.dev, 'doot dev');
  assert.equal(pkg.scripts.start, 'doot start');
  assert.equal(pkg.scripts.validate, 'doot validate');
  assert.equal(pkg.scripts.trial, 'doot trial');
});

test('refuses non-empty dir', async (t) => {
  const parent = await tempParent(t);
  const name = 'taken-agent';
  const dir = path.join(parent, name);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'keep.txt'), 'stay');

  const result = await runCreate(parent, [name]);
  assert.notEqual(result.code, 0);
  assert.equal(result.stderr.includes('Cannot find module'), false, result.stderr);
  assert.match(result.stderr, /not empty|refuses/i);
  const entries = await fs.readdir(dir);
  assert.deepEqual(entries, ['keep.txt']);
  await assert.rejects(fs.stat(path.join(dir, 'AGENT.md')));
});

test('rejects invalid name', async (t) => {
  const parent = await tempParent(t);
  for (const name of ['Bad_Name', '1agent', 'has space', '../escape']) {
    const result = await runCreate(parent, [name]);
    assert.notEqual(result.code, 0, result.stderr);
    assert.equal(result.stderr.includes('Cannot find module'), false, result.stderr);
    assert.match(result.stderr, /invalid name/i);
  }
  const entries = await fs.readdir(parent);
  assert.deepEqual(entries, []);
});

test('.gitignore present and contains bench/', async (t) => {
  const parent = await tempParent(t);
  const name = 'ignored-agent';
  const result = await runCreate(parent, [name]);
  assert.equal(result.code, 0, result.stderr);

  const gitignore = await fs.readFile(
    path.join(parent, name, '.gitignore'),
    'utf8',
  );
  assert.match(gitignore, /bench\//);
  await assert.rejects(
    fs.stat(path.join(parent, name, 'gitignore')),
  );
});

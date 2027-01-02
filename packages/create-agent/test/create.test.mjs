import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent, loadProject, validateAgent } from '@pipeotter/runtime/internal';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '../..');
const bin = path.join(pkgDir, 'bin', 'create.mjs');
/** The models that each new agent is written with. */
const OPUS = { maker: 'claude-code/opus', checker: 'claude-code/opus', fast: 'claude-code/haiku' };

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-create-'));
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
  npx pipeotter doctor
  npx pipeotter dev
`;
}

test('--agent creates an agent that passes validateAgent', async (t) => {
  const parent = await tempParent(t);
  const name = 'sample-agent';
  await fs.mkdir(path.join(parent, name));

  const result = await runCreate(parent, [name, '--agent']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, createdMessage(name));

  const dir = path.join(parent, name);
  await linkModules(dir);
  const agent = await loadAgent(dir);
  const validation = validateAgent(agent);
  assert.equal(validation.ok, true, validation.problems.join('\n'));
  assert.equal(agent.meta.name, name);
  assert.deepEqual(agent.meta.brains, OPUS);
});

test('substitutes name in AGENT.md and package.json', async (t) => {
  const parent = await tempParent(t);
  const name = 'notes-bot';
  const result = await runCreate(parent, [name, '--agent']);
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
  assert.equal(pkg.dependencies['@pipeotter/runtime'], '0.1.0');
  assert.equal(pkg.dependencies['@pipeotter/brain-claude-code'], '0.1.0');
  assert.equal(pkg.dependencies['pipeotter'], '0.1.0');
  assert.equal(pkg.devDependencies['@pipeotter/testing'], '0.1.0');
  assert.equal(pkg.scripts.dev, 'pipeotter dev');
  assert.equal(pkg.scripts.start, 'pipeotter start');
  assert.equal(pkg.scripts.validate, 'pipeotter validate');
  assert.equal(pkg.scripts.trial, 'pipeotter trial');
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
  const result = await runCreate(parent, [name, '--agent']);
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

test('creates a pipeline project by default', async (t) => {
  const parent = await tempParent(t);
  const name = 'my-project';
  const result = await runCreate(parent, [name]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, createdMessage(name));

  const dir = path.join(parent, name);
  await linkModules(dir);
  const project = await loadProject(dir, { env: {} });
  assert.deepEqual(project.problems, []);
  assert.deepEqual(project.warnings, []);
  assert.equal(project.name, name);
  for (const agent of project.agents.values()) assert.deepEqual(agent.meta.brains, OPUS);
  // The example in the design of pipelines.
  assert.deepEqual([...project.pipelines.values()], [{
    name: 'reel-script',
    description: 'Turns a topic into a finished reel script',
    input: { topic: 'What the reel is about' },
    steps: [
      {
        id: 'research',
        agent: 'researcher',
        kind: 'ask',
        name: null,
        input: 'Find five surprising facts about {{input.topic}}',
        files: [],
      },
      {
        id: 'script',
        agent: 'writer',
        kind: 'ask',
        name: null,
        input: 'Write a 30-second reel script from these facts: {{steps.research.output}}',
        files: [],
      },
    ],
    output: '{{steps.script.output}}',
    allow: [],
    schedule: [],
  }]);
  assert.deepEqual([...project.agents.keys()], ['researcher', 'writer']);
  for (const [folder, agent] of project.agents) {
    assert.equal(agent.meta.name, folder);
    assert.equal(agent.tools.size, 0, `${folder} starts without tools`);
  }
});

test('a project gets its name, the current version and a .gitignore', async (t) => {
  const parent = await tempParent(t);
  const name = 'video-ideas';
  const result = await runCreate(parent, [name]);
  assert.equal(result.code, 0, result.stderr);

  const dir = path.join(parent, name);
  const { version } = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.deepEqual(pkg.dependencies, {
    '@pipeotter/runtime': version,
    '@pipeotter/brain-claude-code': version,
    pipeotter: version,
  });
  assert.deepEqual(pkg.devDependencies, { '@pipeotter/testing': version });

  const ignored = await fs.readFile(path.join(dir, '.gitignore'), 'utf8');
  assert.deepEqual(ignored.trim().split('\n'), ['node_modules/', 'data/', '.env']);
  assert.match(await fs.readFile(path.join(dir, 'README.md'), 'utf8'), /^# video-ideas$/m);
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8');
    assert.doesNotMatch(text, /\{\{(name|version)\}\}/, entry.name);
  }
});

test('--agent may come before the name', async (t) => {
  const parent = await tempParent(t);
  const result = await runCreate(parent, ['--agent', 'early-flag']);
  assert.equal(result.code, 0, result.stderr);
  await fs.stat(path.join(parent, 'early-flag', 'AGENT.md'));
});

test('refuses unknown options and extra names, and creates nothing', async (t) => {
  const parent = await tempParent(t);
  for (const [args, message] of [
    [['my-project', '--agnet'], 'unknown option: --agnet'],
    [['-x', 'my-project'], 'unknown option: -x'],
    [['my-project', 'another'], 'unexpected argument: another'],
  ]) {
    const result = await runCreate(parent, args);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${message}\n`);
  }
  assert.deepEqual(await fs.readdir(parent), []);
});

test('on an older node it prints one line and creates nothing', async (t) => {
  const parent = await tempParent(t);
  const old = "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.12.0' } });";
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(old)}`, bin, 'my-project'],
    { cwd: parent, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Pipeotter needs Node 22.13 or newer. You have 22.12.0.\n');
  assert.deepEqual(await fs.readdir(parent), []);
});

test('the packed package contains both templates', () => {
  const json = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: pkgDir, encoding: 'utf8' });
  const files = JSON.parse(json)[0].files.map((file) => file.path);
  for (const file of [
    'src/node-version.mjs',
    'template/AGENT.md',
    'template/gitignore',
    'template-project/README.md',
    'template-project/agents/researcher/AGENT.md',
    'template-project/agents/writer/AGENT.md',
    'template-project/gitignore',
    'template-project/package.json',
    'template-project/pipelines/reel-script.yaml',
  ]) {
    assert.ok(files.includes(file), `missing ${file}`);
  }
});

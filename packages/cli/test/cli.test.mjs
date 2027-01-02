import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeProblem } from '../src/node-version.mjs';

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(cliDir, '../..');
const bin = path.join(cliDir, 'bin', 'pipeotter.mjs');
const exampleDir = path.join(repoRoot, 'examples', 'hello-agent');
const scriptPath = path.join(exampleDir, 'test', 'mock-script.json');

// No flags: an older Node would stop at one it does not know, before it can say what is wrong.
const SHEBANG = '#!/usr/bin/env node';

/** Makes the child take itself for an older Node. */
const OLD_NODE = `data:text/javascript,${encodeURIComponent(
  "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.12.0' } });",
)}`;
const TOO_OLD = 'Pipeotter needs Node 22.13 or newer. You have 22.12.0.\n';

/**
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 */
function runCli(args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: opts.cwd ?? repoRoot,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    /** @type {boolean} */
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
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
async function copyHello(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-cli-'));
  await fs.cp(exampleDir, dir, {
    recursive: true,
    filter: (src) => path.basename(src) !== 'node_modules',
  });
  await fs.symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * @param {string} dir
 */
async function noteFiles(dir) {
  const jobs = path.join(dir, 'bench', 'jobs');
  /** @type {string[]} */
  const notes = [];
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fs.readdir(jobs, { withFileTypes: true });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return notes;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(jobs, entry.name, 'note.txt');
    try {
      notes.push(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    }
  }
  return notes;
}

test('the bin passes no flags to node', async () => {
  let text = '';
  try {
    text = await fs.readFile(bin, 'utf8');
  } catch (err) {
    text = err instanceof Error ? err.message : String(err);
  }
  assert.equal(text.split('\n')[0], SHEBANG);
});

test('the bin hides experimental warnings and no others', async (t) => {
  const quiet = await runCli(['validate', '--dir', exampleDir]);
  assert.equal(quiet.code, 0);
  assert.equal(quiet.stderr, '');

  const dir = await copyHello(t);
  await fs.appendFile(path.join(dir, 'agent.config.mjs'), "\nprocess.emitWarning('look here');\n");
  const warned = await runCli(['validate', '--dir', dir]);
  assert.match(warned.stderr, /Warning: look here/);
});

test('node must be 22.13 or newer', () => {
  for (const version of ['22.13.0', '22.13.1', '22.20.0', '23.4.0', '24.0.0', '100.1.0']) {
    assert.equal(nodeProblem(version), null, version);
  }
  for (const version of ['22.12.0', '22.9.0', '22.2.13', '18.20.4', '4.99.0']) {
    assert.equal(nodeProblem(version), `Pipeotter needs Node 22.13 or newer. You have ${version}.`);
  }
  // These have `node:sqlite` only behind a flag.
  for (const version of ['23.0.0', '23.3.0']) {
    assert.equal(
      nodeProblem(version),
      `Pipeotter needs Node 22.13 or newer (not 23.0 to 23.3). You have ${version}.`,
    );
  }
});

test('on an older node the bin prints one line and does nothing else', () => {
  const result = spawnSync(process.execPath, ['--import', OLD_NODE, bin, 'validate', '--dir', exampleDir], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, TOO_OLD);
});

test('cli package depends on commander ^14', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(cliDir, 'package.json'), 'utf8'));
  const range = pkg.dependencies?.commander;
  assert.equal(typeof range, 'string', 'commander dependency missing');
  assert.match(range, /^\^14/);
});

test('validate exits 0 on hello-agent, 1 on broken with problem text', async (t) => {
  const ok = await runCli(['validate', '--dir', exampleDir]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(
    ok.stdout.trim(),
    '✓ hello-agent is valid (2 tools, 1 skills, 1 workflows)',
  );

  const broken = await copyHello(t);
  await fs.writeFile(
    path.join(broken, 'AGENT.md'),
    `---
format: 2
name: hello-agent
brains:
  maker: claude-code/sonnet
  checker: claude-code/opus
  fast: claude-code/haiku
---
# Who you are
Broken format.
`,
  );
  const bad = await runCli(['validate', '--dir', broken]);
  assert.equal(bad.code, 1, bad.stderr);
  assert.match(bad.stdout, /✗ hello-agent has problems:/);
  assert.match(bad.stdout, /AGENT\.md format 2 not supported \(expected 1\)/);
});

test('validate prints warnings after the result line and keeps exit 0', async (t) => {
  const dir = await copyHello(t);
  await fs.writeFile(
    path.join(dir, 'agent.config.mjs'),
    `import { defineConfig } from '@pipeotter/runtime';
export default defineConfig({
  port: 0,
  schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', input: { topic: 'tea' } }],
});
`,
  );
  const result = await runCli(['validate', '--dir', dir]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    '✓ hello-agent is valid (2 tools, 1 skills, 1 workflows)',
    '! workflow "note-day" is scheduled without pre-approval; irreversible steps will wait for sign-off',
  ]);
});

test('new tool creates a file that validates', async (t) => {
  const dir = await copyHello(t);
  const created = await runCli(['new', 'tool', 'ping', '--dir', dir]);
  assert.equal(created.code, 0, created.stderr);
  const file = path.join(dir, 'tools', 'ping', 'tool.mjs');
  const text = await fs.readFile(file, 'utf8');
  assert.match(text, /reversible:\s*false/);
  assert.match(text, /sign-off/);

  const validated = await runCli(['validate', '--dir', dir]);
  assert.equal(validated.code, 0, validated.stderr);
  assert.equal(
    validated.stdout.trim(),
    '✓ hello-agent is valid (3 tools, 1 skills, 1 workflows)',
  );
});

test('run note-day --yes writes note and prints title', async (t) => {
  const dir = await copyHello(t);
  await fs.writeFile(
    path.join(dir, 'agent.config.mjs'),
    `import { defineConfig } from '@pipeotter/runtime';
export default defineConfig({ port: 0 });
`,
  );
  const input = path.join(dir, 'input.json');
  await fs.writeFile(input, JSON.stringify({ topic: 'tea' }));

  const result = await runCli(
    ['run', 'note-day', '--yes', '--input', input, '--dir', dir],
    {
      env: { ...process.env, PIPEOTTER_MOCK_BRAIN: scriptPath, PIPEOTTER_LOG: 'error' },
      timeoutMs: 30_000,
    },
  );

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { title: 'Tea' });
  assert.deepEqual(await noteFiles(dir), ['Tea\n\ntea']);
});

test('run without --yes in non-TTY denies and exits 1', async (t) => {
  const dir = await copyHello(t);
  await fs.writeFile(
    path.join(dir, 'agent.config.mjs'),
    `import { defineConfig } from '@pipeotter/runtime';
export default defineConfig({ port: 0 });
`,
  );
  const input = path.join(dir, 'input.json');
  await fs.writeFile(input, JSON.stringify({ topic: 'tea' }));

  const result = await runCli(
    ['run', 'note-day', '--input', input, '--dir', dir],
    {
      env: { ...process.env, PIPEOTTER_MOCK_BRAIN: scriptPath, PIPEOTTER_LOG: 'error' },
      timeoutMs: 30_000,
    },
  );

  assert.equal(result.code, 1, result.stderr);
  assert.deepEqual(await noteFiles(dir), []);
  assert.match(result.stderr, /signoff_denied/);
});

test('doctor reports missing token', async () => {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  const result = await runCli(['doctor', '--dir', exampleDir], { env });
  assert.equal(result.code, 1, result.stderr);
  assert.match(
    result.stdout,
    /✗ CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set/,
  );
  assert.match(result.stdout, /✓ Node /);
});

test('skill install --no-convert lists scripts', async (t) => {
  const dir = await copyHello(t);
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-skill-src-'));
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(source, 'scripts'), { recursive: true });
  await fs.writeFile(
    path.join(source, 'SKILL.md'),
    `---
name: helper
description: A helper skill with a script.
---
Use the script when asked to ping.
`,
  );
  await fs.writeFile(path.join(source, 'scripts', 'ping.py'), 'print("hi")\n');

  const result = await runCli(
    ['skill', 'install', source, '--no-convert', '--dir', dir],
  );
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /scripts\/ping\.py/);
  const installed = await fs.readFile(
    path.join(dir, 'skills', 'helper', 'scripts', 'ping.py'),
    'utf8',
  );
  assert.equal(installed, 'print("hi")\n');
  await assert.rejects(
    fs.access(path.join(dir, 'tools', 'helper-ping')),
    (err) => /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT',
  );
});

/**
 * Run `note-day --yes` once so the agent has a job run in bench/pipeotter.db.
 * @param {import('node:test').TestContext} t
 */
async function helloWithRun(t) {
  const dir = await copyHello(t);
  await fs.rm(path.join(dir, 'bench'), { recursive: true, force: true });
  await fs.writeFile(
    path.join(dir, 'agent.config.mjs'),
    `import { defineConfig } from '@pipeotter/runtime';
export default defineConfig({ port: 0 });
`,
  );
  const input = path.join(dir, 'input.json');
  await fs.writeFile(input, JSON.stringify({ topic: 'tea' }));
  const ran = await runCli(
    ['run', 'note-day', '--yes', '--input', input, '--dir', dir],
    {
      env: { ...process.env, PIPEOTTER_MOCK_BRAIN: scriptPath, PIPEOTTER_LOG: 'error' },
      timeoutMs: 30_000,
    },
  );
  assert.equal(ran.code, 0, ran.stderr);
  return dir;
}

/**
 * @param {string} dir
 * @returns {Promise<string>}
 */
async function lastRunId(dir) {
  const { openStore, readRuns } = await import('@pipeotter/runtime/internal');
  const store = openStore(path.join(dir, 'bench', 'pipeotter.db'));
  try {
    return readRuns(store).list({ limit: 1 })[0].id;
  } finally {
    store.close();
  }
}

test('runs lists runs with a total line', async (t) => {
  const dir = await helloWithRun(t);
  const result = await runCli(['runs', '--dir', dir]);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2, result.stdout);
  assert.match(lines[0], /^\d\d:\d\d:\d\d done    note-day     \$\d+\.\d{4} jobs\/\S+$/);
  assert.match(lines[1], /^total  1 runs  \$\d+\.\d{4}$/);
});

test('runs --jobs hides chat runs', async (t) => {
  const dir = await helloWithRun(t);
  const { openStore } = await import('@pipeotter/runtime/internal');
  const store = openStore(path.join(dir, 'bench', 'pipeotter.db'));
  const now = new Date().toISOString();
  store.db.prepare(
    `INSERT INTO runs (id, seq, kind, name, input, chat_id, source, status, created_at, updated_at)
     VALUES ('chat-run', 99, 'auto', NULL, '{"text":"hi there"}', 'c1', 'chat', 'done', ?, ?)`,
  ).run(now, now);
  store.close();

  const all = await runCli(['runs', '--dir', dir]);
  assert.match(all.stdout, /chats\/c1/);
  assert.match(all.stdout, /total  2 runs/);
  const jobs = await runCli(['runs', '--jobs', '--dir', dir]);
  assert.equal(jobs.code, 0, jobs.stderr);
  assert.doesNotMatch(jobs.stdout, /chats\/c1/);
  assert.match(jobs.stdout, /total  1 runs/);
  const limited = await runCli(['runs', '--limit', '1', '--dir', dir]);
  assert.match(limited.stdout, /total  1 runs/);
});

test('runs <id> shows output and steps', async (t) => {
  const dir = await helloWithRun(t);
  const id = await lastRunId(dir);
  const result = await runCli(['runs', id, '--dir', dir]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /status +done/);
  assert.match(result.stdout, /source +cli/);
  assert.match(result.stdout, /usage +\$/);
  assert.match(result.stdout, new RegExp(`folder +jobs/${id} \\(exists\\)`));
  assert.match(result.stdout, /"title": "Tea"/);
  assert.match(result.stdout, /^tool_call /m);
  assert.doesNotMatch(result.stdout, /^thinking/m);
});

test('runs: unknown id and missing database exit 1', async (t) => {
  const dir = await helloWithRun(t);
  const unknown = await runCli(['runs', 'nope', '--dir', dir]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout.trim(), '✗ unknown run nope');

  const fresh = await copyHello(t);
  await fs.rm(path.join(fresh, 'bench'), { recursive: true, force: true });
  const missing = await runCli(['runs', '--dir', fresh]);
  assert.equal(missing.code, 1);
  assert.equal(
    missing.stdout.trim(),
    `✗ no runs yet (${path.join(fresh, 'bench', 'pipeotter.db')} not found)`,
  );
  await assert.rejects(fs.stat(path.join(fresh, 'bench', 'pipeotter.db')));
});

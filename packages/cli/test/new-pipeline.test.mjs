import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from '@pipeotter/testing';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const bin = path.join(repoRoot, 'packages', 'cli', 'bin', 'pipeotter.mjs');
const GUIDE = path.join(repoRoot, 'packages', 'cli', 'src', 'guide', 'new-pipeline.md');

/** Makes the child take its piped stdin and stdout for a terminal. */
const TERMINAL = `data:text/javascript,${encodeURIComponent(
  'process.stdin.isTTY = process.stdout.isTTY = true;',
)}`;

/**
 * Stands in for `claude`. It notes how it was started, then does what the test asks:
 * waits for a file, writes files, and ends with an exit code.
 */
const CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { record, go, write = {}, exit = 0 } = JSON.parse(process.env.CLAUDE_STAND_IN);
fs.writeFileSync(record + '.part', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
fs.renameSync(record + '.part', record);
const end = () => {
  for (const [file, text] of Object.entries(write)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  process.exit(exit);
};
if (!go) end();
const started = Date.now();
if (go) setInterval(() => {
  // Gives up in the end, so that a failed test leaves nothing running.
  if (fs.existsSync(go) || Date.now() - started > 20_000) end();
}, 20);
`;

const PIPELINE = `name: shorts
steps:
  - id: one
    agent: writer
    ask: Write something.
`;

const INSTALL =
  'Claude Code is not installed. Install it with: npm install -g @anthropic-ai/claude-code. ' +
  'For an example file to edit: pipeotter new pipeline <name> --blank';
const NEEDS_TERMINAL =
  'creating a pipeline with Claude needs a terminal. ' +
  'For an example file to edit: pipeotter new pipeline <name> --blank';

async function put(dir, rel, text) {
  const file = path.join(dir, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

/** A project in a folder with a space in its name. */
async function project() {
  const dir = path.join(await tempDir(), 'my project');
  await fs.mkdir(path.join(dir, 'pipelines'), { recursive: true });
  await fs.symlink(path.join(repoRoot, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  await put(dir, 'package.json', '{ "name": "my-project" }');
  await put(dir, 'agents/writer/AGENT.md', '---\nformat: 1\nname: writer\n---\nYou write.\n');
  return dir;
}

/**
 * Start the CLI with the stand-in as its `claude`.
 * @param {import('node:test').TestContext} t
 * @param {string[]} args
 * @param {{ terminal?: boolean, claude?: boolean, does?: Record<string, unknown> }} [options]
 */
async function launch(t, args, { terminal = true, claude = true, does = {} } = {}) {
  const bins = await tempDir();
  if (claude) await fs.writeFile(path.join(bins, 'claude'), CLAUDE, { mode: 0o755 });
  const record = path.join(bins, 'record.json');
  const env = {
    ...process.env,
    // Without the stand-in there is nothing else to search, so a real `claude` is never found.
    PATH: claude ? `${bins}${path.delimiter}${process.env.PATH}` : bins,
    CLAUDE_STAND_IN: JSON.stringify({ record, ...does }),
  };
  delete env.NODE_TEST_CONTEXT;
  const node = terminal ? ['--import', TERMINAL, bin, ...args] : [bin, ...args];
  const child = spawn(process.execPath, node, { cwd: repoRoot, env });
  const out = { stdout: '', stderr: '', code: null, signal: null };
  for (const name of /** @type {const} */ (['stdout', 'stderr'])) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => {
      out[name] += chunk;
    });
  }
  child.stdin.end();
  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve(Object.assign(out, { code, signal })));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  closed.then(() => clearTimeout(timer));
  t.after(() => child.kill('SIGKILL'));

  /** How the stand-in was started, or null if it was not. */
  const started = async () =>
    existsSync(record) ? JSON.parse(await fs.readFile(record, 'utf8')) : null;
  /** Wait until the stand-in runs. */
  const opened = async () => {
    const deadline = Date.now() + 15_000;
    while (!existsSync(record)) {
      assert.ok(Date.now() < deadline, `claude was not started:\n${out.stdout}${out.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { child, closed, started, opened };
}

/** `new pipeline ...` in the project, to its end. */
async function newPipeline(t, dir, args = [], options) {
  const running = await launch(t, ['new', 'pipeline', ...args, '--dir', dir], options);
  return { ...(await running.closed), claude: await running.started() };
}

describe('new pipeline with Claude', { skip: process.platform === 'win32' }, () => {
  test('opens Claude in the project with the guide', async (t) => {
    const dir = await project();
    const result = await newPipeline(t, dir);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.claude, {
      args: ['--append-system-prompt-file', GUIDE, 'Help me create a new pipeline.'],
      cwd: await fs.realpath(dir),
    });
    assert.ok(existsSync(GUIDE));
  });

  test('passes on a chosen name', async (t) => {
    const result = await newPipeline(t, await project(), ['shorts']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.claude.args.at(-1), 'Help me create a new pipeline called "shorts".');
  });

  test('says what was made', async (t) => {
    const write = { 'pipelines/shorts.yaml': PIPELINE };
    const result = await newPipeline(t, await project(), [], { does: { write } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout,
      '✓ my-project is valid (1 agents, 1 pipelines)\n' +
        'New pipeline: shorts\nTo run it, open the page with: pipeotter dev\n',
    );
  });

  test('names several new pipelines, and not the ones there were', async (t) => {
    const dir = await project();
    await put(dir, 'pipelines/old.yaml', PIPELINE.replace('shorts', 'old'));
    const write = {
      'pipelines/shorts.yaml': PIPELINE,
      'pipelines/news.yml': PIPELINE.replace('shorts', 'news'),
    };
    const result = await newPipeline(t, dir, [], { does: { write } });
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /^New pipelines: news, shorts$/m);
  });

  test('says when nothing was made', async (t) => {
    const result = await newPipeline(t, await project());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout,
      '✓ my-project is valid (1 agents, 0 pipelines)\nNo new pipeline was made.\n',
    );
  });

  test('reports a half-written pipeline', async (t) => {
    const write = { 'pipelines/shorts.yaml': 'name: shorts\n' };
    const result = await newPipeline(t, await project(), [], { does: { write } });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^pipelines\/shorts\.yaml: needs at least one step$/m);
    assert.match(result.stdout, /^New pipeline: shorts$/m);
    assert.doesNotMatch(result.stdout, /To run it|No new pipeline/);
  });

  test('a Claude that fails is an error, after the project is checked', async (t) => {
    const result = await newPipeline(t, await project(), [], { does: { exit: 3 } });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^✓ my-project is valid/);
    assert.match(result.stdout, /^No new pipeline was made\.$/m);
  });

  test('refuses a taken name before Claude starts', async (t) => {
    for (const file of ['shorts.yaml', 'shorts.yml']) {
      const dir = await project();
      await put(dir, `pipelines/${file}`, PIPELINE);
      for (const args of [['shorts'], ['shorts', '--blank']]) {
        const result = await newPipeline(t, dir, args);
        assert.equal(result.code, 1);
        assert.equal(result.stderr, `pipelines/${file} already exists\n`);
        assert.equal(result.claude, null);
      }
    }
  });

  test('refuses a bad name before Claude starts', async (t) => {
    const result = await newPipeline(t, await project(), ['My Shorts']);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, 'name must match /^[a-z][a-z0-9-]{0,63}$/\n');
    assert.equal(result.claude, null);
  });

  test('needs a terminal', async (t) => {
    const result = await newPipeline(t, await project(), [], { terminal: false });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${NEEDS_TERMINAL}\n`);
    assert.equal(result.claude, null);
  });

  test('says how to install Claude', async (t) => {
    const result = await newPipeline(t, await project(), [], { claude: false });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${INSTALL}\n`);
    assert.equal(result.stdout, '');
  });

  test('stays open at Ctrl+C until Claude closes', async (t) => {
    const dir = await project();
    const go = path.join(await tempDir(), 'go');
    const does = { go, write: { 'pipelines/shorts.yaml': PIPELINE } };
    const running = await launch(t, ['new', 'pipeline', '--dir', dir], { does });
    await running.opened();
    running.child.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(running.child.signalCode, null);
    assert.equal(running.child.exitCode, null);
    await fs.writeFile(go, '');
    const result = await running.closed;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^New pipeline: shorts$/m);
  });

  test('passes SIGTERM on to Claude', async (t) => {
    const dir = await project();
    const does = { go: path.join(await tempDir(), 'never') };
    const running = await launch(t, ['new', 'pipeline', '--dir', dir], { does });
    await running.opened();
    running.child.kill('SIGTERM');
    const result = await running.closed;
    // A Claude left running would give up with exit code 0.
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^No new pipeline was made\.$/m);
  });

  test('only works in a project', async (t) => {
    const result = await newPipeline(t, await tempDir());
    assert.equal(result.code, 1);
    assert.equal(result.stderr, 'not a pipeline project\n');
    assert.equal(result.claude, null);
  });

  test('--blank needs a name, and a pipeline', async (t) => {
    const dir = await project();
    const noName = await newPipeline(t, dir, ['--blank']);
    assert.equal(noName.code, 1);
    assert.equal(noName.stderr, 'give the pipeline a name: pipeotter new pipeline <name> --blank\n');
    assert.equal(noName.claude, null);

    const other = await (await launch(t, ['new', 'agent', 'editor', '--blank', '--dir', dir])).closed;
    assert.equal(other.code, 1);
    assert.equal(other.stderr, '--blank goes only with pipeline\n');
    assert.equal(existsSync(path.join(dir, 'agents/editor')), false);
  });

  test('other kinds still need a name', async (t) => {
    const dir = await project();
    const result = await (await launch(t, ['new', 'agent', '--dir', dir])).closed;
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^error: missing required argument 'name'$/m);
    assert.match(result.stderr, /Usage: pipeotter new/);
  });
});

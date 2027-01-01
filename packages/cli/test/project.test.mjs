import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from '@pipeotter/testing';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const bin = path.join(repoRoot, 'packages', 'cli', 'bin', 'pipeotter.mjs');

const FAILURE = { throw: { code: 'brain_unavailable', message: 'brain is\ndown' } };

/** @param {string} name */
const agentFile = (name) => `---
format: 1
name: ${name}
brains:
  maker: claude-code/sonnet
  checker: claude-code/opus
  fast: claude-code/haiku
---
# Who you are
You are ${name}.
`;

/** @param {string} name @param {string} body @param {string} tools */
const workflow = (name, body, tools = '') => `
import { defineWorkflow, z } from '@pipeotter/runtime';
export default defineWorkflow({
  meta: {
    name: '${name}',
    description: 'Test workflow.',
    tools: [${tools}],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({}),
  },
  async run({ tool, decide }) { ${body} },
});
`;

/** @param {string} name @param {string} workflowName */
const flow = (name, workflowName) => `name: ${name}
steps:
  - id: one
    agent: writer
    workflow: ${workflowName}
`;

const REEL = `name: reel-script
description: Writes a reel script
input:
  topic: What it is about
steps:
  - id: research
    agent: researcher
    ask: "Facts about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Script from {{steps.research.output}}"
`;

const FILES = {
  'package.json': '{ "name": "my-project" }',
  'pipeotter.config.mjs': 'export default { port: 0 };\n',
  'agents/researcher/AGENT.md': agentFile('researcher'),
  'agents/writer/AGENT.md': agentFile('writer'),
  'agents/writer/agent.config.mjs': 'export default { cycle: { maxStepRejects: 0 } };\n',
  'agents/writer/workflows/publish/workflow.mjs': workflow(
    'publish',
    "await tool('publish', {}); return tool('publish', {});",
    "'publish'",
  ),
  'agents/writer/workflows/title/workflow.mjs': workflow(
    'title',
    "return decide({ question: 'Choose a title', context: {}, returns: z.object({ title: z.string() }) });",
  ),
  'agents/writer/tools/publish/tool.mjs': `
import fs from 'node:fs/promises';
import { defineTool, z } from '@pipeotter/runtime';
export default defineTool({
  name: 'publish',
  description: 'Publishes. Irreversible.',
  inputSchema: z.object({}),
  reversible: false, idempotent: false,
  async run() {
    await fs.appendFile(new URL('../../../../published.txt', import.meta.url), 'once\\n');
    return { published: true };
  },
});
`,
};

/**
 * @param {Record<string, string>} [extra] Files besides, or instead of, the standard ones.
 */
async function project(extra = { 'pipelines/reel-script.yaml': REEL }) {
  const dir = await tempDir();
  await fs.symlink(path.join(repoRoot, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  for (const [rel, text] of Object.entries({ ...FILES, ...extra })) await put(dir, rel, text);
  return dir;
}

async function put(dir, rel, text) {
  const file = path.join(dir, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

/**
 * Start the CLI without a terminal. It is killed when the test ends.
 * @param {import('node:test').TestContext} t
 * @param {string[]} args
 * @param {{ replies?: unknown[] }} [options]
 */
async function launch(t, args, { replies = [] } = {}) {
  const script = path.join(await tempDir(), 'mock.json');
  await fs.writeFile(script, JSON.stringify({ maker: replies, checker: [{ approved: false, feedback: 'no' }] }));
  const env = { ...process.env, PIPEOTTER_MOCK_BRAIN: script, PIPEOTTER_LOG: 'error' };
  delete env.PIPEOTTER_HOST;
  // As under `node --test`, a child `node --watch` would report to the test runner.
  delete env.NODE_TEST_CONTEXT;
  // The flag the bin's own first line passes.
  const node = ['--disable-warning=ExperimentalWarning', bin, ...args];
  const child = spawn(process.execPath, node, { cwd: repoRoot, env });
  const out = { stdout: '', stderr: '', code: /** @type {number | null} */ (null) };
  for (const name of /** @type {const} */ (['stdout', 'stderr'])) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => {
      out[name] += chunk;
    });
  }
  child.stdin.end();
  const closed = new Promise((resolve) => {
    child.on('close', (code) => {
      out.code = code;
      resolve(out);
    });
  });
  const stop = async () => {
    if (out.code === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    clearTimeout(timer);
  };
  t.after(stop);

  /** Wait until the output has the text that many times. */
  const saw = async (text, times = 1) => {
    const deadline = Date.now() + 15_000;
    while (`${out.stdout}${out.stderr}`.split(text).length <= times) {
      if (Date.now() > deadline) throw new Error(`no "${text}" in:\n${out.stdout}${out.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { out, closed, saw, stop };
}

/** Run the CLI to its end. */
async function cli(t, args, options) {
  const running = await launch(t, args, options);
  const timer = setTimeout(running.stop, 30_000);
  const result = await running.closed;
  clearTimeout(timer);
  return result;
}

/** @param {string} stderr One line for the person, no stack trace. */
function assertPlain(stderr, line) {
  assert.equal(stderr.trim(), line);
}

async function runPipeline(t, dir, name, { input, replies, yes = false } = {}) {
  const args = ['run', name, '--dir', dir];
  if (input) {
    await put(dir, 'in.json', JSON.stringify(input));
    args.push('--input', path.join(dir, 'in.json'));
  }
  if (yes) args.push('--yes');
  return cli(t, args, { replies });
}

const published = async (dir) => {
  const text = await fs.readFile(path.join(dir, 'published.txt'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).length;
};

test('validate checks the whole project', async (t) => {
  const dir = await project();
  const good = await cli(t, ['validate', '--dir', dir]);
  assert.equal(good.code, 0, good.stderr);
  assert.equal(good.stdout, '✓ my-project is valid (2 agents, 1 pipelines)\n');

  await put(dir, 'pipelines/bad.yaml', 'name: bad\n');
  const bad = await cli(t, ['validate', '--dir', dir]);
  assert.equal(bad.code, 1);
  assert.equal(
    bad.stdout,
    '✗ my-project has problems:\npipelines/bad.yaml: needs at least one step\n',
  );
});

test('doctor checks the project, not a single agent', async (t) => {
  const dir = await project();
  const good = await cli(t, ['doctor', '--dir', dir]);
  assert.match(good.stdout, /✓ Node /);
  assert.match(good.stdout, /✓ my-project is valid/);
  assert.doesNotMatch(good.stdout, /AGENT\.md/);

  await put(dir, 'pipelines/bad.yaml', 'name: bad\n');
  const bad = await cli(t, ['doctor', '--dir', dir]);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /✗ my-project has problems/);
});

test('run prints the output as one JSON line, and progress on stderr', async (t) => {
  const dir = await project();
  const result = await runPipeline(t, dir, 'reel-script', {
    input: { topic: 'otters' },
    replies: ['three facts', 'the script'],
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '"the script"\n');
  assert.match(result.stderr, /^step research \(researcher\) running$/m);
  assert.match(result.stderr, /^step research \(researcher\) done$/m);
  assert.match(result.stderr, /^step script \(writer\) running$/m);
});

test('a failed step exits 1', async (t) => {
  const dir = await project();
  const result = await runPipeline(t, dir, 'reel-script', {
    input: { topic: 'otters' },
    replies: ['three facts', FAILURE],
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, 'null\n');
  assert.match(result.stderr, /^step script \(writer\) failed$/m);
  assert.match(result.stderr, /^error brain_unavailable step "script": brain is down$/m);
});

test('an unknown pipeline lists the ones there are', async (t) => {
  const dir = await project();
  const result = await runPipeline(t, dir, 'nope');
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assertPlain(result.stderr, 'unknown pipeline "nope". Available: reel-script');
});

test('bad input is one plain line', async (t) => {
  const dir = await project();
  const result = await runPipeline(t, dir, 'reel-script');
  assert.equal(result.code, 1);
  assertPlain(result.stderr, 'input "topic" must be text');
});

test('--yes signs each sign-off', async (t) => {
  const dir = await project({ 'pipelines/publish.yaml': flow('publish', 'publish') });
  const result = await runPipeline(t, dir, 'publish', { yes: true });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '{"published":true}\n');
  assert.equal(result.stderr.match(/^signoff publish/gm)?.length, 2);
  assert.equal(await published(dir), 2);
});

test('without a terminal a sign-off is denied', async (t) => {
  const dir = await project({ 'pipelines/publish.yaml': flow('publish', 'publish') });
  const result = await runPipeline(t, dir, 'publish');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /signoff_denied/);
  assert.equal(await published(dir), 0);
});

test('run stops at a question it cannot answer, and leaves older runs alone', async (t) => {
  const dir = await project({
    'pipelines/title.yaml': flow('title', 'title'),
    'pipelines/publish.yaml': flow('publish', 'publish'),
  });
  const asked = await runPipeline(t, dir, 'title', { replies: [{ title: 'A' }], yes: true });
  assert.equal(asked.code, 1, asked.stderr);
  assert.equal(asked.stdout, '');
  assert.match(
    asked.stderr,
    /^step "one" asks a question that run cannot answer\. Open it with: pipeotter start$/m,
  );

  const next = await runPipeline(t, dir, 'publish', { yes: true });
  assert.equal(next.code, 1);
  assertPlain(next.stderr, 'an earlier run is not finished. Open it with: pipeotter start');
  assert.equal(await published(dir), 0);
});

test('start serves the project; a second one is refused in one line', async (t) => {
  const dir = await project();
  const server = await launch(t, ['start', '--dir', dir]);
  await server.saw('\n');
  assert.match(
    server.out.stdout,
    /^Pipeotter project "my-project" listening on http:\/\/127\.0\.0\.1:\d+\n$/,
  );
  const url = server.out.stdout.trim().split(' ').at(-1);
  assert.equal((await fetch(`${url}/api/project`)).status, 200);

  const second = await cli(t, ['start', '--dir', dir]);
  assert.equal(second.code, 1);
  assertPlain(
    second.stderr,
    'this project is already open in another Pipeotter. Use that one, or stop it first.',
  );
  await server.stop();
  assert.equal(server.out.code, 0, server.out.stderr);
});

test('dev restarts when a pipeline is fixed, and not for data', async (t) => {
  const dir = await project({ 'pipelines/reel-script.yaml': 'name: reel-script\n' });
  const dev = await launch(t, ['dev', '--dir', dir]);
  await dev.saw('needs at least one step');
  await dev.saw('Failed running');

  await put(dir, 'pipelines/reel-script.yaml', REEL);
  await dev.saw('listening on');

  await put(dir, 'data/agents/writer/bench/note.txt', 'made by a run');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(dev.out.stdout.match(/listening on/g)?.length, 1);

  await put(dir, 'pipeotter.config.mjs', 'export default { port: 0 }; // changed\n');
  await dev.saw('listening on', 2);
});

test('new agent and new pipeline add files that validate', async (t) => {
  const dir = await project();
  const agent = await cli(t, ['new', 'agent', 'editor', '--dir', dir]);
  assert.equal(agent.code, 0, agent.stderr);
  assert.equal(agent.stdout, 'Created agents/editor/AGENT.md\n');
  const pipeline = await cli(t, ['new', 'pipeline', 'shorts', '--dir', dir]);
  assert.equal(pipeline.code, 0, pipeline.stderr);
  assert.equal(pipeline.stdout, 'Created pipelines/shorts.yaml\n');

  const valid = await cli(t, ['validate', '--dir', dir]);
  assert.equal(valid.stdout, '✓ my-project is valid (3 agents, 2 pipelines)\n');

  for (const [kind, name] of [['agent', 'editor'], ['pipeline', 'shorts']]) {
    const again = await cli(t, ['new', kind, name, '--dir', dir]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  }
});

test('new keeps names that YAML would read as something else', async (t) => {
  const dir = await project();
  for (const kind of ['agent', 'pipeline']) {
    assert.equal((await cli(t, ['new', kind, 'true', '--dir', dir])).code, 0);
  }
  const valid = await cli(t, ['validate', '--dir', dir]);
  assert.equal(valid.code, 0, valid.stdout);
});

test('new pipeline needs an agent', async (t) => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'pipelines'));
  const result = await cli(t, ['new', 'pipeline', 'shorts', '--dir', dir]);
  assert.equal(result.code, 1);
  assertPlain(result.stderr, 'add an agent first: pipeotter new agent <name>');
  assert.deepEqual(await fs.readdir(path.join(dir, 'pipelines')), []);
});

test('new agent and new pipeline only work in a project', async (t) => {
  const dir = await tempDir();
  await put(dir, 'AGENT.md', agentFile('solo'));
  for (const kind of ['agent', 'pipeline']) {
    const result = await cli(t, ['new', kind, 'editor', '--dir', dir]);
    assert.equal(result.code, 1);
    assertPlain(result.stderr, 'not a pipeline project');
  }
  assert.deepEqual(await fs.readdir(dir), ['AGENT.md']);
});

test('agent commands in a project root say where to run them', async (t) => {
  const dir = await project();
  const commands = [
    ['new', 'tool', 'x'],
    ['new', 'skill', 'x'],
    ['new', 'workflow', 'x'],
    ['runs'],
    ['trial'],
  ];
  for (const args of commands) {
    const result = await cli(t, [...args, '--dir', dir]);
    assert.equal(result.code, 1, args.join(' '));
    assertPlain(result.stderr, 'run this inside agents/<name>');
  }
  for (const rel of ['tools', 'skills', 'workflows', 'bench', 'data']) {
    assert.equal(existsSync(path.join(dir, rel)), false, rel);
  }
});

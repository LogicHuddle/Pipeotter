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

/**
 * Makes the child take its piped stdin and stderr for a terminal, so keys can be
 * typed. Unlike a terminal, a paused pipe keeps the process alive; `unref` evens that.
 * Every switch of raw mode is noted on stderr.
 */
const TERMINAL = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs';
  process.stdin.isTTY = process.stderr.isTTY = true;
  process.stdin.setRawMode = (raw) => {
    fs.writeSync(2, '<raw ' + raw + '>');
    return process.stdin;
  };
  process.stdin.on('pause', () => process.stdin.unref());
  process.stdin.on('resume', () => process.stdin.ref());
`)}`;
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const NOT_FINISHED = 'the run is not finished. Continue it with: pipeotter start';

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
  'agents/writer/workflows/careless/workflow.mjs': workflow(
    'careless',
    "try { await tool('publish', {}); } catch {} return { carried: 'on' };",
    "'publish'",
  ),
  'agents/writer/workflows/both/workflow.mjs': workflow(
    'both',
    "return Promise.all([tool('publish', { n: 1 }), tool('publish', { n: 2 })]);",
    "'publish'",
  ),
  'agents/writer/workflows/wait/workflow.mjs': workflow(
    'wait',
    "await new Promise((resolve) => setTimeout(resolve, 60_000)); return {};",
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
  inputSchema: z.object({ n: z.number().optional() }),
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
 * @param {{ replies?: unknown[], terminal?: boolean }} [options]
 */
async function launch(t, args, { replies = [], terminal = false } = {}) {
  const script = path.join(await tempDir(), 'mock.json');
  await fs.writeFile(script, JSON.stringify({ maker: replies, checker: [{ approved: false, feedback: 'no' }] }));
  const env = { ...process.env, PIPEOTTER_MOCK_BRAIN: script, PIPEOTTER_LOG: 'error' };
  delete env.PIPEOTTER_HOST;
  // As under `node --test`, a child `node --watch` would report to the test runner.
  delete env.NODE_TEST_CONTEXT;
  const node = [bin, ...args];
  if (terminal) node.unshift('--import', TERMINAL);
  const child = spawn(process.execPath, node, { cwd: repoRoot, env });
  const out = {
    stdout: '',
    stderr: '',
    code: /** @type {number | null} */ (null),
    signal: /** @type {string | null} */ (null),
  };
  for (const name of /** @type {const} */ (['stdout', 'stderr'])) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => {
      out[name] += chunk;
    });
  }
  if (!terminal) child.stdin.end();
  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      out.code = code;
      out.signal = signal;
      resolve(out);
    });
  });
  const stop = async () => {
    if (out.code === null && out.signal === null) child.kill('SIGTERM');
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
  const type = (keys) => child.stdin.write(keys);
  const signal = (name) => child.kill(name);
  /** Wait for it to end by itself, but not for ever. */
  const end = async () => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    await closed;
    clearTimeout(timer);
  };
  return { out, closed, end, saw, stop, type, signal };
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
  assert.match(bad.stdout, /^✗ my-project has problems, run: pipeotter validate$/m);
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

test('run says when the reviewer starts and when the doer works again', async (t) => {
  const review = 'name: reviewed\nsteps:\n  - id: script\n    agent: writer\n    ask: Write\n    review: true\n';
  const dir = await project({ 'pipelines/reviewed.yaml': review });
  const result = await runPipeline(t, dir, 'reviewed', {
    replies: ['first', 'FAIL Too long', 'second', 'FAIL Too short', 'third', 'PASS Good'],
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '"third"\n');
  assert.deepEqual(result.stderr.match(/^step .*$/gm), [
    'step script (writer) running',
    'step script (writer) reviewer starts',
    'step script (writer) doer works again',
    'step script (writer) reviewer starts',
    'step script (writer) doer works again',
    'step script (writer) reviewer starts',
    'step script (writer) done',
  ]);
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

test('an agent with a schedule is refused in a project', async (t) => {
  const dir = await project({
    'pipelines/reel-script.yaml': REEL,
    'agents/writer/agent.config.mjs':
      "export default { schedules: [{ name: 'daily', workflow: 'publish', cron: '0 9 * * *', preapprove: 'all' }] };\n",
  });
  const problem = 'agents/writer: schedules work only for a single agent, not in a project. Give the pipeline a schedule instead';
  const validate = await cli(t, ['validate', '--dir', dir]);
  assert.equal(validate.code, 1);
  assert.equal(validate.stdout, `✗ my-project has problems:\n${problem}\n`);
  for (const args of [['start'], ['run', 'reel-script']]) {
    const refused = await cli(t, [...args, '--dir', dir]);
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(problem), refused.stderr);
  }
  const dev = await launch(t, ['dev', '--dir', dir]);
  await dev.saw(problem);
  await dev.saw('Failed running');
  assert.equal(dev.out.stdout.includes('listening on'), false);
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

test('dev takes in changed text, restarts for code and settings, and not for data', async (t) => {
  const dir = await project({ 'pipelines/reel-script.yaml': 'name: reel-script\n' });
  const dev = await launch(t, ['dev', '--dir', dir]);
  await dev.saw('needs at least one step');
  await dev.saw('Failed running');

  await put(dir, 'pipelines/reel-script.yaml', REEL);
  await dev.saw('listening on');

  const url = dev.out.stdout.match(/http:\S+/)?.[0];
  await put(dir, 'pipelines/second.yaml', REEL.replace('name: reel-script', 'name: second'));
  await put(dir, 'agents/writer/AGENT.md', `${agentFile('writer')}You rhyme.\n`);
  for (let i = 0; ; i += 1) {
    const { pipelines, agents } = await (await fetch(`${url}/api/project`)).json();
    if (pipelines.length === 2 && JSON.stringify(agents).includes('You rhyme.')) break;
    assert.ok(i < 100, 'the changes were not taken in');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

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
  const text = await fs.readFile(path.join(dir, 'agents/editor/AGENT.md'), 'utf8');
  assert.match(text, /\n  maker: claude-code\/opus\n  checker: claude-code\/opus\n  fast: claude-code\/haiku\n/);
  const pipeline = await cli(t, ['new', 'pipeline', 'shorts', '--blank', '--dir', dir]);
  assert.equal(pipeline.code, 0, pipeline.stderr);
  assert.equal(pipeline.stdout, 'Created pipelines/shorts.yaml\n');

  const valid = await cli(t, ['validate', '--dir', dir]);
  assert.equal(valid.stdout, '✓ my-project is valid (3 agents, 2 pipelines)\n');

  for (const [kind, name] of [['agent', 'editor'], ['pipeline', 'shorts']]) {
    const blank = kind === 'pipeline' ? ['--blank'] : [];
    const again = await cli(t, ['new', kind, name, ...blank, '--dir', dir]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  }
});

test('new keeps names that YAML would read as something else', async (t) => {
  const dir = await project();
  for (const args of [['agent', 'true'], ['pipeline', 'true', '--blank']]) {
    assert.equal((await cli(t, ['new', ...args, '--dir', dir])).code, 0);
  }
  const valid = await cli(t, ['validate', '--dir', dir]);
  assert.equal(valid.code, 0, valid.stdout);
});

test('a project without pipelines/ says so, and new pipeline adds it', async (t) => {
  const dir = await project({});
  const missing = 'pipelines/ is missing. Add a pipeline with: pipeotter new pipeline <name>';
  const invalid = await cli(t, ['validate', '--dir', dir]);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, `✗ my-project has problems:\n${missing}\n`);
  const start = await cli(t, ['start', '--dir', dir]);
  assert.equal(start.code, 1);
  assertPlain(start.stderr, missing);

  assert.equal((await cli(t, ['new', 'pipeline', 'first', '--blank', '--dir', dir])).code, 0);
  assert.equal((await cli(t, ['validate', '--dir', dir])).code, 0);
});

test('new pipeline needs an agent', async (t) => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'pipelines'));
  const result = await cli(t, ['new', 'pipeline', 'shorts', '--blank', '--dir', dir]);
  assert.equal(result.code, 1);
  assertPlain(result.stderr, 'add an agent first: pipeotter new agent <name>');
  assert.deepEqual(await fs.readdir(path.join(dir, 'pipelines')), []);
});

test('new agent and new pipeline only work in a project', async (t) => {
  const dir = await tempDir();
  await put(dir, 'AGENT.md', agentFile('solo'));
  for (const args of [['agent', 'editor'], ['pipeline', 'editor', '--blank']]) {
    const result = await cli(t, ['new', ...args, '--dir', dir]);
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

test('runs in a project root points to the page, where the step history is', async (t) => {
  const dir = await project();
  for (const args of [['runs'], ['runs', 'some-id']]) {
    const result = await cli(t, [...args, '--dir', dir]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assertPlain(result.stderr, 'pipeline runs are shown on the page. Open it with: pipeotter start');
  }
  assert.equal(existsSync(path.join(dir, 'data')), false);
});

test('skill install in a project root creates nothing', async (t) => {
  const dir = await project();
  const source = await tempDir();
  await put(source, 'SKILL.md', '---\nname: helper\ndescription: Helps.\n---\nHelp.\n');
  const result = await cli(t, ['skill', 'install', source, '--no-convert', '--dir', dir]);
  assert.equal(result.code, 1);
  assertPlain(result.stderr, 'run this inside agents/<name>');
  assert.equal(existsSync(path.join(dir, 'skills')), false);
});

test('new names the project kinds only in a project', async (t) => {
  const dir = await project();
  const inProject = await cli(t, ['new', 'thing', 'x', '--dir', dir]);
  assert.equal(inProject.code, 1);
  assertPlain(inProject.stderr, 'expected tool, skill, workflow, agent, or pipeline');

  const inAgent = await cli(t, ['new', 'thing', 'x', '--dir', path.join(dir, 'agents/writer')]);
  assert.equal(inAgent.code, 1);
  assertPlain(inAgent.stderr, 'expected tool, skill, or workflow');
});

test('new writes nothing through a dangling symlink', async (t) => {
  const dir = await project();
  const outside = await tempDir();
  const agent = path.join(dir, 'agents/writer');
  await fs.mkdir(path.join(agent, 'tools'), { recursive: true });
  const cases = [
    { args: ['pipeline', 'shorts', '--blank'], at: dir, link: 'pipelines/shorts.yaml' },
    { args: ['tool', 'ping'], at: agent, link: 'tools/ping' },
  ];
  for (const { args, at, link } of cases) {
    await fs.symlink(path.join(outside, 'target'), path.join(at, link));
    const result = await cli(t, ['new', ...args, '--dir', at]);
    assert.equal(result.code, 1);
    assertPlain(result.stderr, `${link} already exists`);
  }
  assert.deepEqual(await fs.readdir(outside), []);
});

/** `run` of a one-step pipeline at a terminal, up to its first sign-off prompt. */
async function prompted(t, workflowName) {
  const dir = await project({ 'pipelines/ask.yaml': flow('ask', workflowName) });
  const running = await launch(t, ['run', 'ask', '--dir', dir], { terminal: true });
  await running.saw('Sign off publish');
  return { dir, ...running };
}

/** The terminal must not be left without echo, line input and Ctrl+C. */
function assertTerminalRestored(stderr) {
  assert.equal(stderr.match(/<raw (true|false)>/g)?.at(-1), '<raw false>', stderr);
}

/** The run is left as it was: nothing decided, and a later `run` refuses. */
async function assertStillOpen(t, dir) {
  const next = await runPipeline(t, dir, 'ask', { yes: true });
  assertPlain(next.stderr, 'an earlier run is not finished. Open it with: pipeotter start');
  assert.equal(await published(dir), 0);
}

test('at the prompt, y signs and each sign-off is asked anew', async (t) => {
  const run = await prompted(t, 'publish');
  run.type('y\r');
  await run.saw('Sign off publish', 2);
  assert.equal(await published(run.dir), 1);
  run.type('y\r');
  await run.end();
  assert.equal(run.out.code, 0, run.out.stderr);
  assert.equal(run.out.stdout, '{"published":true}\n');
  assert.equal(await published(run.dir), 2);
  assertTerminalRestored(run.out.stderr);
});

test('at the prompt, an answer covers only its own question', async (t) => {
  const run = await prompted(t, 'publish');
  run.type('y\r');
  await run.saw('Sign off publish', 2);
  run.type('n\r');
  await run.end();
  assert.equal(run.out.code, 1);
  assert.match(run.out.stderr, /signoff_denied/);
  assert.equal(await published(run.dir), 1);
  assertTerminalRestored(run.out.stderr);
});

test('at the prompt, Ctrl+D is no', async (t) => {
  const run = await prompted(t, 'publish');
  run.type(CTRL_D);
  await run.end();
  assert.equal(run.out.code, 1);
  assert.match(run.out.stderr, /signoff_denied/);
  assert.equal(await published(run.dir), 0);
  assertTerminalRestored(run.out.stderr);
});

test('at the prompt, Ctrl+C decides nothing and leaves the run open', async (t) => {
  // This workflow carries on after a denial, so a "no" would finish it.
  const run = await prompted(t, 'careless');
  run.type(CTRL_C);
  await run.end();
  assert.equal(run.out.signal, 'SIGINT', run.out.stderr);
  assert.equal(run.out.stdout, '');
  assert.equal(run.out.stderr.split(NOT_FINISHED).length, 2);
  assert.doesNotMatch(run.out.stderr, /denied/);
  assertTerminalRestored(run.out.stderr);
  await assertStillOpen(t, run.dir);
});

test('SIGINT from outside at the prompt leaves the run open and the terminal restored', async (t) => {
  const run = await prompted(t, 'careless');
  run.signal('SIGINT');
  await run.end();
  assert.equal(run.out.signal, 'SIGINT', run.out.stderr);
  assert.equal(run.out.stderr.split(NOT_FINISHED).length, 2);
  assertTerminalRestored(run.out.stderr);
  await assertStillOpen(t, run.dir);
});

test('a question replaced while it was asked is asked again', async (t) => {
  const run = await prompted(t, 'both');
  await run.saw('signoff publish {"n":2}');
  run.type('y\r');
  await run.saw('Sign off publish {"n":2}');
  // The "y" was for the first question, so nothing is signed with it.
  assert.equal(await published(run.dir), 0);
  run.type(CTRL_C);
  await run.end();
  assert.equal(run.out.signal, 'SIGINT', run.out.stderr);
  assertTerminalRestored(run.out.stderr);
});

test('Ctrl+C during a step says the run is not finished', async (t) => {
  const dir = await project({ 'pipelines/ask.yaml': flow('ask', 'wait') });
  const run = await launch(t, ['run', 'ask', '--dir', dir]);
  await run.saw('step one (writer) running');
  run.signal('SIGINT');
  await run.end();
  assert.equal(run.out.signal, 'SIGINT', run.out.stderr);
  assert.equal(run.out.stdout, '');
  assert.equal(run.out.stderr.split(NOT_FINISHED).length, 2);
  await assertStillOpen(t, dir);
});

test('a single agent takes Ctrl+C at the prompt for no, as before', async (t) => {
  const dir = await project();
  const args = ['run', 'publish', '--dir', path.join(dir, 'agents/writer')];
  const run = await launch(t, args, { terminal: true });
  await run.saw('Sign off publish');
  run.type(CTRL_C);
  await run.end();
  assert.equal(run.out.code, 1, run.out.stderr);
  assert.match(run.out.stderr, /signoff_denied/);
  assert.equal(await published(dir), 0);
});

test('start has the schedules on, run does not', async (t) => {
  // Says so for every timer of a schedule.
  const spy = `const { setTimeout } = globalThis;
globalThis.setTimeout = (...args) => {
  if (new Error().stack.includes('pipeline/clock.mjs')) console.error('schedule is on');
  return setTimeout(...args);
};
export default { port: 0 };
`;
  const dir = await project({
    'pipelines/careless.yaml': `${flow('careless', 'careless')}schedule: [{ cron: "0 9 * * *" }]\n`,
    'pipeotter.config.mjs': spy,
  });
  const run = await runPipeline(t, dir, 'careless');
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /schedule is on/);
  const app = await launch(t, ['start', '--dir', dir]);
  await app.saw('schedule is on');
});

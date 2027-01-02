import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mockBrain, tempDir } from '@pipeotter/testing';
import { startProject } from '../src/index.mjs';
import { fakeTime } from './fixtures/fake-time.mjs';

const NODE_MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));
const MISSING = '00000000-0000-0000-0000-000000000000';

/** @param {string} name @param {string} meta @param {string} body */
const workflow = (name, meta, body) => `
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineWorkflow, z } from '@pipeotter/runtime';
export default defineWorkflow({
  meta: {
    name: '${name}',
    description: 'Test workflow.',
    tools: [],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({}),
    ${meta}
  },
  async run({ input, tool, bench, decide }) { ${body} },
});
`;

const MAKER_FILES = {
  'agent.config.mjs': 'export default { cycle: { maxStepRejects: 0 } };\n',
  'workflows/files/workflow.mjs': workflow(
    'files',
    '',
    `await fs.mkdir(path.join(bench, 'out'));
     for (const name of ['out/clip.mp4', 'page.html', 'image.svg', 'PIC.PNG', '.hidden', 'a%20b #1.txt']) {
       await fs.writeFile(path.join(bench, name), '0123456789');
     }
     await fs.symlink(path.resolve(bench, '../../../../../../agents/maker/AGENT.md'), path.join(bench, 'link.md'));
     return { made: true };`,
  ),
  'workflows/publish/workflow.mjs': workflow(
    'publish',
    "tools: ['publish'],",
    "return tool('publish', {});",
  ),
  'workflows/publish-twice/workflow.mjs': workflow(
    'publish-twice',
    "tools: ['publish'],",
    "await tool('publish', {}); return tool('publish', {});",
  ),
  'workflows/slow/workflow.mjs': workflow('slow', "tools: ['slow'],", "return tool('slow', {});"),
  'tools/slow/tool.mjs': `
import { defineTool, z } from '@pipeotter/runtime';
export default defineTool({
  name: 'slow',
  description: 'Waits until the test lets it go on.',
  inputSchema: z.object({}),
  reversible: true, idempotent: true,
  async run() { await globalThis.slowTool(); return { waited: true }; },
});
`,
  'workflows/title/workflow.mjs': workflow(
    'title',
    '',
    "return decide({ question: 'Choose a title', context: {}, returns: z.object({ title: z.string() }) });",
  ),
  'tools/publish/tool.mjs': `
import { defineTool, z } from '@pipeotter/runtime';
export default defineTool({
  name: 'publish',
  description: 'Publishes. Irreversible.',
  inputSchema: z.object({}),
  reversible: false, idempotent: false,
  async run() { return { published: true }; },
});
`,
};

const flow = (name, workflowName) => `name: ${name}
steps:
  - id: one
    agent: maker
    workflow: ${workflowName}
`;

const PIPELINES = {
  'write.yaml': `name: write
description: Writes about a topic
input:
  topic: What it is about
steps:
  - id: research
    agent: writer
    ask: "Facts about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Script from {{steps.research.output}}"
`,
  'files.yaml': flow('files', 'files'),
  'publish.yaml': flow('publish', 'publish'),
  'publish-twice.yaml': flow('publish-twice', 'publish-twice'),
  'slow.yaml': flow('slow', 'slow'),
  'title.yaml': flow('title', 'title'),
  'mixed.yaml': `name: mixed
steps:
  - id: ok
    approve: Look at this
  - id: publish
    agent: maker
    beside: true
    workflow: publish
output: "{{steps.ok.output}}"
`,
};

/** A project with the agents `maker` and `writer`. */
async function makeProject() {
  const dir = await tempDir();
  await fs.symlink(NODE_MODULES, path.join(dir, 'node_modules'), 'junction');
  const files = { 'package.json': '{ "name": "demo" }' };
  for (const name of ['maker', 'writer']) {
    files[`agents/${name}/AGENT.md`] =
      `---\nformat: 1\nname: ${name}\nbrains:\n  maker: claude-code/sonnet\n  checker: claude-code/opus\n  fast: claude-code/haiku\n---\n# Who you are\nYou are ${name}.\n`;
  }
  for (const [rel, text] of Object.entries(MAKER_FILES)) files[`agents/maker/${rel}`] = text;
  for (const [rel, text] of Object.entries(PIPELINES)) files[`pipelines/${rel}`] = text;
  await writeFiles(dir, files);
  return dir;
}

/** @param {string} dir @param {Record<string, string>} files */
async function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ dir?: string, script?: object, time?: object, schedules?: boolean }} [options]
 */
async function boot(t, { dir, script, ...more } = {}) {
  const root = dir ?? (await makeProject());
  const app = await startProject({ dir: root, drivers: [mockBrain(script)], config: { port: 0 }, env: {}, ...more });
  t.after(() => app.stop());

  const get = (route, options) => fetch(app.url + route, options);
  const json = async (route) => {
    const res = await get(route);
    return { status: res.status, body: await res.json() };
  };
  const post = async (route, body, type = 'application/json') => {
    const res = await get(route, {
      method: 'POST',
      headers: type ? { 'content-type': type } : {},
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  /** Wait for the run to have the status. */
  const until = async (id, status) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const { body } = await json(`/api/pipeline-runs/${id}`);
      if (body.status === status) return body;
      if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(body)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const submit = async (name, input) => {
    const res = await post(`/api/pipelines/${name}/runs`, { input });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    return res.body.runId;
  };
  return { ...app, dir: root, get, json, post, until, submit };
}

const code = ({ status, body }) => [status, body.error];
const ASKS = { maker: ['three facts', 'the script'] };

test('serves the page and describes the project', async (t) => {
  const app = await boot(t);

  const page = await app.get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<h1>Pipeotter<\/h1>/);

  const { body } = await app.json('/api/project');
  assert.equal(body.name, 'demo');
  assert.deepEqual(body.agents.map((agent) => agent.name), ['maker', 'writer']);
  assert.deepEqual(body.agents[1], {
    name: 'writer',
    about: '# Who you are\nYou are writer.',
    version: body.agents[1].version,
    model: 'claude-code/sonnet',
    reviewer: 'claude-code/opus',
    web: false,
    skills: [],
    workflows: [],
  });
  assert.deepEqual(body.agents[0].workflows[0], { name: 'files', description: 'Test workflow.' });
  assert.deepEqual(body.pipelines.map((p) => p.name), ['files', 'mixed', 'publish-twice', 'publish', 'slow', 'title', 'write']);
  assert.deepEqual(body.pipelines[6], {
    name: 'write',
    description: 'Writes about a topic',
    input: { topic: 'What it is about' },
    steps: [
      { id: 'research', agent: 'writer', kind: 'ask', name: null, input: 'Facts about {{input.topic}}', files: [] },
      { id: 'script', agent: 'writer', kind: 'ask', name: null, input: 'Script from {{steps.research.output}}', files: [] },
    ],
    output: '{{steps.script.output}}',
    allow: [],
    schedule: null,
  });
});

test('everything the page loads comes from here, so it works offline', async (t) => {
  const app = await boot(t);
  const html = await (await app.get('/')).text();
  const css = await (await app.get('/page/page.css')).text();
  const linked = [...html.matchAll(/(?:href|src)="(?!data:|#)([^"]+)"/g)].map((match) => match[1]);
  const fonts = [...css.matchAll(/url\(["']?([^"')]+)/g)].map((match) => `/page/${match[1]}`);
  assert.ok(linked.length >= 2 && fonts.length === 3, JSON.stringify([linked, fonts]));
  for (const route of [...linked, ...fonts]) {
    assert.match(route, /^\/page\//);
    assert.equal((await app.get(route)).status, 200, route);
  }
  const script = await app.get('/page/page.js');
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await app.get('/page/../server.mjs')).status, 404);
  assert.equal((await app.get('/page/%2e%2e/server.mjs')).status, 404);
});

test('runs a pipeline, lists runs and shows a step', async (t) => {
  const app = await boot(t, { script: { maker: [...ASKS.maker, 'more', 'again'] } });

  const first = await app.submit('write', { topic: 'otters' });
  const run = await app.until(first, 'done');
  assert.equal(run.output, 'the script');

  const second = await app.submit('write', { topic: 'seals' });
  await app.until(second, 'done');
  assert.deepEqual((await app.json('/api/pipeline-runs')).body.map((r) => r.id), [second, first]);
  assert.deepEqual((await app.json('/api/pipeline-runs?limit=1')).body.map((r) => r.id), [second]);
  assert.deepEqual((await app.json('/api/pipeline-runs?limit=1e300')).body.map((r) => r.id), [second, first]);

  const events = await app.json(`/api/pipeline-runs/${first}/steps/research/events`);
  assert.equal(events.status, 200);
  assert.ok(events.body.events.some((e) => e.type === 'answer' && e.text === 'three facts'));
  assert.deepEqual((await app.json(`/api/pipeline-runs/${first}/steps/research/files`)).body, { files: [] });
});

test('refuses unknown pipelines, bad input, bad bodies and unknown runs', async (t) => {
  const app = await boot(t);
  const start = '/api/pipelines/write/runs';

  assert.deepEqual(code(await app.post('/api/pipelines/nope/runs', { input: {} })), [404, 'unknown_pipeline']);
  assert.deepEqual(code(await app.post(start, { input: {} })), [400, 'invalid_input']);
  assert.deepEqual(code(await app.post(start, {})), [400, 'invalid_input']);
  assert.deepEqual(code(await app.post(start, '{ nope')), [400, 'invalid_body']);
  assert.deepEqual(code(await app.post(start, '[]')), [400, 'invalid_body']);

  for (const route of [`/api/pipeline-runs/${MISSING}`, `/api/pipeline-runs/${MISSING}/steps/one/events`]) {
    assert.deepEqual(code(await app.json(route)), [404, 'unknown_run']);
  }
  for (const [action, body] of [['retry', {}], ['signoff', { decision: 'signed', questionId: 'x' }], ['answer', { value: 'x', questionId: 'x' }]]) {
    assert.deepEqual(code(await app.post(`/api/pipeline-runs/${MISSING}/${action}`, body)), [404, 'unknown_run']);
  }
  assert.deepEqual((await app.json('/api/pipeline-runs')).body, []);
});

test('every POST must be JSON', async (t) => {
  const app = await boot(t);
  const routes = [
    '/api/pipelines/write/runs',
    `/api/pipeline-runs/${MISSING}/retry`,
    `/api/pipeline-runs/${MISSING}/signoff`,
    `/api/pipeline-runs/${MISSING}/answer`,
    '/anything',
  ];
  for (const route of routes) {
    for (const [body, type] of [[undefined, null], ['input=1', 'application/x-www-form-urlencoded'], ['{}', 'text/plain']]) {
      assert.deepEqual(code(await app.post(route, body, type)), [415, 'json_only'], `${route} ${type}`);
    }
  }
  assert.deepEqual((await app.json('/api/pipeline-runs')).body, []);
});

test('signs off a waiting step', async (t) => {
  const app = await boot(t);
  const id = await app.submit('publish', {});
  const waiting = await app.until(id, 'waiting');
  assert.equal(waiting.steps[0].waiting.kind, 'signoff');
  const route = `/api/pipeline-runs/${id}`;
  const questionId = waiting.steps[0].waiting.id;
  const signed = { decision: 'signed', questionId };

  assert.deepEqual(code(await app.post(`${route}/answer`, { value: 'signed', questionId })), [409, 'not_waiting']);
  assert.deepEqual(code(await app.post(`${route}/signoff`, { decision: 'yes', questionId })), [400, 'invalid_body']);
  for (const wrong of [undefined, null, 5, ['x']]) {
    assert.deepEqual(code(await app.post(`${route}/signoff`, { ...signed, questionId: wrong })), [400, 'invalid_body']);
  }
  assert.deepEqual(code(await app.post(`${route}/signoff`, { ...signed, questionId: MISSING })), [409, 'stale_question']);
  assert.deepEqual(code(await app.post(`${route}/retry`, {})), [409, 'not_failed']);
  assert.equal((await app.post(`${route}/signoff`, signed)).status, 200);
  assert.deepEqual((await app.until(id, 'done')).output, { published: true });
  assert.deepEqual(code(await app.post(`${route}/signoff`, signed)), [409, 'not_waiting']);
});

test('a second click does not sign off the next question', async (t) => {
  const app = await boot(t);
  const id = await app.submit('publish-twice', {});
  const signoff = (questionId) => app.post(`/api/pipeline-runs/${id}/signoff`, { decision: 'signed', questionId });
  const first = (await app.until(id, 'waiting')).steps[0].waiting.id;
  assert.equal((await signoff(first)).status, 200);

  const second = (await app.until(id, 'waiting')).steps[0].waiting.id;
  assert.notEqual(second, first);
  assert.deepEqual(code(await signoff(first)), [409, 'stale_question']);
  assert.equal((await app.json(`/api/pipeline-runs/${id}`)).body.status, 'waiting');
  assert.equal((await signoff(second)).status, 200);
  await app.until(id, 'done');
});

test('a denied step fails and can be retried', async (t) => {
  const app = await boot(t);
  const id = await app.submit('publish', {});
  const questionId = (await app.until(id, 'waiting')).steps[0].waiting.id;
  const route = `/api/pipeline-runs/${id}`;

  assert.equal((await app.post(`${route}/signoff`, { decision: 'denied', questionId })).status, 200);
  await app.until(id, 'failed');
  assert.equal((await app.post(`${route}/retry`, {})).status, 202);
  assert.equal((await app.until(id, 'waiting')).steps[0].attempts.length, 2);
});

test('answers a question', async (t) => {
  const script = { maker: [{ title: 'A' }], checker: [{ approved: false, feedback: 'no' }] };
  const app = await boot(t, { script });
  const id = await app.submit('title', {});
  const waiting = await app.until(id, 'waiting');
  assert.equal(waiting.steps[0].waiting.kind, 'input');
  const route = `/api/pipeline-runs/${id}`;
  const questionId = waiting.steps[0].waiting.id;
  const value = { title: 'Otters' };

  assert.deepEqual(code(await app.post(`${route}/signoff`, { decision: 'signed', questionId })), [409, 'not_waiting']);
  assert.deepEqual(code(await app.post(`${route}/answer`, { questionId })), [400, 'invalid_body']);
  assert.deepEqual(code(await app.post(`${route}/answer`, { value })), [400, 'invalid_body']);
  assert.deepEqual(code(await app.post(`${route}/answer`, { value, questionId: MISSING })), [409, 'stale_question']);
  assert.equal((await app.post(`${route}/answer`, { value, questionId })).status, 200);
  assert.deepEqual((await app.until(id, 'done')).output, { title: 'Otters' });
});

test('with two questions open, an answer only counts for its own', async (t) => {
  const app = await boot(t);
  const id = await app.submit('mixed', {});
  const route = `/api/pipeline-runs/${id}`;
  let steps;
  for (let i = 0; i < 400 && !steps?.every((step) => step.waiting); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    steps = (await app.json(route)).body.steps;
  }
  const [ok, publish] = steps.map((step) => step.waiting.id);
  assert.deepEqual(code(await app.post(`${route}/approval`, { decision: 'approved', questionId: publish })), [409, 'not_waiting']);
  assert.deepEqual(code(await app.post(`${route}/signoff`, { decision: 'signed', questionId: ok })), [409, 'not_waiting']);
  assert.deepEqual(code(await app.post(`${route}/approval`, { decision: 'yes', questionId: ok })), [400, 'invalid_body']);
  assert.equal((await app.post(`${route}/approval`, { decision: 'approved', questionId: ok })).status, 200);
  assert.equal((await app.post(`${route}/signoff`, { decision: 'signed', questionId: publish })).status, 200);
  assert.equal((await app.until(id, 'done')).output, 'Look at this');
});

test('a run can be stopped, changed and run again in parts', async (t) => {
  const app = await boot(t, { script: { maker: ['facts', 'script', 'again'] } });
  const id = await app.submit('write', { topic: 'otters' });
  const route = `/api/pipeline-runs/${id}`;
  await app.until(id, 'done');
  // The runner lets go of a run just after it has ended.
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(code(await app.post(`${route}/stop`, {})), [409, 'not_running']);
  assert.deepEqual(code(await app.post(`${route}/rerun`, { mode: 'changed' })), [409, 'nothing_changed']);
  assert.deepEqual(code(await app.post(`${route}/rerun`, { mode: 'only' })), [400, 'invalid_body']);
  assert.deepEqual(code(await app.post(`${route}/rerun`, { mode: 'only', step: 'nope' })), [404, 'unknown_step']);
  assert.deepEqual(code(await app.post(`${route}/steps/research/output`, { value: ' ' })), [400, 'invalid_body']);
  assert.deepEqual(code(await app.post(`${route}/steps/research/version`, { version: 7 })), [404, 'unknown_version']);
  assert.deepEqual(code(await app.post(`${route}/steps/research/accept`, {})), [409, 'not_failed']);
  assert.equal((await app.post(`${route}/steps/research/output`, { value: 'mine' })).status, 200);
  assert.deepEqual((await app.json(route)).body.steps.map((step) => step.changed), [false, true]);
  assert.equal((await app.post(`${route}/rerun`, { mode: 'changed' })).status, 202);
  for (let i = 0; i < 400 && (await app.json(route)).body.output !== 'again'; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await app.json(route)).body.output, 'again');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await app.post(`${route}/update`, {})).status, 200);

  const waiting = await app.submit('publish', {});
  await app.until(waiting, 'waiting');
  assert.deepEqual(code(await app.post(`/api/pipeline-runs/${waiting}/rerun`, { mode: 'changed' })), [409, 'run_busy']);
  assert.equal((await app.post(`/api/pipeline-runs/${waiting}/stop`, {})).status, 202);
  await app.until(waiting, 'stopped');
});

test('lists and serves the files of a step', async (t) => {
  const app = await boot(t);
  const id = await app.submit('files', {});
  const run = await app.until(id, 'done');
  const step = `/api/pipeline-runs/${id}/steps/one`;
  const file = (name, options) => app.get(`${step}/file?path=${encodeURIComponent(name)}`, options);

  const { files } = (await app.json(`${step}/files`)).body;
  assert.deepEqual(files.map((f) => f.path), ['.hidden', 'PIC.PNG', 'a%20b #1.txt', 'image.svg', 'out/clip.mp4', 'page.html']);
  assert.equal(files[0].size, 10);

  const part = await file('out/clip.mp4', { headers: { range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '0123');
  assert.equal(part.headers.get('content-disposition'), 'inline');
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.equal(part.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await file('out/clip.mp4', { headers: { range: 'bytes=50-' } })).status, 416);
  assert.equal((await file('PIC.PNG')).headers.get('content-disposition'), 'inline');

  for (const name of ['page.html', 'image.svg', '.hidden', 'a%20b #1.txt']) {
    const res = await file(name);
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get('content-disposition'), /^attachment/, name);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
    assert.equal(await res.text(), '0123456789', name);
  }

  const outside = path.join(app.dir, 'agents/maker/AGENT.md');
  for (const name of ['../../AGENT.md', outside, 'link.md', 'out', 'missing.txt', '']) {
    const res = await file(name);
    assert.equal(res.status, 404, name);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
  }
  assert.equal((await app.get(`${step}/file`)).status, 404);
  assert.deepEqual(code(await app.json(`/api/pipeline-runs/${id}/steps/nope/files`)), [404, 'unknown_step']);

  await fs.rm(path.join(app.dir, 'data/agents/maker/bench/jobs', run.steps[0].runId), { recursive: true });
  assert.deepEqual(code(await app.json(`${step}/files`)), [410, 'files_expired']);
  assert.deepEqual(code(await app.json(`${step}/file?path=page.html`)), [410, 'files_expired']);
});

test('the events of a step have those of each round and review, once each', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, { 'pipelines/reviewed.yaml': 'name: reviewed\nsteps:\n  - id: one\n    agent: writer\n    ask: Write\n    review: true\n' });
  const app = await boot(t, { dir, script: { maker: ['long', 'FAIL\nToo long', 'short', 'PASS', 'plain'] } });
  const id = await app.submit('reviewed', {});
  const [step] = (await app.until(id, 'done')).steps;
  const { events } = (await app.json(`/api/pipeline-runs/${id}/steps/one/events`)).body;
  const answers = events.filter((event) => event.type === 'answer').map((event) => [event.runId, event.text]);
  assert.deepEqual(answers.sort(), [
    [step.attempts[0], 'long'], [step.reviewRuns[0], 'FAIL\nToo long'], [step.attempts[1], 'short'], [step.reviewRuns[1], 'PASS'],
  ].sort());
  assert.equal(new Set(events.map((event) => event.runId + ' ' + event.seq)).size, events.length);
});

test('a step that has not run yet has no events and no files', async (t) => {
  const app = await boot(t, { script: { maker: [{ throw: { message: 'down' } }] } });
  const id = await app.submit('write', { topic: 'otters' });
  await app.until(id, 'failed');
  const step = `/api/pipeline-runs/${id}/steps/script`;

  assert.deepEqual((await app.json(`${step}/events`)).body, { events: [] });
  assert.deepEqual((await app.json(`${step}/files`)).body, { files: [] });
  assert.equal((await app.get(`${step}/file?path=a`)).status, 404);
});

test('sends runs and step events live', async (t) => {
  const app = await boot(t, { script: ASKS });
  const abort = new AbortController();
  t.after(() => abort.abort());
  const res = await app.get('/api/pulse', { signal: abort.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();

  const id = await app.submit('write', { topic: 'otters' });
  let text = '';
  const events = () =>
    text
      .split('\n\n')
      .slice(0, -1)
      .flatMap((frame) => frame.match(/^data: (.*)$/m)?.[1] ?? [])
      .map((data) => JSON.parse(data));
  while (!events().some((e) => e.type === 'pipeline' && e.run.status === 'done')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    text += value;
  }

  const seen = events();
  assert.ok(seen.every((e) => e.runId === id));
  const answer = seen.find((e) => e.type === 'step' && e.event.type === 'answer');
  assert.equal(answer.stepId, 'research');
  assert.equal(answer.event.text, 'three facts');
});

test('keeps all history under data/ and nothing under agents/', async (t) => {
  const dir = await makeProject();
  const inAgents = async () => (await fs.readdir(path.join(dir, 'agents'), { recursive: true })).sort();
  const before = await inAgents();
  const app = await boot(t, { dir });
  const id = await app.submit('files', {});
  const run = await app.until(id, 'done');

  for (const rel of [
    'data/pipeotter.db',
    'data/agents/writer/pipeotter.db',
    'data/agents/maker/pipeotter.db',
    `data/agents/maker/bench/jobs/${run.steps[0].runId}/page.html`,
  ]) {
    assert.ok(existsSync(path.join(dir, rel)), rel);
  }
  assert.deepEqual(await inAgents(), before);
});

test('goes on with a waiting run after a restart', async (t) => {
  const first = await boot(t);
  const id = await first.submit('publish', {});
  await first.until(id, 'waiting');
  await Promise.all([first.stop(), first.stop()]);
  await first.stop();

  const app = await boot(t, { dir: first.dir });
  await app.until(id, 'waiting');
  const deadline = Date.now() + 5000;
  let res;
  do {
    const questionId = (await app.json(`/api/pipeline-runs/${id}`)).body.steps[0].waiting?.id ?? 'none';
    res = await app.post(`/api/pipeline-runs/${id}/signoff`, { decision: 'signed', questionId });
  } while (res.status === 409 && Date.now() < deadline);
  assert.equal(res.status, 200);
  await app.until(id, 'done');
});

test('a project with problems does not start', async () => {
  const dir = await makeProject();
  await fs.writeFile(path.join(dir, 'pipelines/bad.yaml'), 'name: bad\n');

  await assert.rejects(startProject({ dir, drivers: [mockBrain()], env: {} }), {
    name: 'AgentInvalid',
    problems: ['pipelines/bad.yaml: needs at least one step'],
  });
  assert.equal(existsSync(path.join(dir, 'data')), false);
});

/** A port that was free a moment ago, or one that is taken until the test ends. */
async function freePort(t, { taken = false } = {}) {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  if (taken) t.after(() => server.close());
  else await new Promise((resolve) => server.close(resolve));
  return port;
}

/** @param {() => unknown} look */
async function eventually(look) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Make the `slow` tool wait; each call adds the function that lets it go on. */
function holdSlowTool(t) {
  const calls = [];
  globalThis.slowTool = () => new Promise((resolve) => calls.push(resolve));
  t.after(() => delete globalThis.slowTool);
  return calls;
}

const DATABASES = ['data/pipeotter.db', 'data/agents/maker/pipeotter.db', 'data/agents/writer/pipeotter.db'];
// Closing the last connection of a database removes its write-ahead log.
const isOpen = (dir, rel) => existsSync(path.join(dir, `${rel}-wal`));

/**
 * A project with this `maxActive`, whose `slow` runs stay at work until let go.
 * @param {import('node:test').TestContext} t
 * @param {number} maxActive
 * @param {Record<string, string>} [files]
 */
async function bootSlow(t, maxActive, files = {}) {
  const calls = holdSlowTool(t);
  const dir = await makeProject();
  await writeFiles(dir, { 'pipeotter.config.mjs': `export default { maxActive: ${maxActive} };\n`, ...files });
  const app = await boot(t, { dir });
  const stepOf = async (id) => (await app.json(`/api/pipeline-runs/${id}`)).body.steps[0];
  /** Three runs of one pipeline. */
  const three = async (name = 'slow') => [await app.submit(name, {}), await app.submit(name, {}), await app.submit(name, {})];
  const finish = async (ids) => {
    let done = 0;
    await eventually(async () => {
      while (done < calls.length) calls[done++]();
      const runs = await Promise.all(ids.map((id) => app.json(`/api/pipeline-runs/${id}`)));
      return runs.every((run) => run.body.status === 'done');
    });
  };
  return { ...app, calls, stepOf, three, finish };
}

const ONE_AT_A_TIME = 'export default { cycle: { maxStepRejects: 0 }, runs: { concurrency: 1 } };\n';

test('agents of a project work on as many steps at once as it has runs at work', async (t) => {
  const app = await bootSlow(t, 3);
  const ids = await app.three();

  await eventually(() => app.calls.length === 3);
  for (const id of ids) {
    const step = await app.stepOf(id);
    assert.equal(step.status, 'running');
    assert.notEqual(step.inLine, true);
  }
  await app.finish(ids);
});

test('a project may let only one run work at a time', async (t) => {
  const app = await bootSlow(t, 1);
  const ids = await app.three();

  await eventually(() => app.calls.length === 1);
  assert.equal((await app.json(`/api/pipeline-runs/${ids[1]}`)).body.status, 'queued');
  await app.finish(ids);
});

test('an agent that says how many runs it works on keeps to that', async (t) => {
  const app = await bootSlow(t, 3, { 'agents/maker/agent.config.mjs': ONE_AT_A_TIME });
  const ids = await app.three();

  await eventually(async () => {
    const steps = await Promise.all(ids.map(app.stepOf));
    return app.calls.length === 1 && steps.filter((step) => step.inLine === true).length === 2;
  });
  await app.finish(ids);
});

for (const [title, files, atOnce] of [
  ['with default settings', {}, 3],
  ['that sets only its own concurrency', { 'agents/maker/agent.config.mjs': ONE_AT_A_TIME }, 1],
]) {
  test(`many steps handed at once to an agent ${title} wait in line, and none fails`, async (t) => {
    const app = await bootSlow(t, 3, {
      ...files,
      'pipelines/signed.yaml': 'name: signed\nsteps:\n  - id: ok\n    approve: Good?\n  - id: work\n    agent: maker\n    workflow: slow\n',
    });
    const ids = [];
    for (let i = 0; i < 30; i += 1) ids.push(await app.submit('signed', {}));
    const runs = () => ids.map((id) => app.runner.get(id));
    await eventually(() => runs().every((run) => run.status === 'waiting'));
    for (const run of runs()) app.runner.answer(run.id, { decision: 'approved' }, run.steps[0].waiting.id);

    await eventually(() => app.calls.length === atOnce && runs().every((run) => run.steps[1].status !== 'pending'));
    assert.deepEqual(runs().map((run) => run.error).filter(Boolean), []);
    assert.equal(runs().filter((run) => run.steps[1].inLine).length, 30 - atOnce);
    await app.finish(ids);
  });
}

test('an agent that says how many steps may wait in line keeps to that', async (t) => {
  const app = await bootSlow(t, 3, {
    'agents/maker/agent.config.mjs': ONE_AT_A_TIME.replace('concurrency: 1', 'concurrency: 1, maxQueue: 1'),
  });
  const [first, second, third] = await app.three();

  assert.equal((await app.until(third, 'failed')).error.message, 'step "one": queue is full');
  await app.finish([first, second]);
});

test('two steps side by side on one agent both work, also with room for one run', async (t) => {
  const app = await bootSlow(t, 1, {
    'pipelines/pair.yaml': `${flow('pair', 'slow')}  - id: two\n    agent: maker\n    beside: true\n    workflow: slow\n`,
  });
  const id = await app.submit('pair', {});

  await eventually(() => app.calls.length === 2);
  const { steps } = app.runner.get(id);
  assert.deepEqual(steps.map((step) => [step.status, step.inLine]), [['running', false], ['running', false]]);
  await app.finish([id]);
});

for (const [title, config, atOnce] of [
  ['gets the limit of the project', null, 3],
  ['keeps its own limit', ONE_AT_A_TIME, 1],
]) {
  test(`an agent added while the project runs ${title}`, async (t) => {
    const app = await bootSlow(t, 3);
    const added = {
      'agents/extra/AGENT.md': '---\nformat: 1\nname: extra\n---\nYou wait.\n',
      'agents/extra/workflows/slow/workflow.mjs': MAKER_FILES['workflows/slow/workflow.mjs'],
      'agents/extra/tools/slow/tool.mjs': MAKER_FILES['tools/slow/tool.mjs'],
      'pipelines/later.yaml': flow('later', 'slow').replace('agent: maker', 'agent: extra'),
    };
    if (config) added['agents/extra/agent.config.mjs'] = config;
    await writeFiles(app.dir, added);
    await app.reload();
    const ids = await app.three('later');

    await eventually(async () => {
      const steps = await Promise.all(ids.map(app.stepOf));
      return app.calls.length === atOnce && steps.filter((step) => step.inLine === true).length === 3 - atOnce;
    });
    await app.finish(ids);
  });
}

test('a taken port starts nothing', async (t) => {
  const dir = await makeProject();
  const port = await freePort(t, { taken: true });

  await assert.rejects(startProject({ dir, drivers: [mockBrain()], config: { port }, env: {} }), {
    code: 'EADDRINUSE',
  });
  assert.deepEqual(await fs.readdir(path.join(dir, 'data')), ['lock.db']);
});

test('a failed start does not run the work a stopped project left', async (t) => {
  const calls = holdSlowTool(t);
  const first = await boot(t);
  const id = await first.submit('slow', {});
  await eventually(() => calls.length === 1);
  await first.stop();
  const port = await freePort(t, { taken: true });
  const options = { dir: first.dir, drivers: [mockBrain()], env: {} };

  await assert.rejects(startProject({ ...options, config: { port } }), { code: 'EADDRINUSE' });
  assert.equal(calls.length, 1);
  // The run that was in flight ends now; nothing may throw.
  calls[0]();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const app = await boot(t, { dir: first.dir });
  await eventually(() => calls.length === 2);
  calls[1]();
  assert.deepEqual((await app.until(id, 'done')).output, { waited: true });
});

/** Hold the second read of an agent's AGENT.md, which is the one its start makes. */
function holdAgent(t, name) {
  const readFile = fs.readFile;
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.mock.method(fs, 'readFile', async (file, ...rest) => {
    if (String(file).endsWith(path.join(name, 'AGENT.md')) && ++reads === 2) await gate;
    return readFile(file, ...rest);
  });
  return release;
}

test('answers 503 until the project has started', async (t) => {
  const dir = await makeProject();
  const release = holdAgent(t, 'writer');
  const port = await freePort(t);
  const url = `http://127.0.0.1:${port}`;
  const starting = startProject({ dir, drivers: [mockBrain()], config: { port }, env: {} });
  t.after(async () => (await starting).stop());

  const early = await eventually(() => fetch(`${url}/api/project`).catch(() => null));
  assert.equal(early.status, 503);
  assert.equal((await early.json()).error, 'starting');
  release();
  await starting;
  assert.equal(early.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal((await fetch(`${url}/api/project`)).status, 200);
});

test('an agent that fails to start stops the others and frees the port', async (t) => {
  const dir = await makeProject();
  const port = await freePort(t);
  // `writer` starts after `maker`, and cannot make its folder.
  await fs.mkdir(path.join(dir, 'data/agents'), { recursive: true });
  await fs.writeFile(path.join(dir, 'data/agents/writer'), '');

  await assert.rejects(startProject({ dir, drivers: [mockBrain()], config: { port }, env: {} }), {
    code: 'EEXIST',
  });
  assert.ok(existsSync(path.join(dir, 'data/agents/maker/pipeotter.db')));
  assert.equal(isOpen(dir, 'data/agents/maker/pipeotter.db'), false);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

test('stop attempts every close and then reports the first failure', async (t) => {
  const dir = await makeProject();
  const app = await startProject({ dir, drivers: [mockBrain()], listen: false, env: {} });
  assert.ok(DATABASES.every((rel) => isOpen(dir, rel)));
  const close = DatabaseSync.prototype.close;
  let closes = 0;
  t.mock.method(DatabaseSync.prototype, 'close', function failFirst() {
    close.call(this);
    closes += 1;
    if (closes === 1) throw new Error('cannot close');
  });

  await assert.rejects(app.stop(), /cannot close/);
  // Each database, and the project's lock.
  assert.equal(closes, DATABASES.length + 1);
  assert.deepEqual(DATABASES.filter((rel) => isOpen(dir, rel)), []);
  // The failure is reported again, not hidden, by the cleanup's second call.
  await assert.rejects(app.stop(), /cannot close/);
});

test('a run folder that is not there yet is empty while the agent run is open', async (t) => {
  const calls = holdSlowTool(t);
  const app = await boot(t);
  const id = await app.submit('slow', {});
  await eventually(() => calls.length === 1);
  const { steps } = (await app.json(`/api/pipeline-runs/${id}`)).body;
  await fs.rm(path.join(app.dir, 'data/agents/maker/bench/jobs', steps[0].runId), { recursive: true });

  const files = await app.json(`/api/pipeline-runs/${id}/steps/one/files`);
  assert.deepEqual([files.status, files.body], [200, { files: [] }]);
  calls[0]();
  await app.until(id, 'done');
});

test('a run folder swapped for a link elsewhere is not served', async (t) => {
  const app = await boot(t);
  const id = await app.submit('files', {});
  const run = await app.until(id, 'done');
  const folder = path.join(app.dir, 'data/agents/maker/bench/jobs', run.steps[0].runId);
  await fs.rm(folder, { recursive: true });
  await fs.symlink(path.join(app.dir, 'agents/maker'), folder, 'junction');
  const step = `/api/pipeline-runs/${id}/steps/one`;

  for (const route of [`${step}/files`, `${step}/file?path=AGENT.md`]) {
    assert.deepEqual(code(await app.json(route)), [410, 'files_expired']);
  }
});

test('a listing that fails for another reason is a logged 500', async (t) => {
  const app = await boot(t);
  const id = await app.submit('files', {});
  const run = await app.until(id, 'done');
  const locked = path.join(app.dir, 'data/agents/maker/bench/jobs', run.steps[0].runId, 'out');
  const route = `/api/pipeline-runs/${id}/steps/one/files`;
  const logged = [];
  await fs.chmod(locked, 0o000);
  t.mock.method(process.stderr, 'write', (line) => logged.push(String(line)));
  // Put back here: the temp folder is removed before later `after` hooks run.
  const res = await app.json(route).finally(() => fs.chmod(locked, 0o755));
  t.mock.restoreAll();
  assert.deepEqual(code(res), [500, 'internal']);
  assert.equal(res.body.message, 'internal error');
  const entry = JSON.parse(logged.find((line) => line.includes('request failed')));
  assert.equal(entry.level, 'error');
  assert.equal(entry.path, route);
  assert.match(entry.message, /EACCES/);
});

test('the env given decides the host', async (t) => {
  const before = process.env.PIPEOTTER_HOST;
  process.env.PIPEOTTER_HOST = '0.0.0.0';
  t.after(() => {
    if (before === undefined) delete process.env.PIPEOTTER_HOST;
    else process.env.PIPEOTTER_HOST = before;
  });

  const app = await boot(t);
  assert.match(app.url, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(app.project.config.host, '127.0.0.1');
});

/**
 * Open the project in a second process. On SIGTERM it takes `stopMs` to stop.
 * @param {import('node:test').TestContext} t
 */
async function openElsewhere(t, dir, { stopMs = 0 } = {}) {
  const runtime = pathToFileURL(fileURLToPath(new URL('../src/index.mjs', import.meta.url)));
  const script = `
    import { startProject } from '${runtime}';
    const app = await startProject({ dir: process.argv[1], drivers: [], listen: false, env: {} });
    process.on('SIGTERM', () => setTimeout(() => app.stop().then(() => process.exit(0)), ${stopMs}));
    setInterval(() => {}, 1000);
    console.log('open');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PIPEOTTER_LOG: 'error', NODE_NO_WARNINGS: '1' },
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => {
    child.kill('SIGKILL');
    return exited;
  });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', (status) => reject(new Error(`second process exited ${status}`)));
  });
  return { child, exited };
}

const OPEN = {
  code: 'project_open',
  message: 'this project is already open in another Pipeotter. Use that one, or stop it first.',
};

test('only one process may open a project, and a killed one leaves no lock', async (t) => {
  const dir = await makeProject();
  const port = await freePort(t);
  const options = { dir, drivers: [mockBrain()], config: { port }, env: {} };
  const other = await openElsewhere(t, dir);

  const began = Date.now();
  await assert.rejects(startProject(options), OPEN);
  assert.ok(Date.now() - began >= 2500, 'it waits for the other one to stop');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'the port was not bound');

  other.child.kill('SIGKILL');
  await other.exited;
  const app = await startProject(options);
  await app.stop();
});

test('waits for a process that is stopping, as when dev restarts', async (t) => {
  const dir = await makeProject();
  const other = await openElsewhere(t, dir, { stopMs: 500 });

  other.child.kill('SIGTERM');
  const app = await startProject({ dir, drivers: [mockBrain()], listen: false, env: {} });
  await app.stop();
});

test('a failed start gives the project up again', async (t) => {
  const dir = await makeProject();
  const port = await freePort(t, { taken: true });
  await assert.rejects(startProject({ dir, drivers: [mockBrain()], config: { port }, env: {} }), {
    code: 'EADDRINUSE',
  });

  await openElsewhere(t, dir);
});

test('requireIdle refuses an unfinished run before any agent starts', async (t) => {
  const calls = holdSlowTool(t);
  const first = await boot(t);
  const id = await first.submit('slow', {});
  await eventually(() => calls.length === 1);
  await first.stop();
  const options = { dir: first.dir, drivers: [mockBrain()], listen: false, env: {} };

  await assert.rejects(startProject({ ...options, requireIdle: true }), {
    code: 'unfinished_run',
    message: 'an earlier run is not finished. Open it with: pipeotter start',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(DATABASES.filter((rel) => isOpen(first.dir, rel)), []);

  // The run is as it was left, and the project is free to open.
  const app = await boot(t, { dir: first.dir });
  await eventually(() => calls.length === 2);
  calls[1]();
  await app.until(id, 'done');
  await app.stop();
  const idle = await startProject({ ...options, requireIdle: true });
  await idle.stop();
});

// ---------- tools a pipeline may use without asking ----------
const PUBLISH_TOOL = MAKER_FILES['tools/publish/tool.mjs'].replace('async run() {', 'async run() { await globalThis.publishTool?.();');
const allow = (file, tools) => ({ [`pipelines/${file}.yaml`]: `${PIPELINES[`${file}.yaml`]}allow: [${tools}]\n` });
/** What the agents recorded about sign-offs of a step. */
const signoffs = async (app, id, step = 'one') =>
  (await app.json(`/api/pipeline-runs/${id}/steps/${step}/events`)).body.events.filter((e) => e.type === 'signoff').map((e) => e.preapproved === true);

test('a pipeline uses the tools in allow without asking, and nothing sent can add to them', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, allow('publish', 'publish'));
  const app = await boot(t, { dir });
  const id = await app.submit('publish', {});
  assert.deepEqual((await app.until(id, 'done')).output, { published: true });
  assert.deepEqual(await signoffs(app, id), [true]);

  // The same agent and tool, from a pipeline that does not allow it.
  const more = { allow: ['publish'], definition: { allow: ['publish'] } };
  const res = await app.post('/api/pipelines/publish-twice/runs', { input: {}, ...more });
  const other = res.body.runId;
  await app.until(other, 'waiting');
  assert.deepEqual(await signoffs(app, other), [false]);
  assert.deepEqual(code(await app.post('/api/pipelines/publish-twice/runs', { input: more })), [400, 'invalid_input']);
});

test('allow covers the tools of that name of every agent in the pipeline', async (t) => {
  const dir = await makeProject();
  const ofWriter = (kind, file) => ({ [`agents/writer/${kind}/publish/${file}`]: MAKER_FILES[`${kind}/publish/${file}`] });
  const both = `${PIPELINES['publish.yaml'].replace('name: publish', 'name: both')}  - id: two
    agent: writer
    workflow: publish
`;
  await writeFiles(dir, { ...ofWriter('tools', 'tool.mjs'), ...ofWriter('workflows', 'workflow.mjs'), 'pipelines/both.yaml': `${both}allow: [publish]\n` });
  const app = await boot(t, { dir });
  const id = await app.submit('both', {});
  await app.until(id, 'done');
  assert.deepEqual([await signoffs(app, id, 'one'), await signoffs(app, id, 'two')], [[true], [true]]);
});

test('after a restart an allowed tool goes on without asking, before the runner is there', async (t) => {
  const calls = [];
  globalThis.publishTool = () => new Promise((resolve) => calls.push(resolve));
  t.after(() => delete globalThis.publishTool);
  const dir = await makeProject();
  await writeFiles(dir, { ...allow('publish', 'publish'), 'agents/maker/tools/publish/tool.mjs': PUBLISH_TOOL });
  const first = await boot(t, { dir });
  const id = await first.submit('publish', {});
  await eventually(() => calls.length === 1);
  await first.stop();

  // `writer` starts after `maker` and before the runner.
  const release = holdAgent(t, 'writer');
  const starting = boot(t, { dir });
  await eventually(() => calls.length === 2);
  release();
  const app = await starting;
  calls[1]();
  await app.until(id, 'done');
  assert.deepEqual(await signoffs(app, id), [true, true]);
});

test('a run keeps the allow list it started with, also over a restart', async (t) => {
  const calls = holdSlowTool(t);
  const dir = await makeProject();
  const steps = `name: later
steps:
  - id: wait
    agent: maker
    workflow: slow
  - id: one
    agent: maker
    workflow: publish
`;
  const write = (tools) => writeFiles(dir, { 'pipelines/later.yaml': `${steps}allow: [${tools}]\n` });
  await write('publish');
  const first = await boot(t, { dir });
  const old = await first.submit('later', {});
  await eventually(() => calls.length === 1);

  await write('');
  await first.reload();
  calls[0]();
  await first.until(old, 'done');
  assert.deepEqual(await signoffs(first, old), [true]);

  const next = await first.submit('later', {});
  await eventually(() => calls.length === 2);
  calls[1]();
  await first.until(next, 'waiting');
  await first.stop();

  // Nor does a longer list reach a run that already waits for a person.
  await write('publish');
  const app = await boot(t, { dir });
  await eventually(async () => (await signoffs(app, next)).length === 2);
  assert.deepEqual(await signoffs(app, next), [false, false]);
  assert.equal((await app.until(next, 'waiting')).steps[1].status, 'waiting');
});

test('an ended run takes over a shorter allow list when nothing else changed', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, allow('publish', 'publish'));
  const app = await boot(t, { dir });
  const id = await app.submit('publish', {});
  await app.until(id, 'done');
  const route = `/api/pipeline-runs/${id}`;

  await writeFiles(dir, allow('publish', ''));
  await app.reload();
  await eventually(async () => (await app.post(`${route}/update`, {})).status === 200);
  const { body } = await app.json(route);
  assert.deepEqual([body.definition.allow, body.status, body.output], [[], 'done', { published: true }]);

  assert.equal((await app.post(`${route}/rerun`, { mode: 'only', step: 'one' })).status, 202);
  await app.until(id, 'waiting');
  assert.deepEqual(await signoffs(app, id), [false]);
});

// ---------- schedules ----------
const NEXT = '2027-01-04T09:00:00.000Z';
const MORNING = '2027-01-04T08:00:00.000Z';
const WRITE_DAILY = { 'pipelines/write.yaml': `${PIPELINES['write.yaml']}schedule: [{ cron: "0 9 * * *", timezone: UTC, input: { topic: otters } }]\n` };
const scheduleOf = (body, name = 'write') => body.pipelines.find((item) => item.name === name).schedule;

test('a schedule starts runs, and can be paused and resumed, also over a restart', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, WRITE_DAILY);
  const { time, until, waiting } = fakeTime(MORNING);
  const first = await boot(t, { dir, time, script: ASKS });
  assert.equal(waiting().length, 1);
  const { body } = await first.json('/api/project');
  assert.deepEqual([scheduleOf(body), scheduleOf(body, 'files')], [{ next: NEXT, paused: false, skipped: null }, null]);

  until(NEXT);
  const [run] = (await first.json('/api/pipeline-runs')).body;
  assert.deepEqual([run.pipeline, run.startedBy, run.input], ['write', 'schedule', { topic: 'otters' }]);
  assert.equal((await first.until(run.id, 'done')).output, 'the script');
  const byHand = (await first.post('/api/pipelines/files/runs', { input: {}, startedBy: 'schedule' })).body.runId;
  assert.equal((await first.until(byHand, 'done')).startedBy, 'person');

  const paused = await first.post('/api/pipelines/write/schedule', { paused: true });
  assert.deepEqual([paused.status, scheduleOf(paused.body.project)], [200, { next: null, paused: true, skipped: null }]);
  assert.equal(waiting().length, 0);
  await first.stop();

  const app = await boot(t, { dir, time });
  assert.equal(scheduleOf((await app.json('/api/project')).body).paused, true);
  assert.equal(waiting().length, 0);
  const resumed = await app.post('/api/pipelines/write/schedule', { paused: false });
  assert.deepEqual(scheduleOf(resumed.body.project), { next: '2027-01-05T09:00:00.000Z', paused: false, skipped: null });
  assert.equal(waiting().length, 1);
  await app.stop();
  assert.equal(waiting().length, 0);
});

test('only a pipeline with a schedule can be paused, and only as JSON that says so', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, WRITE_DAILY);
  const app = await boot(t, { dir, time: fakeTime(MORNING).time });
  const url = (name) => `/api/pipelines/${name}/schedule`;
  assert.deepEqual(code(await app.post(url('nope'), { paused: true })), [404, 'unknown_pipeline']);
  assert.deepEqual(code(await app.post(url('files'), { paused: true })), [409, 'no_schedule']);
  for (const body of [{}, { paused: 'true' }, { paused: null }, []]) {
    assert.deepEqual(code(await app.post(url('write'), body)), [400, 'invalid_body']);
  }
  assert.deepEqual(code(await app.post(url('write'), '{"paused":true}', 'text/plain')), [415, 'json_only']);
  const res = await app.get(url('write'), {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"paused":true}',
  });
  assert.equal(res.status, 403);
  assert.equal(scheduleOf((await app.json('/api/project')).body).paused, false);
});

test('without schedules no timer starts, not even by resuming one', async (t) => {
  const dir = await makeProject();
  await writeFiles(dir, WRITE_DAILY);
  const { time, waiting } = fakeTime(MORNING);
  const app = await boot(t, { dir, time, schedules: false });
  await app.post('/api/pipelines/write/schedule', { paused: true });
  await app.post('/api/pipelines/write/schedule', { paused: false });
  await app.reload();
  assert.equal(waiting().length, 0);
});

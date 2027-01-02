import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { startProject } from '../src/index.mjs';
import { EXAMPLES } from '../src/pipeline/examples.mjs';
import { changeWeb } from '../src/pipeline/edit-text.mjs';

const AGENT = '---\nformat: 1\nname: writer\n---\n# Who you are\nYou write.\n';
const FLOW = 'name: reel\nsteps:\n  - id: write\n    agent: writer\n    ask: Write\n';
const DRAFT = {
  name: 'Otter Facts',
  description: 'Finds facts about otters',
  input: [{ name: 'topic', label: 'Which otter' }],
  agents: [
    { name: 'scout', about: '# Who you are\nYou look things up.', web: true },
    { name: 'writer', about: 'Another writer.' },
    { name: 'idle', about: 'Does nothing.' },
  ],
  steps: [
    { id: 'find', agent: 'scout', kind: 'ask', text: 'Facts about {{input.topic}}\n\nName the page.', mayAsk: true },
    { id: 'write', agent: 'writer', kind: 'ask', text: 'Write: {{steps.find.output}}', review: true },
    { id: 'ok', kind: 'approve', text: '{{steps.write.output}}', backTo: 'write' },
  ],
};

async function open(t, replies = []) {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'agents/writer'), { recursive: true });
  await fs.mkdir(path.join(dir, 'pipelines'));
  await fs.writeFile(path.join(dir, 'agents/writer/AGENT.md'), AGENT);
  await fs.writeFile(path.join(dir, 'pipelines/reel.yaml'), FLOW);
  const calls = [];
  const left = [...replies];
  const brain = {
    name: 'claude-code',
    async ask(req) {
      calls.push(req);
      const reply = left.shift();
      const value = typeof reply === 'function' ? await reply(req) : reply;
      if (value instanceof Error) throw value;
      return { text: typeof value === 'string' ? value : JSON.stringify(value), session: null, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
    },
  };
  const app = await startProject({ dir, drivers: [brain], config: { port: 0 }, env: {} });
  t.after(() => app.stop());
  const post = async (url, body, options) => {
    const res = await fetch(app.url + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...options });
    return { status: res.status, body: await res.json() };
  };
  const files = async () => (await fs.readdir(dir, { recursive: true })).filter((file) => /^(agents|pipelines).*\.(md|yaml)$/.test(file)).sort();
  const project = async () => (await fetch(`${app.url}/api/project`)).json();
  return { app, dir, calls, post, files, project };
}
const code = ({ status, body }) => [status, body.error];

test('a draft writes nothing until it is saved, and one undo takes all of it back', async (t) => {
  const { post, files, calls, dir, project } = await open(t, [DRAFT]);
  const before = await files();
  const { status, body } = await post('/api/drafts', { text: 'Otter facts, please' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.costUsd, 0.01);
  // The writer that exists is used as it is, and an agent without a step is left out.
  assert.deepEqual([body.draft.name, body.draft.agents.map((agent) => agent.name)], ['otter-facts', ['scout']]);
  assert.match(calls[0].prompt, /You write\.[\s\S]*reel[\s\S]*Otter facts, please/);
  assert.deepEqual([calls[0].hands, calls[0].web], ['none', undefined]);
  assert.deepEqual(await files(), before);

  const saved = await post('/api/drafts/save', { draft: body.draft });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const made = saved.body.project.pipelines.find((item) => item.name === 'otter-facts');
  assert.deepEqual(made.steps.map((step) => step.kind), ['ask', 'ask', 'approve']);
  assert.deepEqual(made.steps.map((step) => step.review), [undefined, true, undefined]);
  assert.equal(made.steps[0].input, DRAFT.steps[0].text);
  assert.match(await fs.readFile(path.join(dir, 'agents/scout/AGENT.md'), 'utf8'), /\nweb: true\n---\n# Who you are\nYou look/);
  assert.equal(saved.body.project.agents.find((agent) => agent.name === 'scout').model, 'claude-code/opus');
  assert.match(await fs.readFile(path.join(dir, 'agents/writer/AGENT.md'), 'utf8'), /You write\./);
  assert.deepEqual(code(await post('/api/drafts/save', { draft: body.draft })), [409, 'name_taken']);

  assert.equal((await post(`/api/edits/${(await project()).undo.id}/undo`, {})).status, 200);
  assert.deepEqual(await files(), before);
});

test('a draft that does not work is tried once more with what was wrong', async (t) => {
  const broken = { ...DRAFT, steps: [{ ...DRAFT.steps[0], text: '{{steps.later.output}}' }] };
  const { post, calls } = await open(t, [broken, DRAFT, 'not json', broken]);
  const { body } = await post('/api/drafts', { text: 'x', previous: DRAFT, notes: 'Shorter' });
  assert.equal(body.costUsd, 0.02);
  assert.match(calls[0].prompt, /earlier draft[\s\S]*Shorter/);
  assert.match(calls[1].prompt, /could not be used[\s\S]*steps\.later\.output/);
  assert.deepEqual(code(await post('/api/drafts', { text: 'x' })), [502, 'draft_failed']);
  assert.equal(calls.length, 4);
});

test('a draft stops for a yes only when the job asks for it, and never runs by itself', async (t) => {
  const { post, calls } = await open(t, [DRAFT]);
  assert.equal((await post('/api/drafts', { text: 'x' })).status, 200);
  assert.match(calls[0].system, /"approve": [^\n]*Add one only when the person asks/);
  assert.match(calls[0].system, /cannot start by itself/);
  for (const more of [{ allow: ['send'] }, { schedule: [] }]) {
    assert.deepEqual(code(await post('/api/drafts/save', { draft: { ...DRAFT, ...more } })), [400, 'not_valid']);
  }
});

test('a review on a step that cannot have one is sent back to Claude', async (t) => {
  const broken = { ...DRAFT, steps: [...DRAFT.steps.slice(0, 2), { ...DRAFT.steps[2], review: true }] };
  const { post, calls } = await open(t, [broken, DRAFT]);
  assert.equal((await post('/api/drafts', { text: 'x' })).status, 200);
  assert.match(calls[0].system, /review: true/);
  assert.match(calls[1].prompt, /review only goes with ask or skill/);
});

test('only one draft at a time, and it stops when the page goes away', async (t) => {
  let signal;
  const hang = (req) => new Promise((_resolve, reject) => {
    signal = req.signal;
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const { post } = await open(t, [hang, DRAFT]);
  const page = new AbortController();
  const first = post('/api/drafts', { text: 'x' }, { signal: page.signal }).catch((err) => err.name);
  while (!signal) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(code(await post('/api/drafts', { text: 'x' })), [409, 'draft_busy']);
  page.abort();
  assert.equal(await first, 'AbortError');
  while (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await post('/api/drafts', { text: 'x' })).status, 200);
});

test('a draft cannot write anywhere else or hold anything else', async (t) => {
  const { post, files } = await open(t);
  const before = await files();
  const draft = { ...DRAFT, name: 'ok', agents: [DRAFT.agents[0]] };
  for (const wrong of [
    { ...draft, name: '../../x' },
    { ...draft, agents: [{ name: '../x', about: 'x' }] },
    { ...draft, tools: [] },
    { ...draft, steps: [{ ...draft.steps[0], kind: 'workflow' }] },
    { ...draft, agents: [] },
    { ...draft, agents: [{ name: 'scout', about: '' }], steps: [] },
  ]) {
    assert.deepEqual(code(await post('/api/drafts/save', { draft: wrong })), [400, 'not_valid']);
  }
  assert.deepEqual(code(await post('/api/drafts/save', { draft: { ...draft, agents: [...draft.agents, { name: 'writer', about: 'x' }] } })), [409, 'name_taken']);
  assert.deepEqual(code(await post('/api/drafts', { text: ' ' })), [400, 'invalid_body']);
  assert.deepEqual(code(await post('/api/drafts', { example: 'nope' })), [404, 'unknown_example']);
  assert.deepEqual(await files(), before);
});

test('every example can be saved as it is, also twice', async (t) => {
  const { post, calls, project } = await open(t);
  for (const { name } of [...EXAMPLES, ...EXAMPLES]) {
    const { body } = await post('/api/drafts', { example: name });
    const saved = await post('/api/drafts/save', { draft: body.draft });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }
  assert.equal(calls.length, 0);
  const { pipelines, problems } = await project();
  assert.deepEqual(problems, []);
  assert.equal(pipelines.length, 1 + 2 * EXAMPLES.length);
});

test('no example waits for a yes, and each ends with its own result', () => {
  for (const { name, steps, output } of EXAMPLES) {
    assert.ok(steps.every(({ kind }) => kind !== 'approve'), name);
    assert.ok(output || steps.at(-1).kind === 'ask', name);
  }
  const byName = (name) => EXAMPLES.find((item) => item.name === name);
  assert.equal(byName('ai-news-article').output, '{{steps.article.output}}');
  assert.equal(byName('reel-content').steps.find(({ stage }) => stage === 'Post it').id, 'instagram');
});

test('an agent goes on the web only when it is switched on', async (t) => {
  const { post, calls, project, app, dir } = await open(t, ['one', 'two', 'three']);
  const run = async () => {
    const { body } = await post('/api/pipelines/reel/runs', { input: {} });
    for (let i = 0; i < 400; i += 1) {
      const now = await (await fetch(`${app.url}/api/pipeline-runs/${body.runId}`)).json();
      if (now.status === 'done') return calls.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('the run did not finish');
  };
  const set = async (web) => {
    const [agent] = (await project()).agents;
    return post('/api/agents/writer/text', { version: agent.version, text: agent.about, web });
  };
  const off = await run();
  assert.equal(off.web, undefined);
  assert.match(off.system, /no tools in this conversation/);

  assert.deepEqual(code(await set('yes')), [400, 'not_valid']);
  assert.equal((await set(true)).body.project.agents[0].web, true);
  const on = await run();
  assert.equal(on.web, true);
  assert.match(on.system, /search the web/);
  assert.doesNotMatch(on.system, /no tools in this conversation/);

  assert.equal((await set(false)).body.project.agents[0].web, false);
  assert.equal(await fs.readFile(path.join(dir, 'agents/writer/AGENT.md'), 'utf8'), AGENT);
  assert.equal((await run()).web, undefined);
});

test('the web switch keeps the other settings and line endings', () => {
  assert.equal(changeWeb('---\r\nformat: 1 # one\r\n---\r\nText\r\nweb: no\r\n', true), '---\r\nformat: 1 # one\r\nweb: true\r\n---\r\nText\r\nweb: no\r\n');
  assert.equal(changeWeb('---\nweb: true # on\nname: a\n---\nText\n', false), '---\nname: a\n---\nText\n');
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { startProject } from '../src/index.mjs';
import { fakeTime } from './fixtures/fake-time.mjs';

const agentFile = (name, text = `You are ${name}.`) => `---
format: 1
name: ${name}
---
${text}
`;
const FLOW = `name: reel # mine
input:
  topic: What it is about
steps:
  - id: research
    agent: writer
    ask: "Facts about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Script from {{steps.research.output}}"
`;
const SKILL = '---\nname: hook\ndescription: Strong openings\n---\nStart with a question.\n';

async function open(t, { replies = [], files = {}, time } = {}) {
  const dir = await tempDir();
  const all = { 'agents/writer/AGENT.md': agentFile('writer'), 'agents/writer/skills/hook/SKILL.md': SKILL, 'pipelines/reel.yaml': FLOW, ...files };
  for (const [file, text] of Object.entries(all)) await put(dir, file, text);
  const left = [...replies];
  const calls = [];
  const brain = {
    name: 'claude-code',
    calls,
    async ask(req) {
      calls.push({ system: req.system, prompt: req.prompt, model: req.model });
      const reply = left.shift();
      const text = typeof reply === 'function' ? await reply() : reply;
      return { text, session: null, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001 } };
    },
  };
  const project = await startProject({ dir, drivers: [brain], config: { port: 0 }, env: {}, time });
  t.after(() => project.stop());
  const call = async (url, body) => {
    const res = await fetch(project.url + url, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const now = async () => (await call('/api/project')).body;
  const read = (file) => fs.readFile(path.join(dir, file), 'utf8');
  /** Change the pipeline as the page does. */
  const change = async (value, name = 'reel') => call(`/api/pipelines/${name}/change`, { version: (await now()).versions[name], change: value });
  return { dir, project, brain, call, now, read, change };
}
async function put(dir, file, text) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
}
const step = (id, more) => ({ id, agent: 'writer', kind: 'ask', input: 'Do it', ...more });
async function finished(call, id) {
  for (let i = 0; i < 200; i += 1) {
    const { body } = await call(`/api/pipeline-runs/${id}`);
    if (['done', 'failed'].includes(body.status)) return body;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the run did not finish');
}

test('an edit is saved, used by the next run, and can be undone', async (t) => {
  const { call, now, read, change, brain } = await open(t, { replies: ['one', 'two', 'three'] });
  const made = await change({ type: 'step', id: null, step: step('title', { input: 'Title for {{steps.script.output}}' }) });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body.project.pipelines[0].steps.map((item) => item.id), ['research', 'script', 'title']);
  assert.ok((await read('pipelines/reel.yaml')).startsWith('name: reel # mine\n'));
  const { body: { runId } } = await call('/api/pipelines/reel/runs', { input: { topic: 'otters' } });
  assert.equal((await finished(call, runId)).output, 'three');
  assert.equal(brain.calls.length, 3);

  const { undo } = await now();
  assert.equal(undo.label, 'Added title in reel');
  assert.equal((await call(`/api/edits/${undo.id}/undo`, {})).status, 200);
  assert.equal(await read('pipelines/reel.yaml'), FLOW);
  assert.equal((await now()).undo, null);
  assert.equal((await call(`/api/edits/${undo.id}/undo`, {})).body.error, 'undo_gone');
});

test('a review can be switched on and off for a step', async (t) => {
  const { change, now, read } = await open(t);
  const script = { input: 'Script from {{steps.research.output}}' };
  assert.equal((await change({ type: 'step', id: 'script', step: step('script', { ...script, review: true }) })).status, 200);
  assert.equal((await now()).pipelines[0].steps[1].review, true);
  assert.equal((await change({ type: 'step', id: 'script', step: step('script', { ...script, review: false }) })).status, 200);
  assert.equal(await read('pipelines/reel.yaml'), FLOW);
  assert.equal((await change({ type: 'step', id: 'script', step: step('script', { ...script, review: 'yes' }) })).status, 400);
});

test('an edit that would break the pipeline is refused and changes nothing', async (t) => {
  const { read, change, now, call } = await open(t);
  const removed = await change({ type: 'remove-step', id: 'research' });
  assert.equal(removed.status, 400);
  assert.deepEqual(removed.body.problems, ['pipelines/reel.yaml: step script: "steps.research.output" is not an earlier step']);
  for (const bad of [step('Bad Name'), step('research'), step('script', { agent: 'nobody' }), step('script', { input: '' }), step('script', { icon: 'nope' })]) {
    assert.equal((await change({ type: 'step', id: 'script', step: bad })).body.error, 'not_valid');
  }
  for (const bad of [{ type: 'other' }, { type: 'step', id: 'script', step: { ...step('script'), extra: 1 } }, null]) {
    assert.equal((await change(bad)).status, 400);
  }
  assert.equal(await read('pipelines/reel.yaml'), FLOW);
  assert.equal((await now()).undo, null);
  assert.equal((await call('/api/pipelines/nope/delete', { version: 'x' })).status, 404);
});

test('a file changed elsewhere is not overwritten', async (t) => {
  const { dir, read, now, call } = await open(t);
  const { versions } = await now();
  const mine = FLOW.replace('Facts', 'Five facts');
  await put(dir, 'pipelines/reel.yaml', mine);
  const edit = { version: versions.reel, change: { type: 'step', id: 'script', step: step('script') } };
  const refused = await call('/api/pipelines/reel/change', edit);
  assert.deepEqual([refused.status, refused.body.error], [409, 'file_changed']);
  assert.equal(await read('pipelines/reel.yaml'), mine);
  // It was taken in, so the page can show it and save on top of it.
  assert.equal((await now()).pipelines[0].steps[0].input, 'Five facts about {{input.topic}}');
  assert.equal((await call('/api/pipelines/reel/change', { ...edit, version: (await now()).versions.reel })).status, 200);

  const { undo } = await now();
  await put(dir, 'pipelines/reel.yaml', mine);
  assert.equal((await call(`/api/edits/${undo.id}/undo`, {})).body.error, 'file_changed');
  assert.equal(await read('pipelines/reel.yaml'), mine);
});

test('pipelines are added, copied and deleted', async (t) => {
  const { call, now, read } = await open(t);
  assert.equal((await call('/api/pipelines', { name: 'post' })).body.name, 'post');
  assert.equal((await call('/api/pipelines', { name: 'post' })).body.error, 'name_taken');
  for (const name of ['../x', 'A', '', 3]) assert.equal((await call('/api/pipelines', { name })).body.error, 'not_valid');
  assert.equal((await call('/api/pipelines', { copyOf: 'reel' })).body.name, 'reel-2');
  assert.equal(await read('pipelines/reel-2.yaml'), FLOW.replace('name: reel', 'name: reel-2'));
  const { versions } = await now();
  const { body } = await call('/api/pipelines/reel/delete', { version: versions.reel });
  assert.deepEqual(body.project.pipelines.map((item) => item.name), ['post', 'reel-2']);
  await call(`/api/edits/${body.project.undo.id}/undo`, {});
  assert.equal(await read('pipelines/reel.yaml'), FLOW);
});

test('a copied pipeline asks before every tool again', async (t) => {
  const tool = `export default { name: 'send', description: 'Sends', inputSchema: { safeParse: (data) => ({ success: true, data }) }, reversible: false, run: async () => ({}) };\n`;
  const { call, read } = await open(t, {
    files: {
      'agents/writer/tools/send/tool.mjs': tool,
      'agents/writer/skills/post/SKILL.md': '---\nname: post\ndescription: Posts\ntools: [send]\n---\nPost.\n',
      'pipelines/post.yaml': 'name: post\nsteps:\n  - id: post\n    agent: writer\n    skill: post\n    task: Post it\nallow: [send]\n\n# The end\n',
    },
  });
  const { body } = await call('/api/pipelines', { copyOf: 'post' });
  const allowOf = (name) => body.project.pipelines.find((item) => item.name === name).allow;
  assert.deepEqual([allowOf('post'), allowOf('post-2')], [['send'], []]);
  assert.equal(await read('pipelines/post-2.yaml'), (await read('pipelines/post.yaml')).replace('name: post', 'name: post-2').replace('allow: [send]\n', ''));
});

/** Two agents that both have a tool `send` which asks. `post` may use it without asking. */
const SENDERS = (() => {
  const tool = (reversible) => `export default { name: 'send', description: 'Sends', inputSchema: { safeParse: (data) => ({ success: true, data }) }, reversible: ${reversible}, run: async () => ({}) };\n`;
  const skill = (name) => `---\nname: ${name}\ndescription: Posts\ntools: [send]\n---\nPost.\n`;
  const agent = (name, skills, reversible = false) => ({
    [`agents/${name}/AGENT.md`]: agentFile(name),
    [`agents/${name}/tools/send/tool.mjs`]: tool(reversible),
    ...Object.fromEntries(skills.map((id) => [`agents/${name}/skills/${id}/SKILL.md`, skill(id)])),
  });
  const use = (agentName, name) => ({ agent: agentName, kind: 'skill', name });
  return {
    files: {
      ...agent('mailer', ['post', 'greet']),
      ...agent('poster', ['post']),
      ...agent('keeper', ['post'], true),
      'pipelines/post.yaml': 'name: post\nsteps:\n  - id: one\n    agent: mailer\n    skill: post\n    task: Do it\n  - id: two\n    agent: writer\n    ask: Do it\nallow: [send] # safe\n',
    },
    use,
  };
})();

test('says when a step that is added or changed can use an allowed tool that it could not use before', async (t) => {
  const { files, use } = SENDERS;
  const { change } = await open(t, { files });
  const allowed = async (value) => {
    const { status, body } = await change(value, 'post');
    assert.equal(status, 200, JSON.stringify(body));
    return body.allowed;
  };
  const edit = (id, more) => allowed({ type: 'step', id, step: step(id, more) });
  assert.deepEqual(await edit('two', { input: 'Do more' }), []);
  assert.deepEqual(await edit('two', use('poster', 'post')), ['send']);
  assert.deepEqual(await edit('two', { ...use('poster', 'post'), input: 'Do more' }), [], 'it could before');
  assert.deepEqual(await edit('two', use('mailer', 'post')), ['send'], 'the tool of another agent');
  assert.deepEqual(await edit('two', use('mailer', 'greet')), [], 'the same tool');
  assert.deepEqual(await allowed({ type: 'step', id: 'two', step: step('second', use('mailer', 'greet')) }), [], 'only a new name');
  assert.deepEqual(await allowed({ type: 'step', id: null, step: step('three', use('poster', 'post')) }), ['send']);
  assert.deepEqual(await allowed({ type: 'copy-step', id: 'three' }), ['send']);
  assert.deepEqual(await edit('three', use('keeper', 'post')), [], 'this one never asks');
  assert.deepEqual(await allowed({ type: 'remove-step', id: 'three' }), []);
  assert.deepEqual(await allowed({ type: 'info', description: 'New' }), []);
});

test('the last step that uses an allowed tool can go only after the tool is out of allow', async (t) => {
  const { files, use } = SENDERS;
  const { change, dir, project, read } = await open(t, { files });
  const answer = 'no other step can use "send", which "allow" in pipelines/post.yaml names. Take it out of "allow" in the file first';
  for (const value of [{ type: 'remove-step', id: 'one' }, { type: 'step', id: 'one', step: step('one') }]) {
    const { status, body } = await change(value, 'post');
    assert.deepEqual([status, body.error, body.problems], [400, 'not_valid', [answer]]);
  }
  assert.equal((await change({ type: 'step', id: 'two', step: step('two', use('poster', 'post')) }, 'post')).status, 200);
  assert.equal((await change({ type: 'remove-step', id: 'one' }, 'post')).status, 200);

  await put(dir, 'pipelines/post.yaml', files['pipelines/post.yaml'].replace('allow: [send] # safe\n', ''));
  await project.reload();
  assert.equal((await change({ type: 'remove-step', id: 'one' }, 'post')).status, 200);
  assert.equal((await read('pipelines/post.yaml')).includes('mailer'), false);
});

test('inputs of a scheduled pipeline are renamed in its schedule too, and a new one needs a text there', async (t) => {
  const { time } = fakeTime('2027-01-04T00:30:00.000Z');
  const schedule = '# Times\nschedule:\n  - cron: "0 9 * * *" # daily\n    timezone: UTC\n    input:\n      topic: Otters\n';
  const { change, now, read } = await open(t, { time, files: { 'pipelines/reel.yaml': FLOW + schedule } });
  const input = [{ name: 'animal', label: 'Which animal', was: 'topic' }];
  const { status, body } = await change({ type: 'info', input });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok((await read('pipelines/reel.yaml')).endsWith(schedule.replace('topic', 'animal')));
  assert.equal((await now()).pipelines[0].schedule.next, '2027-01-04T09:00:00.000Z');
  const refused = await change({ type: 'info', input: [{ ...input[0], was: 'animal' }, { name: 'tone', label: 'Tone' }] });
  assert.equal(refused.body.error, 'not_valid');
  assert.match(refused.body.problems[0], /^the schedule has no text for the new input "tone"/);
});

test('a skill is described with the model its doer uses, and a review uses the one of the agent', async (t) => {
  const skill = (name, brains) => `---\nname: ${name}\ndescription: Writes.\n${brains}---\nWrite it.\n`;
  const { now, call, brain } = await open(t, {
    replies: [JSON.stringify({ thinking: '', action: 'done', tool: null, args: null, answer: 'the work' }), 'PASS'],
    files: {
      'agents/writer/skills/own/SKILL.md': skill('own', 'strategy: freeform\nbrains:\n  maker: claude-code/haiku\n  checker: claude-code/haiku\n'),
      'agents/writer/skills/plain/SKILL.md': skill('plain', ''),
      'pipelines/own.yaml': 'name: own\nsteps:\n  - id: one\n    agent: writer\n    skill: own\n    task: Write\n    review: true\n',
    },
  });
  const [agent] = (await now()).agents;
  const models = Object.fromEntries(agent.skills.map(({ name, model }) => [name, model]));
  assert.equal(models.own, 'claude-code/haiku');
  assert.equal(models.plain, agent.model);
  const { body: { runId } } = await call('/api/pipelines/own/runs', { input: {} });
  assert.equal((await finished(call, runId)).status, 'done');
  const used = brain.calls.map((item) => item.model);
  assert.deepEqual(used, ['haiku', agent.reviewer.split('/').pop()]);
});

test('agent and skill text can be edited, and only that', async (t) => {
  const { dir, call, now, read, brain } = await open(t, { replies: ['one', 'two'] });
  const agent = (await now()).agents[0];
  assert.equal((await call('/api/agents/writer/text', { version: agent.version, text: 'You rhyme.' })).status, 200);
  assert.equal(await read('agents/writer/AGENT.md'), agentFile('writer', 'You rhyme.'));
  const skill = (await now()).agents[0].skills[0];
  assert.equal(skill.about, 'Start with a question.');
  assert.equal((await call('/api/agents/writer/skills/hook/text', { version: skill.version, text: 'Start with a number.' })).status, 200);
  assert.ok((await read('agents/writer/skills/hook/SKILL.md')).endsWith('---\nStart with a number.\n'));
  assert.equal((await call('/api/agents/writer/skills/..%2F..%2Ftools/text', { version: 'x', text: 'x' })).body.error, 'unknown_skill');

  const { body: { runId } } = await call('/api/pipelines/reel/runs', { input: { topic: 'otters' } });
  await finished(call, runId);
  assert.ok(JSON.stringify(brain.calls[0]).includes('You rhyme.'));

  const outside = path.join(await tempDir(), 'AGENT.md');
  await fs.rename(path.join(dir, 'agents/writer/AGENT.md'), outside);
  await fs.symlink(outside, path.join(dir, 'agents/writer/AGENT.md'));
  const linked = (await now()).agents[0];
  assert.equal((await call('/api/agents/writer/text', { version: linked.version, text: 'x' })).body.error, 'edit_by_hand');
});

test('a new agent works at once, and undo takes it away', async (t) => {
  const { dir, call, now, change } = await open(t, { replies: ['one', 'two', 'three'] });
  assert.equal((await call('/api/agents', { name: 'editor', text: 'You edit.' })).status, 200);
  assert.equal((await call('/api/agents', { name: 'editor', text: 'You edit.' })).body.error, 'name_taken');
  assert.equal((await change({ type: 'step', id: null, step: step('edit', { agent: 'editor' }) })).status, 200);
  const { body: { runId } } = await call('/api/pipelines/reel/runs', { input: { topic: 'otters' } });
  assert.equal((await finished(call, runId)).output, 'three');
  for (let i = 0; i < 2; i += 1) assert.equal((await call(`/api/edits/${(await now()).undo.id}/undo`, {})).status, 200);
  assert.deepEqual((await now()).agents.map((item) => item.name), ['writer']);
  assert.equal(await fs.stat(path.join(dir, 'agents/editor')).catch(() => null), null);
});

test('files changed in an editor are taken in; broken ones leave the last good state', async (t) => {
  const { dir, project, now } = await open(t);
  await put(dir, 'pipelines/post.yaml', FLOW.replace('name: reel', 'name: post'));
  await put(dir, 'agents/editor/AGENT.md', agentFile('editor'));
  await project.reload();
  assert.deepEqual((await now()).pipelines.map((item) => item.name), ['post', 'reel']);
  assert.deepEqual((await now()).agents.map((item) => item.name), ['editor', 'writer']);

  await put(dir, 'pipelines/post.yaml', 'name: other\n');
  await project.reload();
  assert.equal((await now()).pipelines.length, 2);
  assert.ok((await now()).problems[0].startsWith('pipelines/post.yaml: '));
  await fs.rm(path.join(dir, 'pipelines/post.yaml'));
  await project.reload();
  assert.deepEqual([(await now()).pipelines.length, (await now()).problems], [1, []]);
});

test('a run in progress keeps its steps and goes on while files change', async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { call, change, now } = await open(t, { replies: [async () => { await held; return 'one'; }, 'two'] });
  const { body: { runId } } = await call('/api/pipelines/reel/runs', { input: { topic: 'otters' } });
  assert.equal((await change({ type: 'step', id: null, step: step('title') })).status, 200);
  const { body } = await call('/api/pipelines/reel/delete', { version: (await now()).versions.reel });
  assert.equal(body.project.pipelines.length, 0);
  release();
  const run = await finished(call, runId);
  assert.deepEqual([run.status, run.output, run.steps.length], ['done', 'two', 2]);
});

test('a read-only file is reported, and edits at the same time do not mix', async (t) => {
  const { dir, call, now, change } = await open(t);
  const { versions } = await now();
  const edits = ['a', 'b'].map((id) => call('/api/pipelines/reel/change', { version: versions.reel, change: { type: 'step', id: null, step: step(id) } }));
  assert.deepEqual((await Promise.all(edits)).map((res) => res.status).sort(), [200, 409]);
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  await fs.chmod(path.join(dir, 'pipelines'), 0o555);
  try {
    assert.equal((await change({ type: 'copy-step', id: 'script' })).body.error, 'not_writable');
  } finally {
    await fs.chmod(path.join(dir, 'pipelines'), 0o755);
  }
});

test('a schedule rests only while its own pipeline is broken, changed but not taken in, or gone', async (t) => {
  const { time, waiting } = fakeTime('2027-01-04T00:30:00.000Z');
  const daily = (name, hour, text = 'Do it') =>
    `name: ${name}\nsteps:\n  - id: one\n    agent: ${name}\n    ask: ${text}\nschedule: [{ cron: "0 ${hour} * * *", timezone: UTC }]\n`;
  const files = { 'agents/a/AGENT.md': agentFile('a'), 'agents/b/AGENT.md': agentFile('b'), 'pipelines/a.yaml': daily('a', 1), 'pipelines/b.yaml': daily('b', 2) };
  const { dir, project, now, call } = await open(t, { files, time });
  /** The hours of the next times, by which a schedule is known here. */
  const hours = async () => {
    const on = (await now()).pipelines.flatMap(({ schedule }) => schedule?.next ?? []);
    assert.equal(waiting().length, on.length);
    return on.map((next) => String(Number(next.slice(11, 13)))).sort();
  };
  const after = async (file, text) => {
    if (text === null) await fs.rm(path.join(dir, file));
    else await put(dir, file, text);
    await project.reload();
    return hours();
  };
  assert.deepEqual(await hours(), ['1', '2']);

  assert.deepEqual(await after('pipelines/a.yaml', 'name: a\n'), ['2']);
  const { pipelines } = await now();
  assert.deepEqual(pipelines.find((item) => item.name === 'a').schedule, { next: null, paused: false, skipped: null });
  // Not taken in while `a` is broken, so its old version must not run either.
  assert.deepEqual(await after('pipelines/b.yaml', daily('b', 3)), []);
  assert.deepEqual(await after('pipelines/a.yaml', daily('a', 1)), ['1', '3']);

  const timers = waiting();
  assert.deepEqual(await after('pipelines/a.yaml', daily('a', 1, 'Do more')), ['1', '3']);
  assert.deepEqual(waiting(), timers, 'the same times keep their timers');

  assert.deepEqual(await after('agents/a/AGENT.md', 'no settings'), ['3'], 'its agent is broken');
  assert.deepEqual(await after('agents/a/AGENT.md', agentFile('a')), ['1', '3']);

  // The new text of an agent is not taken in either while `a` is broken.
  assert.deepEqual(await after('pipelines/a.yaml', 'name: a\n'), ['3']);
  assert.deepEqual(await after('agents/b/AGENT.md', agentFile('b', 'You are careful.')), []);
  assert.deepEqual(await after('agents/b/AGENT.md', agentFile('b')), ['3']);
  await put(dir, 'agents/b/skills/hook/SKILL.md', SKILL);
  assert.deepEqual(await after('agents/b/AGENT.md', agentFile('b')), [], 'a new skill');
  await fs.rm(path.join(dir, 'agents/b/skills'), { recursive: true });
  assert.deepEqual(await after('pipelines/a.yaml', daily('a', 1)), ['1', '3']);
  assert.deepEqual(await after('pipelines/a.yaml', null), ['3']);

  const removed = await call('/api/pipelines/b/delete', { version: (await now()).versions.b });
  assert.deepEqual(await hours(), []);
  await call(`/api/edits/${removed.body.project.undo.id}/undo`, {});
  assert.deepEqual(await hours(), ['3']);
  await call('/api/pipelines', { copyOf: 'b' });
  assert.deepEqual(await hours(), ['3'], 'a copy has no schedule');
});

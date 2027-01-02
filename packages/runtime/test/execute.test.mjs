import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { mockBrain } from '@pipeotter/testing';
import { createBench } from '../src/bench/local.mjs';
import { createBrains } from '../src/brains/registry.mjs';
import { createExecutor } from '../src/core/execute.mjs';
import { buildSystem, chatPrompt } from '../src/core/prompts/index.mjs';
import { createRecall } from '../src/core/recall.mjs';
import { loadAgent } from '../src/loader/index.mjs';
import { createEventLog } from '../src/store/events.mjs';
import { openStore } from '../src/store/db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.join(here, 'fixtures', 'agent-basic');

/**
 * @param {string} action
 * @param {object} [fields]
 */
function stepReply(action, fields = {}) {
  return {
    thinking: action,
    action,
    tool: null,
    args: null,
    summary: null,
    reason: null,
    ...fields,
  };
}

/**
 * @param {string} [goal]
 */
function planReply(goal = 'Echo a greeting') {
  return {
    thinking: 'plan',
    steps: [{ id: 'greet', goal }],
  };
}

/**
 * @param {boolean} [approved]
 * @param {string} [feedback]
 */
function verdict(approved = true, feedback = 'ok') {
  return { approved, feedback };
}

/**
 * @param {import('../src/store/db.mjs').Store} store
 * @param {object} run
 */
function insertRun(store, run) {
  const now = '2026-12-08T10:00:00.000Z';
  store.db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, ?, ?, ?, ?)
  `).run(
    run.id,
    run.seq ?? 1,
    run.kind,
    run.name ?? null,
    JSON.stringify(run.input ?? {}),
    run.chatId ?? null,
    run.caps == null ? null : JSON.stringify(run.caps),
    run.session ?? null,
    now,
    now,
  );
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ maker?: unknown[], checker?: unknown[], fast?: unknown[] }} script
 * @param {{ config?: object, schedules?: object[], allowed?: (runId: string) => string[] }} [opts]
 */
async function setup(t, script, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-exec-'));
  const store = openStore(path.join(root, 'pipeotter.db'));
  const agent = await loadAgent(agentDir);
  const driver = mockBrain({
    maker: script.maker ?? [],
    checker: script.checker ?? [],
    fast: script.fast ?? [],
  });
  const brains = createBrains({ drivers: [driver], sleep: async () => {} });
  const bench = createBench({ root });
  const recall = createRecall(store);
  const events = createEventLog(store);
  const config = opts.config ? { ...agent.config, ...opts.config } : agent.config;
  const executor = createExecutor({
    agent,
    config,
    brains,
    bench,
    store,
    recall,
    events,
    ...(opts.schedules ? { schedules: opts.schedules } : {}),
    ...(opts.allowed ? { allowed: opts.allowed } : {}),
  });

  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, store, agent, driver, bench, recall, events, executor };
}

/**
 * @param {object} [hooks]
 */
function makeCtl(hooks = {}) {
  /** @type {object[]} */
  const emitted = [];
  return {
    emitted,
    async waitFor(spec) {
      if (hooks.waitFor) return hooks.waitFor(spec, emitted);
      throw new Error(`unexpected wait: ${JSON.stringify(spec)}`);
    },
    setSession(id) {
      hooks.setSession?.(id);
    },
    saveCaps(snapshot) {
      hooks.saveCaps?.(snapshot);
    },
    emit(event) {
      emitted.push(event);
    },
    signal: new AbortController().signal,
  };
}

test('auto routes chat and records turns', async (t) => {
  const chatId = 'chat-1';
  const text = 'How are you?';
  const answer = 'Doing well.';
  const ctx = await setup(t, {
    fast: [{
      needsAction: false,
      kind: 'none',
      name: null,
      input: null,
      reason: 'just chatting',
    }],
    maker: [answer],
  });
  ctx.recall.addTurn(chatId, 'user', 'Earlier hello');
  ctx.recall.remember({ scope: 'global', text: 'you prefer brief replies' });
  const priorTurns = ctx.recall.turns(chatId);
  const memories = ctx.recall.search(text);

  const run = {
    id: 'run-chat',
    kind: 'auto',
    name: null,
    input: { text },
    chatId,
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);

  const result = await ctx.executor(run, makeCtl());

  assert.deepEqual(result, { status: 'done', output: { answer } });
  const maker = ctx.driver.calls.find((call) => call.role === 'maker');
  assert.ok(maker);
  assert.equal(maker.schemaName, undefined);
  assert.equal(maker.hands, 'none');
  assert.equal(maker.prompt, chatPrompt({ turns: priorTurns, memories, text }));
  assert.equal(
    maker.system,
    buildSystem({ identity: ctx.agent.identity, skill: null, tools: [] }),
  );
  assert.deepEqual(
    ctx.recall.turns(chatId).map((turn) => [turn.role, turn.text]),
    [
      ['user', 'Earlier hello'],
      ['user', text],
      ['assistant', answer],
    ],
  );
  const remembered = ctx.recall.search('How', { scope: `chat:${chatId}` });
  assert.deepEqual(
    remembered.map((memory) => memory.text),
    [`User: ${text}\nAssistant: ${answer}`],
  );
  const stored = ctx.events.list(run.id).find((event) => event.type === 'answer');
  assert.equal(stored?.text, answer);
  assert.equal(stored?.runId, run.id);
});

test('auto routes to greeter skill and answers', async (t) => {
  const chatId = 'chat-greet';
  const text = 'Please greet Asha';
  const ctx = await setup(t, {
    fast: [{
      needsAction: true,
      kind: 'skill',
      name: 'greeter',
      input: null,
      reason: 'greet the user',
    }],
    maker: [
      planReply('Echo a greeting for Asha'),
      stepReply('tool_call', { tool: 'echo', args: { text: 'Hello Asha' } }),
      stepReply('step_done', { summary: 'echoed the greeting' }),
      { answer: 'Hello Asha' },
    ],
    checker: [verdict(true, 'plan is safe')],
  });
  const run = {
    id: 'run-greet',
    kind: 'auto',
    name: null,
    input: { text },
    chatId,
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);

  const result = await ctx.executor(run, makeCtl());

  assert.deepEqual(result, { status: 'done', output: { answer: 'Hello Asha' } });
  assert.equal(ctx.driver.calls[0].role, 'fast');
  assert.equal(ctx.driver.calls[0].schemaName, 'TriageReply');
  const toolCall = ctx.events.list(run.id).find((event) => event.type === 'tool_call');
  assert.equal(toolCall?.tool, 'echo');
  assert.deepEqual(toolCall?.args, { text: 'Hello Asha' });
  assert.deepEqual(
    ctx.recall.turns(chatId).map((turn) => [turn.role, turn.text]),
    [
      ['user', text],
      ['assistant', 'Hello Asha'],
    ],
  );
});

test('skill run sees only its listed tools', async (t) => {
  /** @type {string | null} */
  let unknownPrompt = null;
  const ctx = await setup(t, {
    maker: [
      planReply('Greet Asha'),
      stepReply('tool_call', { tool: 'write-note', args: { text: 'Hello Asha' } }),
      (req) => {
        unknownPrompt = req.prompt;
        return stepReply('step_done', { summary: 'that tool is not available' });
      },
      { answer: 'I could not write a note.' },
    ],
    checker: [verdict(true, 'plan is safe')],
  });
  const run = {
    id: 'run-tools',
    kind: 'skill',
    name: 'greeter',
    input: { text: 'Please greet Asha' },
    chatId: null,
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);

  const result = await ctx.executor(run, makeCtl());

  assert.equal(result.status, 'done');
  const system = ctx.driver.calls.find((call) => call.role === 'maker')?.system ?? '';
  assert.match(system, /## echo/);
  assert.equal(system.includes('write-note'), false);
  assert.equal(
    unknownPrompt?.includes('Unknown tool "write-note". Use only the listed tools.'),
    true,
  );
  assert.equal(
    ctx.events.list(run.id).some((event) => event.type === 'tool_call' || event.type === 'tool_result'),
    false,
  );
});

test("no match answers can't-do", async (t) => {
  const reason = 'nothing matches this request';
  const ctx = await setup(t, {
    fast: [{
      needsAction: true,
      kind: 'none',
      name: null,
      input: null,
      reason,
    }],
  });
  const run = {
    id: 'run-none',
    kind: 'auto',
    name: null,
    input: { text: 'fold a paper crane' },
    chatId: 'chat-none',
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);

  const result = await ctx.executor(run, makeCtl());

  const answer = `I can't do that yet: ${reason}`;
  assert.deepEqual(result, { status: 'done', output: { answer } });
  assert.equal(ctx.driver.calls.some((call) => call.role === 'maker'), false);
  const stored = ctx.events.list(run.id).find((event) => event.type === 'answer');
  assert.equal(stored?.text, answer);
  assert.equal(stored?.runId, run.id);
});

test('brain_auth failure fails run with that code', async (t) => {
  const ctx = await setup(t, {
    maker: [{ throw: { code: 'brain_auth', message: 'login required' } }],
  });
  const run = {
    id: 'run-auth',
    kind: 'chat',
    name: null,
    input: { text: 'hello' },
    chatId: 'chat-auth',
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);

  const result = await ctx.executor(run, makeCtl());

  assert.deepEqual(result, {
    status: 'failed',
    error: { code: 'brain_auth', message: 'login required' },
  });
  const stored = ctx.events.list(run.id).find((event) => event.type === 'error');
  assert.equal(stored?.code, 'brain_auth');
  assert.equal(stored?.message, 'login required');
  assert.equal(stored?.runId, run.id);
});

test('signoff emits event and waits', async (t) => {
  const ctx = await setup(t, {
    maker: [{ title: 'Rainy day' }],
    checker: [verdict(true, 'title is fine')],
  });
  const run = {
    id: 'run-note',
    kind: 'workflow',
    name: 'note-day',
    input: { topic: 'rain' },
    chatId: null,
    caps: null,
    session: null,
  };
  insertRun(ctx.store, run);
  const note = 'Rainy day\n\nrain';
  /** @type {object | null} */
  let waited = null;
  const ctl = makeCtl({
    async waitFor(spec, emitted) {
      waited = spec;
      const signoff = emitted.find((event) => event.type === 'signoff');
      assert.ok(signoff, 'signoff event is emitted before the run waits');
      assert.equal(signoff.tool, 'write-note');
      assert.deepEqual(signoff.args, { text: note });
      assert.equal(signoff.runId, run.id);
      const stored = ctx.events.list(run.id).find((event) => event.type === 'signoff');
      assert.deepEqual(stored, signoff);
      return 'signed';
    },
  });

  const result = await ctx.executor(run, ctl);

  assert.deepEqual(waited, {
    kind: 'signoff',
    question: 'Sign off write-note?',
    payload: { tool: 'write-note', args: { text: note } },
  });
  assert.deepEqual(result, { status: 'done', output: { title: 'Rainy day' } });
});

/**
 * @param {string} id
 * @param {{ source?: string, schedule?: string | null }} [fields]
 */
function noteRun(id, fields = {}) {
  return {
    id,
    kind: 'workflow',
    name: 'note-day',
    input: { topic: 'rain' },
    chatId: null,
    caps: null,
    session: null,
    source: 'schedule',
    schedule: 'daily',
    ...fields,
  };
}

const noteScript = () => ({
  maker: [{ title: 'Rainy day' }],
  checker: [verdict(true, 'title is fine')],
});

test('scheduled run with preapprove write-note does not wait and records preapproved', async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  const run = noteRun('run-pre');
  insertRun(ctx.store, run);
  const ctl = makeCtl();

  const result = await ctx.executor(run, ctl);

  assert.deepEqual(result, { status: 'done', output: { title: 'Rainy day' } });
  const signoff = ctl.emitted.find((event) => event.type === 'signoff');
  const { at: _at, seq: _seq, ...fields } = signoff ?? {};
  assert.deepEqual(fields, {
    type: 'signoff',
    tool: 'write-note',
    args: { text: 'Rainy day\n\nrain' },
    preapproved: true,
    schedule: 'daily',
    runId: run.id,
  });
  const stored = ctx.events.list(run.id).find((event) => event.type === 'signoff');
  assert.deepEqual(stored, signoff);
  const written = fs.readFileSync(path.join(ctx.root, 'jobs', run.id, 'note.txt'), 'utf8');
  assert.equal(written, 'Rainy day\n\nrain');
});

test("'all' pre-approves every irreversible tool", async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const run = noteRun('run-all');
  insertRun(ctx.store, run);
  const ctl = makeCtl();

  const result = await ctx.executor(run, ctl);

  assert.equal(result.status, 'done', JSON.stringify(result));
  const signoff = ctl.emitted.find((event) => event.type === 'signoff');
  assert.equal(signoff?.preapproved, true);
  assert.equal(signoff?.schedule, 'daily');
});

test('tool not listed still waits', async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['echo'] }],
  });
  const run = noteRun('run-unlisted');
  insertRun(ctx.store, run);
  /** @type {object | null} */
  let waited = null;
  const ctl = makeCtl({
    async waitFor(spec) {
      waited = spec;
      return 'denied';
    },
  });

  await ctx.executor(run, ctl);

  assert.equal(waited?.kind, 'signoff');
  const signoff = ctl.emitted.find((event) => event.type === 'signoff');
  assert.equal(signoff?.preapproved, undefined);
  assert.ok(!fs.existsSync(path.join(ctx.root, 'jobs', run.id, 'note.txt')));
});

test('lockdown beats preapprove', async (t) => {
  const ctx = await setup(t, noteScript(), {
    config: { gates: { lockdown: true } },
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const run = noteRun('run-lockdown');
  insertRun(ctx.store, run);
  const ctl = makeCtl();

  await ctx.executor(run, ctl);

  assert.equal(ctl.emitted.find((event) => event.type === 'signoff'), undefined);
  const denied = ctl.emitted.find(
    (event) => event.type === 'tool_result' && event.tool === 'write-note',
  );
  assert.deepEqual(denied?.denied, { reason: 'lockdown' });
  assert.ok(!fs.existsSync(path.join(ctx.root, 'jobs', run.id, 'note.txt')));
});

test('deny policy beats preapprove', async (t) => {
  const ctx = await setup(t, noteScript(), {
    config: { gates: { policies: { 'write-note': 'deny' } } },
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  const run = noteRun('run-deny');
  insertRun(ctx.store, run);
  const ctl = makeCtl();

  await ctx.executor(run, ctl);

  assert.equal(ctl.emitted.find((event) => event.type === 'signoff'), undefined);
  const denied = ctl.emitted.find(
    (event) => event.type === 'tool_result' && event.tool === 'write-note',
  );
  assert.deepEqual(denied?.denied, { reason: 'policy_denied' });
});

test('same workflow from chat/api still waits', async (t) => {
  for (const source of ['chat', 'api', 'cli', 'mcp']) {
    const ctx = await setup(t, noteScript(), {
      schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
    });
    // Even a run that names the schedule only gets pre-approval when it came from the clock.
    const run = noteRun(`run-${source}`, { source, schedule: 'daily' });
    insertRun(ctx.store, run);
    /** @type {object | null} */
    let waited = null;
    const ctl = makeCtl({
      async waitFor(spec) {
        waited = spec;
        return 'signed';
      },
    });

    const result = await ctx.executor(run, ctl);

    assert.equal(waited?.kind, 'signoff', source);
    assert.equal(result.status, 'done', source);
    const signoff = ctl.emitted.find((event) => event.type === 'signoff');
    assert.equal(signoff?.preapproved, undefined, source);
  }
});

test("workflow-level scheduled run still waits even if a same-named config schedule says 'all'", async (t) => {
  // Bypasses validation, which rejects this config.
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'note-day', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const workflow = ctx.agent.workflows.get('note-day');
  ctx.agent.workflows.set('note-day', {
    ...workflow,
    meta: { ...workflow.meta, trigger: { ...workflow.meta.trigger, schedule: '0 6 * * *' } },
  });
  const run = noteRun('run-own', { schedule: 'note-day' });
  insertRun(ctx.store, run);
  /** @type {object | null} */
  let waited = null;
  const ctl = makeCtl({
    async waitFor(spec) {
      waited = spec;
      return 'signed';
    },
  });

  await ctx.executor(run, ctl);

  assert.equal(waited?.kind, 'signoff');
  const signoff = ctl.emitted.find((event) => event.type === 'signoff');
  assert.equal(signoff?.preapproved, undefined);
});

test('config schedule named like a workflow without its own schedule pre-approves', async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'note-day', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const run = noteRun('run-named', { schedule: 'note-day' });
  insertRun(ctx.store, run);
  const ctl = makeCtl();

  const result = await ctx.executor(run, ctl);

  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(ctl.emitted.find((event) => event.type === 'signoff')?.preapproved, true);
});

test('schedule for another workflow does not pre-approve', async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'daily', workflow: 'other-flow', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const run = noteRun('run-other');
  insertRun(ctx.store, run);
  /** @type {object | null} */
  let waited = null;
  const ctl = makeCtl({
    async waitFor(spec) {
      waited = spec;
      return 'signed';
    },
  });

  await ctx.executor(run, ctl);

  assert.equal(waited?.kind, 'signoff');
});

// ---------- tools that a pipeline allows ----------
/** @param {string} id @param {object} [fields] */
const pipelineRun = (id, fields = {}) => noteRun(id, { source: 'pipeline', schedule: null, ...fields });

/**
 * Run it, and say no to every question.
 * @param {Awaited<ReturnType<typeof setup>>} ctx @param {object} run
 */
async function runAndDeny(ctx, run) {
  insertRun(ctx.store, run);
  const asked = [];
  const ctl = makeCtl({
    async waitFor(spec) {
      asked.push(spec.payload.tool);
      return 'denied';
    },
  });
  const result = await ctx.executor(run, ctl);
  const signoffs = ctl.emitted.filter((event) => event.type === 'signoff').map(({ at: _at, seq: _seq, ...fields }) => fields);
  const denied = ctl.emitted.find((event) => event.type === 'tool_result' && event.tool === 'write-note')?.denied;
  return { result, asked, signoffs, denied, written: fs.existsSync(path.join(ctx.root, 'jobs', run.id, 'note.txt')) };
}

test('a tool that the pipeline allows runs without waiting, from a workflow', async (t) => {
  const askedFor = [];
  const ctx = await setup(t, noteScript(), {
    allowed: (runId) => {
      askedFor.push(runId);
      return ['write-note'];
    },
  });
  const { result, asked, signoffs, written } = await runAndDeny(ctx, pipelineRun('run-allowed'));

  assert.deepEqual(result, { status: 'done', output: { title: 'Rainy day' } });
  assert.deepEqual([asked, askedFor, written], [[], ['run-allowed'], true]);
  assert.deepEqual(signoffs, [
    { type: 'signoff', tool: 'write-note', args: { text: 'Rainy day\n\nrain' }, preapproved: true, runId: 'run-allowed' },
  ]);
  assert.equal(ctx.events.list('run-allowed').find((event) => event.type === 'signoff')?.preapproved, true);
});

test('a tool that the pipeline allows runs without waiting, from a skill', async (t) => {
  const script = () => ({
    maker: [
      planReply('Note it'),
      stepReply('tool_call', { tool: 'write-note', args: { text: 'Hello' } }),
      stepReply('step_done', { summary: 'noted' }),
      { answer: 'Noted.' },
    ],
    checker: [verdict(), verdict(), verdict(), verdict()],
  });
  for (const [allow, expected] of [[['write-note'], []], [['echo'], ['write-note']]]) {
    const ctx = await setup(t, script(), { allowed: () => allow });
    ctx.agent.skills.get('greeter').tools.push('write-note');
    const { asked, signoffs, written } = await runAndDeny(ctx, pipelineRun('run-skill', { kind: 'skill', name: 'greeter', input: { text: 'Note it' } }));
    assert.deepEqual([asked, written], [expected, expected.length === 0]);
    assert.equal(signoffs[0]?.preapproved, expected.length === 0 ? true : undefined);
  }
});

test('a pipeline run asks when the tool is not allowed or nobody can tell', async (t) => {
  for (const [title, allowed] of [
    ['another tool', () => ['echo']],
    ['nothing', () => []],
    ['no list', () => undefined],
    ['the word all', () => 'all'],
    ['an error', () => { throw new Error('database is locked'); }],
    ['no option', undefined],
  ]) {
    const ctx = await setup(t, noteScript(), { allowed });
    const { asked, signoffs, written } = await runAndDeny(ctx, pipelineRun('run-asks'));
    assert.deepEqual([asked, written], [['write-note'], false], title);
    assert.equal(signoffs[0].preapproved, undefined, title);
  }
});

test('only runs of a pipeline use what it allows', async (t) => {
  for (const source of ['chat', 'api', 'cli', 'mcp', 'schedule']) {
    const ctx = await setup(t, noteScript(), { allowed: () => ['write-note'] });
    const { asked, written } = await runAndDeny(ctx, pipelineRun(`run-${source}`, { source, schedule: source === 'schedule' ? 'daily' : null }));
    assert.deepEqual([asked, written], [['write-note'], false], source);
  }
});

test('lockdown and a deny policy beat what a pipeline allows', async (t) => {
  for (const [gates, reason] of [[{ lockdown: true }, 'lockdown'], [{ policies: { 'write-note': 'deny' } }, 'policy_denied']]) {
    const ctx = await setup(t, noteScript(), { config: { gates }, allowed: () => ['write-note'] });
    const { asked, signoffs, denied, written } = await runAndDeny(ctx, pipelineRun('run-denied'));
    assert.deepEqual([asked, signoffs, denied, written], [[], [], { reason }, false]);
  }
});

test('job folder kept after done; chat bench kept', async (t) => {
  /** @type {string | null} */
  let jobDir = null;
  /** @type {string | null} */
  let chatDir = null;
  const ctx = await setup(t, {
    maker: [
      (req) => {
        jobDir = req.cwd;
        assert.equal(fs.existsSync(req.cwd), true);
        return planReply('Echo a greeting for Asha');
      },
      stepReply('tool_call', { tool: 'echo', args: { text: 'Hello Asha' } }),
      stepReply('step_done', { summary: 'echoed the greeting' }),
      { answer: 'Hello Asha' },
      (req) => {
        chatDir = req.cwd;
        assert.equal(fs.existsSync(req.cwd), true);
        return 'Hi there';
      },
    ],
    checker: [verdict(true, 'plan is safe')],
  });
  const job = {
    id: 'run-job',
    kind: 'skill',
    name: 'greeter',
    input: { text: 'Please greet Asha' },
    chatId: null,
    caps: null,
    session: null,
  };
  const chat = {
    id: 'run-chat-bench',
    seq: 2,
    kind: 'chat',
    name: null,
    input: { text: 'hello' },
    chatId: 'chat-kept',
    caps: null,
    session: null,
  };
  insertRun(ctx.store, job);
  insertRun(ctx.store, chat);

  const jobResult = await ctx.executor(job, makeCtl());
  assert.equal(jobResult.status, 'done');
  assert.equal(jobResult.output?.answer, 'Hello Asha');
  assert.ok(jobDir);
  assert.equal(jobDir.includes(`${path.sep}jobs${path.sep}`), true);
  assert.equal(fs.existsSync(jobDir), true);
  assert.equal(fs.existsSync(path.join(jobDir, '.active')), true);

  const chatResult = await ctx.executor(chat, makeCtl());
  assert.equal(chatResult.status, 'done');
  assert.equal(chatResult.output?.answer, 'Hi there');
  assert.ok(chatDir);
  assert.equal(chatDir.includes(`${path.sep}chats${path.sep}`), true);
  assert.equal(fs.existsSync(chatDir), true);
  assert.equal(fs.existsSync(path.join(chatDir, '.active')), true);
  assert.equal(fs.existsSync(jobDir), true);
});

test('finished workflow tells the user how it ended', async (t) => {
  const ctx = await setup(t, {
    maker: [{ title: 'Rainy day' }, { title: 'Sunny day' }],
    checker: [verdict(true, 'ok'), verdict(true, 'ok')],
  });
  const signed = {
    id: 'run-note-signed', kind: 'workflow', name: 'note-day',
    input: { topic: 'rain' }, chatId: 'chat-note', caps: null, session: null,
  };
  insertRun(ctx.store, signed);
  const ctl = makeCtl({ waitFor: async () => 'signed' });
  const done = await ctx.executor(signed, ctl);
  assert.deepEqual(done, { status: 'done', output: { title: 'Rainy day' } });
  const answer = ctl.emitted.find((event) => event.type === 'answer');
  assert.equal(answer?.text, 'Done: note-day — title: Rainy day');
  assert.deepEqual(
    ctx.recall.turns('chat-note').map((turn) => turn.text),
    ['Run workflow note-day', 'Done: note-day — title: Rainy day'],
  );

  const denied = { ...signed, id: 'run-note-denied', seq: 2, chatId: null };
  insertRun(ctx.store, denied);
  const deniedCtl = makeCtl({ waitFor: async () => 'denied' });
  const failed = await ctx.executor(denied, deniedCtl);
  assert.equal(failed.status, 'failed');
  const deniedAnswer = deniedCtl.emitted.find((event) => event.type === 'answer');
  assert.match(deniedAnswer?.text ?? '', /^Couldn't finish note-day: /);
});

test('workflow may word its own answer', async () => {
  const { workflowAnswer } = await import('../src/core/execute.mjs');
  assert.equal(
    workflowAnswer('w', { status: 'done', output: { answer: 'Saved it.', title: 'x' } }),
    'Saved it.',
  );
  assert.equal(workflowAnswer('w', { status: 'done', output: null }), 'Done: w.');
  assert.equal(workflowAnswer('w', { status: 'paused', error: { code: 'caps:cost' } }), 'Paused w: caps:cost');
});

test('executor run usage includes triage cost', async (t) => {
  const ctx = await setup(t, {});
  const reply = { needsAction: false, kind: 'none', name: null, input: null, reason: 'chat' };
  const driver = {
    name: ctx.driver.name,
    async ask(req) {
      const usage = { inputTokens: 10, outputTokens: 5, costUsd: 0.01 };
      if (req.role === 'fast') return { data: reply, text: JSON.stringify(reply), session: null, usage };
      return { text: 'Hi.', data: 'Hi.', session: null, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    },
  };
  const executor = createExecutor({
    agent: ctx.agent,
    config: ctx.agent.config,
    brains: createBrains({ drivers: [driver], sleep: async () => {} }),
    bench: ctx.bench,
    store: ctx.store,
    recall: ctx.recall,
    events: ctx.events,
  });
  const run = { id: 'run-cost', kind: 'auto', name: null, input: { text: 'hello' }, chatId: 'chat-cost', caps: null, session: null };
  insertRun(ctx.store, run);
  const saved = [];
  const ctl = makeCtl({ saveCaps: (s) => saved.push(s) });
  await executor(run, ctl);
  assert.ok(saved.length >= 1);
  assert.ok(saved[0].costUsd >= 0.01);
  assert.equal(saved[0].iterations, 0);
  assert.equal(ctl.emitted.find((e) => e.type === 'cost')?.costUsd, saved[0].costUsd);
});

test('a run that was stopped writes nothing more and makes no further call', async (t) => {
  const ctx = await setup(t, noteScript(), {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const run = noteRun('run-stopped');
  insertRun(ctx.store, run);
  const stopping = new AbortController();
  const ctl = { ...makeCtl(), signal: stopping.signal };
  stopping.abort();

  const result = await ctx.executor(run, ctl);

  assert.equal(result.status, 'failed');
  assert.deepEqual(ctl.emitted, []);
  assert.deepEqual(ctx.events.list(run.id), []);
  assert.deepEqual(ctx.driver.calls, []);
});

test('a run stopped before a sign-off asks for none', async (t) => {
  const ctx = await setup(t, noteScript());
  const run = noteRun('run-no-signoff');
  insertRun(ctx.store, run);
  const stopping = new AbortController();
  const waits = [];
  const base = makeCtl({ waitFor: (spec) => waits.push(spec) });
  const ctl = {
    ...base,
    signal: stopping.signal,
    // The last thing a run reports before a tool goes through the gates.
    emit(event) {
      base.emit(event);
      if (event.type === 'tool_call' && event.tool === 'write-note') stopping.abort();
    },
  };

  await ctx.executor(run, ctl);

  assert.equal(stopping.signal.aborted, true);
  assert.deepEqual(waits, []);
  assert.equal(ctx.events.list(run.id).some((event) => event.type === 'signoff'), false);
});

/**
 * Run one workflow under a limit of 10 minutes, on a clock that only `pass` moves.
 * `act` needs sign-off; `work` and `fail` take the minutes they are given.
 * @param {import('node:test').TestContext} t
 * @param {(ctx: { tool: Function, think: () => Promise<unknown>, pass: (minutes: number) => void }) => Promise<unknown>} body
 * @param {{ thinking?: number, hooks?: (pass: (minutes: number) => void) => object }} [options]
 *   `thinking` is how many minutes a brain call takes.
 */
async function runTimed(t, body, { thinking = 0, hooks = () => ({}) } = {}) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const pass = (minutes) => {
    now += minutes * 60_000;
  };
  const ctx = await setup(t, {
    maker: Array.from({ length: 5 }, () => () => {
      pass(thinking);
      return { ok: true };
    }),
  });
  const minutes = z.object({ minutes: z.number() });
  const work = ({ args }) => pass(args.minutes);
  const fail = ({ args }) => {
    pass(args.minutes);
    throw new Error('broken');
  };
  for (const tool of [
    { name: 'act', inputSchema: z.object({}), reversible: false, run: () => 'acted' },
    { name: 'work', inputSchema: minutes, reversible: true, run: work },
    { name: 'fail', inputSchema: minutes, reversible: true, run: fail },
  ]) ctx.agent.tools.set(tool.name, tool);
  ctx.agent.workflows.set('timed', {
    meta: { name: 'timed', tools: ['act', 'work', 'fail'], inputSchema: z.object({}) },
    run({ tool, decide }) {
      const think = () => decide({ question: 'So?', context: {}, returns: z.object({ ok: z.boolean() }), check: false });
      return body({ tool, think, pass });
    },
  });
  const run = { id: 'run-timed', kind: 'workflow', name: 'timed', input: {}, chatId: null, caps: null, session: null };
  insertRun(ctx.store, run);
  return ctx.executor(run, makeCtl(hooks(pass)));
}

const NEVER = new Promise(() => {});
const unanswered = () => ({ waitFor: () => NEVER });
/** Long enough for a tool call to get as far as its question. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('brain calls beside an open question count towards the time limit', async (t) => {
  const result = await runTimed(t, async ({ tool, think }) => {
    tool('act', {});
    await settle();
    for (let i = 0; i < 4; i += 1) await think();
  }, { thinking: 4, hooks: unanswered });
  assert.equal(result.error?.code, 'caps:time');
});

test('tool calls beside an open question count towards the time limit', async (t) => {
  const result = await runTimed(t, async ({ tool, think }) => {
    tool('act', {});
    await settle();
    for (let i = 0; i < 3; i += 1) await tool('work', { minutes: 4 });
    await think();
  }, { hooks: unanswered });
  assert.equal(result.error?.code, 'caps:time');
});

test('with two questions open and one answered, work counts and waiting does not', async (t) => {
  /** Two questions, of which the first can be answered. */
  const ask = async (tool) => {
    const signed = tool('act', {});
    await settle();
    const other = tool('act', {});
    await settle();
    return { signed, other };
  };
  const waiters = [];
  const hooks = () => ({ waitFor: () => new Promise((resolve) => waiters.push(resolve)) });

  await t.test('work', async (t) => {
    waiters.length = 0;
    const result = await runTimed(t, async ({ tool, think }) => {
      const { signed } = await ask(tool);
      await think();
      waiters[0]('signed');
      await signed;
      await think();
    }, { thinking: 6, hooks });
    assert.equal(result.error?.code, 'caps:time');
  });

  await t.test('waiting', async (t) => {
    waiters.length = 0;
    const result = await runTimed(t, async ({ tool, think, pass }) => {
      const { signed, other } = await ask(tool);
      pass(60);
      waiters[0]('signed');
      await signed;
      pass(60);
      waiters[1]('signed');
      await other;
      return think();
    }, { thinking: 6, hooks });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 'done');
  });
});

test('a tool that fails does not keep the clock going during a later question', async (t) => {
  const result = await runTimed(t, async ({ tool, think }) => {
    await tool('fail', { minutes: 4 }).catch(() => {});
    await tool('act', {});
    return think();
  }, {
    hooks: (pass) => ({
      waitFor: async () => {
        pass(60);
        return 'signed';
      },
    }),
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 'done');
});

test('a question whose time could not be saved does not stop the clock', async (t) => {
  let saves = 0;
  const result = await runTimed(t, async ({ tool, think, pass }) => {
    await assert.rejects(tool('act', {}), /disk full/);
    pass(20);
    return think();
  }, {
    hooks: () => ({
      saveCaps: () => {
        saves += 1;
        if (saves === 1) throw new Error('disk full');
      },
    }),
  });
  assert.equal(result.error?.code, 'caps:time');
});

test('only a chat run by the reviewer uses the model of the checker', async (t) => {
  for (const [input, kind, model] of [
    [{ text: 'Judge this', by: 'reviewer' }, 'chat', 'opus'],
    [{ text: 'Write this' }, 'chat', 'sonnet'],
    // What a person asks for always starts as `auto`.
    [{ text: 'Write this', by: 'reviewer' }, 'auto', 'sonnet'],
  ]) {
    const ctx = await setup(t, { maker: ['answer'], fast: [{ needsAction: false, kind: 'none', name: null, input: null, reason: 'chat' }] });
    ctx.agent.meta.web = true;
    const run = { id: `by-${kind}-${model}`, kind, name: null, input, source: 'pipeline' };
    insertRun(ctx.store, run);
    const result = await ctx.executor(run, makeCtl());
    assert.deepEqual(result, { status: 'done', output: { answer: 'answer' } });
    const call = ctx.driver.calls.at(-1);
    assert.deepEqual([call.role, call.model], ['maker', model]);
    assert.match(call.system, /web/i);
  }
});

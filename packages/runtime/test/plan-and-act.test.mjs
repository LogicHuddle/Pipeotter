import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { mockBrain } from '@pipeotter/testing';
import { createBench } from '../src/bench/local.mjs';
import { createBrains } from '../src/brains/registry.mjs';
import { createCaps } from '../src/core/caps.mjs';
import { createCompactor } from '../src/core/compact.mjs';
import { runCycle } from '../src/core/cycle.mjs';
import { createGates } from '../src/core/gates.mjs';
import { buildCheckerSystem, buildSystem } from '../src/core/prompts/index.mjs';
import { resolveConfig } from '../src/config.mjs';
import { defineTool } from '../src/define.mjs';
import { openStore } from '../src/store/db.mjs';
import { createJournal } from '../src/store/journal.mjs';

const IDENTITY = 'You are Test, a small assistant for the cycle.';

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
 * @param {string} [text]
 */
function planReply(text = 'Echo a greeting') {
  return {
    thinking: 'plan',
    steps: [{ id: 'greet', goal: text }],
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
 * @param {{ name?: string, reversible?: boolean, run?: Function, schema?: import('zod').ZodType }} [options]
 */
function makeTool({
  name = 'echo',
  reversible = true,
  schema = z.object({ text: z.string() }),
  run,
} = {}) {
  let calls = 0;
  /** @type {unknown[]} */
  const argsSeen = [];
  const tool = defineTool({
    name,
    description: reversible ? 'Returns the text it is given.' : 'Writes a note. Irreversible.',
    inputSchema: schema,
    reversible,
    async run(ctx) {
      calls += 1;
      argsSeen.push(ctx.args);
      if (run) return run(ctx, calls);
      return { text: /** @type {{ text?: string }} */ (ctx.args).text };
    },
  });
  return {
    tool,
    get calls() {
      return calls;
    },
    argsSeen,
  };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {object} options
 */
async function setup(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-cycle-'));
  const dbPath = path.join(root, 'pipeotter.db');
  const store = openStore(dbPath);
  const runId = 'run-1';
  const now = '2026-12-08T10:00:00.000Z';
  store.db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, 1, 'skill', 'greeter', '{}', NULL, 'running', NULL, NULL, NULL, NULL, NULL, ?, ?)
  `).run(runId, now, now);

  const bench = createBench({ root });
  const benchDir = await bench.forJob(runId);
  const driver = mockBrain({
    maker: options.maker ?? [],
    checker: options.checker ?? [],
    fast: options.fast ?? [],
  });
  const brains = createBrains({
    drivers: [driver],
    sleep: async () => {},
  });
  const config = resolveConfig({
    cycle: options.cycle ?? {},
    ...(options.config ?? {}),
  });
  const caps = options.caps ?? createCaps(config.caps);
  const compactor = createCompactor({
    brains,
    fastSpec: 'claude-code/haiku',
    maxResultChars: config.compact.maxResultChars,
  });
  const gates = options.gates ?? createGates({
    bench,
    signoff: options.signoff ?? null,
  });
  const tools = options.tools ?? [makeTool().tool];
  const agent = {
    identity: IDENTITY,
    meta: {
      brains: {
        maker: 'claude-code/sonnet',
        checker: 'claude-code/opus',
        fast: 'claude-code/haiku',
      },
    },
  };
  const skill = {
    name: 'greeter',
    description: 'Greets the user.',
    body: 'Greet the user by name.',
    hands: 'none',
    strategy: options.strategy ?? 'plan-and-act',
    brains: options.brains ?? {},
    tools: tools.map((tool) => tool.name),
    ...(options.skill ?? {}),
  };
  const events = [];
  /** @type {unknown[]} */
  const sessions = [];
  /** @type {unknown[]} */
  const savedCaps = [];
  let session = options.session ?? null;
  const journal = createJournal(store, runId);

  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * @param {object} [overrides]
   */
  function cycle(overrides = {}) {
    return runCycle({
      agent,
      skill,
      task: options.task ?? 'Please greet Asha',
      tools,
      brains,
      gates: overrides.gates ?? gates,
      caps: overrides.caps ?? caps,
      journal: overrides.journal ?? journal,
      compactor,
      benchDir,
      config,
      emit: (event) => events.push(event),
      session: Object.hasOwn(overrides, 'session') ? overrides.session : session,
      setSession(id) {
        session = id;
        sessions.push(id);
      },
      saveCaps(snapshot) {
        savedCaps.push(snapshot);
      },
      signal: overrides.signal,
    });
  }

  return {
    agent,
    skill,
    tools,
    driver,
    events,
    caps,
    store,
    runId,
    bench,
    benchDir,
    journal,
    sessions,
    savedCaps,
    config,
    cycle,
    freshJournal() {
      return createJournal(store, runId);
    },
  };
}

/**
 * @param {string[]} types
 * @param {string[]} expected
 */
function assertSubsequence(types, expected) {
  let index = 0;
  for (const type of types) {
    if (type === expected[index]) index += 1;
    if (index === expected.length) return;
  }
  assert.fail(
    `missing ordered subsequence ${expected.join(' → ')}; got ${types.join(' → ')}`,
  );
}

test('happy path: plan → check → tool → step_done → final → done', async (t) => {
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      planReply('Echo a greeting for Asha'),
      stepReply('tool_call', { tool: 'echo', args: { text: 'Hello Asha' } }),
      stepReply('step_done', { summary: 'echoed the greeting' }),
      { answer: 'Hello Asha' },
    ],
    checker: [verdict(true, 'plan is safe')],
  });

  const result = await ctx.cycle();

  assert.deepEqual(result, { status: 'done', output: { answer: 'Hello Asha' } });
  assert.equal(echo.calls, 1);
  assert.deepEqual(echo.argsSeen, [{ text: 'Hello Asha' }]);
  assert.equal(ctx.caps.snapshot().iterations, 4);
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    [
      'ask:plan:0',
      'ask:check-plan:0',
      'ask:step:greet:0',
      'tool:greet:0:echo',
      'ask:step:greet:1',
      'ask:final',
    ],
  );

  const again = await ctx.cycle({ journal: ctx.freshJournal() });
  assert.deepEqual(again, { status: 'done', output: { answer: 'Hello Asha' } });
  assert.equal(echo.calls, 1);
  assert.equal(
    ctx.driver.calls.filter((call) => call.role === 'maker').length,
    4,
  );
});

test('emits thinking, plan, step, tool_call, tool_result, check, cost, answer', async (t) => {
  const echo = makeTool();
  const note = makeTool({ name: 'write-note', reversible: false });
  const ctx = await setup(t, {
    tools: [echo.tool, note.tool],
    signoff: async () => 'signed',
    maker: [
      {
        thinking: 'two steps',
        steps: [
          { id: 'one', goal: 'Echo hello' },
          { id: 'two', goal: 'Write the note' },
        ],
      },
      stepReply('tool_call', { tool: 'echo', args: { text: 'hello' } }),
      stepReply('step_done', { summary: 'echoed hello' }),
      stepReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      stepReply('step_done', { summary: 'wrote the note' }),
      { answer: 'all done' },
    ],
    checker: [
      verdict(true, 'plan ok'),
      verdict(true, 'note is fine'),
    ],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'done');

  const types = ctx.events.map((event) => event.type);
  for (const type of ['thinking', 'plan', 'step', 'tool_call', 'tool_result', 'check', 'cost', 'answer']) {
    assert.ok(types.includes(type), `missing event ${type}`);
  }
  assertSubsequence(types, [
    'thinking',
    'plan',
    'step',
    'tool_call',
    'tool_result',
    'check',
    'cost',
    'answer',
  ]);

  const plan = ctx.events.find((event) => event.type === 'plan');
  assert.deepEqual(
    plan.steps.map((step) => step.state),
    ['pending', 'pending'],
  );
  const started = ctx.events.find((event) => event.type === 'step' && event.state === 'started');
  assert.equal(started.stepId, 'one');
  const done = ctx.events.find((event) => event.type === 'step' && event.state === 'done');
  assert.equal(done.summary, 'echoed hello');
  const call = ctx.events.find((event) => event.type === 'tool_call');
  assert.equal(call.tool, 'echo');
  assert.deepEqual(call.args, { text: 'hello' });
  assert.equal(call.reversible, true);
  const toolResult = ctx.events.find((event) => event.type === 'tool_result');
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.tool, 'echo');
  assert.equal(typeof toolResult.preview, 'string');
  assert.ok(toolResult.preview.length <= 500);
  assert.ok(toolResult.preview.includes('hello'));
  const check = ctx.events.find((event) => event.type === 'check');
  assert.equal(check.target, 'plan');
  assert.equal(check.approved, true);
  assert.equal(typeof check.feedback, 'string');
  const cost = ctx.events.find((event) => event.type === 'cost');
  assert.equal(typeof cost.costUsd, 'number');
  assert.equal(typeof cost.tokens, 'number');
  assert.equal(typeof cost.iterations, 'number');
  assert.equal(typeof cost.caps.maxIterations, 'number');
  const thinking = ctx.events.find((event) => event.type === 'thinking');
  assert.equal(thinking.role, 'maker');
  assert.equal(typeof thinking.callId, 'string');
  assert.equal(typeof thinking.text, 'string');
  const answer = ctx.events.find((event) => event.type === 'answer');
  assert.equal(answer.text, 'all done');
  const stepCheck = ctx.events.find((event) => event.type === 'check' && event.target === 'step');
  assert.equal(stepCheck.approved, true);
});

test('maker prompt never contains an earlier step\'s raw result', async (t) => {
  const RAW_1 = 'RAW_STEP_ONE_9f3c';
  const RAW_2 = 'RAW_STEP_TWO_9f3c';
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      {
        thinking: 'plan',
        steps: [
          { id: 'one', goal: 'First step goal' },
          { id: 'two', goal: 'Second step goal' },
        ],
      },
      stepReply('tool_call', { tool: 'echo', args: { text: RAW_1 } }),
      stepReply('step_done', { summary: 'finished one' }),
      stepReply('tool_call', { tool: 'echo', args: { text: RAW_2 } }),
      stepReply('step_done', { summary: 'finished two' }),
      { answer: 'both done' },
    ],
    checker: [verdict()],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'done');

  const makers = ctx.driver.calls.filter((call) => call.role === 'maker');
  const later = makers.filter(
    (call) => call.prompt.includes('Work on step two:') || call.prompt.includes('All steps are finished'),
  );
  assert.ok(later.length >= 3);
  for (const call of later) {
    assert.equal(call.prompt.includes(RAW_1), false, call.prompt);
  }
  assert.ok(later.some((call) => call.prompt.includes('finished one')));
  assert.ok(makers.some((call) => call.prompt.includes(RAW_1)));
});

test('maker system prompt identical across turns', async (t) => {
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      planReply(),
      stepReply('tool_call', { tool: 'echo', args: { text: 'hi' } }),
      stepReply('step_done', { summary: 'said hi' }),
      { answer: 'hi' },
    ],
    checker: [verdict()],
  });

  await ctx.cycle();
  const makers = ctx.driver.calls.filter((call) => call.role === 'maker');
  assert.ok(makers.length >= 2);
  const expected = buildSystem({
    identity: IDENTITY,
    skill: { name: ctx.skill.name, body: ctx.skill.body },
    tools: ctx.tools,
  });
  for (const call of makers) {
    assert.equal(call.system, expected);
  }
});

test('checker gets no session and the checker system', async (t) => {
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      planReply(),
      stepReply('tool_call', { tool: 'echo', args: { text: 'hi' } }),
      stepReply('step_done', { summary: 'said hi' }),
      { answer: 'hi' },
    ],
    checker: [verdict(true, 'fine')],
  });

  await ctx.cycle();
  const checkers = ctx.driver.calls.filter((call) => call.role === 'checker');
  assert.ok(checkers.length >= 1);
  const expected = buildCheckerSystem({ identity: IDENTITY });
  for (const call of checkers) {
    assert.equal(call.session, null);
    assert.equal(call.system, expected);
    assert.equal(call.schemaName, 'Verdict');
  }
  assert.ok(ctx.sessions.includes('mock-session'));
  const makers = ctx.driver.calls.filter((call) => call.role === 'maker');
  assert.equal(makers[0].session, null);
  for (const call of makers.slice(1)) {
    assert.equal(call.session, 'mock-session');
  }
});

test('plan rejection feeds feedback into replan prompt', async (t) => {
  const feedback = 'Add a safety check before echoing';
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      planReply('Echo immediately'),
      {
        thinking: 'revised',
        steps: [{ id: 'greet', goal: 'Echo after a safety check' }],
      },
      stepReply('tool_call', { tool: 'echo', args: { text: 'Hello Asha' } }),
      stepReply('step_done', { summary: 'echoed safely' }),
      { answer: 'Hello Asha' },
    ],
    checker: [
      verdict(false, feedback),
      verdict(true, 'good now'),
    ],
  });

  const result = await ctx.cycle();
  assert.deepEqual(result, { status: 'done', output: { answer: 'Hello Asha' } });
  const replans = ctx.driver.calls.filter(
    (call) => call.role === 'maker' && call.schemaName === 'PlanReply',
  );
  assert.equal(replans.length, 2);
  assert.ok(replans[1].prompt.includes(feedback));
});

test('plan rejected maxPlanRejects+1 times → failed plan_rejected', async (t) => {
  const maxPlanRejects = 2;
  const plans = [
    planReply('try one'),
    planReply('try two'),
    planReply('try three'),
  ];
  const ctx = await setup(t, {
    cycle: { maxPlanRejects },
    maker: plans,
    checker: [
      verdict(false, 'no'),
      verdict(false, 'still no'),
      verdict(false, 'no again'),
    ],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'plan_rejected');
  assert.equal(
    ctx.driver.calls.filter((call) => call.role === 'maker').length,
    maxPlanRejects + 1,
  );
  assert.equal(
    ctx.driver.calls.filter((call) => call.role === 'checker').length,
    maxPlanRejects + 1,
  );
});

test('irreversible step checked before gates', async (t) => {
  const order = [];
  const note = makeTool({
    name: 'write-note',
    reversible: false,
    run() {
      order.push('run');
      return { file: 'note.txt' };
    },
  });
  const ctx = await setup(t, {
    tools: [note.tool],
    signoff: async () => {
      order.push('signoff');
      return 'signed';
    },
    maker: [
      planReply('Write the note'),
      stepReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      stepReply('step_done', { summary: 'wrote it' }),
      { answer: 'noted' },
    ],
    checker: [
      verdict(true, 'plan ok'),
      () => {
        order.push('check');
        return verdict(true, 'action ok');
      },
    ],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'done');
  assert.deepEqual(order, ['check', 'signoff', 'run']);
  assert.equal(note.calls, 1);
});

test('step rejected too often → failed step_rejected', async (t) => {
  const maxStepRejects = 2;
  const feedback = 'Do not write that note';
  const note = makeTool({ name: 'write-note', reversible: false });
  const toolCall = stepReply('tool_call', { tool: 'write-note', args: { text: 'secret' } });
  const ctx = await setup(t, {
    cycle: { maxStepRejects },
    tools: [note.tool],
    signoff: async () => 'signed',
    maker: [
      planReply('Write a note'),
      toolCall,
      toolCall,
      toolCall,
    ],
    checker: [
      verdict(true, 'plan ok'),
      verdict(false, feedback),
      verdict(false, feedback),
      verdict(false, 'still no'),
    ],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'step_rejected');
  assert.equal(note.calls, 0);
  const stepCalls = ctx.driver.calls.filter((call) => call.schemaName === 'StepReply');
  assert.equal(stepCalls.length, maxStepRejects + 1);
  assert.ok(stepCalls[1].prompt.includes(feedback));
  assert.ok(stepCalls[2].prompt.includes(feedback));
});

test('two tool errors → replan', async (t) => {
  const messages = ['first boom', 'second boom'];
  const flaky = makeTool({
    name: 'flaky',
    run(_ctx, calls) {
      throw new Error(messages[calls - 1] ?? 'later boom');
    },
  });
  const ctx = await setup(t, {
    tools: [flaky.tool],
    maker: [
      {
        thinking: 'plan',
        steps: [{ id: 's1', goal: 'Use the flaky tool' }],
      },
      stepReply('tool_call', { tool: 'flaky', args: { text: 'a' } }),
      stepReply('tool_call', { tool: 'flaky', args: { text: 'b' } }),
      {
        thinking: 'new plan',
        steps: [{ id: 's2', goal: 'Finish without the tool' }],
      },
      stepReply('step_done', { summary: 'skipped the tool' }),
      { answer: 'done anyway' },
    ],
    checker: [verdict(true, 'plan ok'), verdict(true, 'new plan ok')],
  });

  const result = await ctx.cycle();
  assert.deepEqual(result, { status: 'done', output: { answer: 'done anyway' } });
  assert.equal(flaky.calls, 2);
  const replans = ctx.driver.calls.filter(
    (call) => call.role === 'maker' && call.schemaName === 'PlanReply',
  );
  assert.equal(replans.length, 2);
  assert.ok(replans[1].prompt.includes('The plan needs to change because: tool failed: second boom'));
});

test('invalid maker reply re-asked once with correction, then failed protocol', async (t) => {
  const ctx = await setup(t, {
    maker: [
      { thinking: 'missing the steps' },
      'this is prose, not json',
    ],
    checker: [],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'protocol');
  assert.equal(ctx.driver.calls.length, 2);
  assert.equal(ctx.driver.calls[0].role, 'maker');
  assert.equal(ctx.driver.calls[1].role, 'maker');
  assert.ok(ctx.driver.calls[1].prompt.startsWith(ctx.driver.calls[0].prompt));
  assert.ok(ctx.driver.calls[1].prompt.includes('\n\nYour previous reply was not valid:'));
  assert.ok(
    ctx.driver.calls[1].prompt.includes('Reply again with JSON matching the required shape exactly.'),
  );
  assert.equal(ctx.caps.snapshot().iterations, 2);
  assert.equal(ctx.journal.entries().length, 0);
  assert.equal(ctx.savedCaps.at(-1).iterations, 2);
});

test('caps exceeded → paused caps:iterations', async (t) => {
  const caps = createCaps({
    maxIterations: 1,
    maxCostUsd: 100,
    maxTokens: 1_000_000,
    timeoutMs: 600_000,
  });
  const ctx = await setup(t, {
    caps,
    maker: [
      planReply(),
      stepReply('step_done', { summary: 'should not run' }),
      { answer: 'nope' },
    ],
    checker: [verdict()],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'paused');
  assert.equal(result.error.code, 'caps:iterations');
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'maker').length, 1);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'checker').length, 0);
  assert.equal(ctx.journal.entries().length, 1);
  assert.equal(ctx.journal.entries()[0].key, 'plan:0');
  assert.equal(caps.snapshot().iterations, 1);
});

test('resume after abandoned sign-off runs the tool once', async (t) => {
  let runs = 0;
  let hungSignoffs = 0;
  const note = makeTool({
    name: 'write-note',
    reversible: false,
    run() {
      runs += 1;
      return { file: 'note.txt' };
    },
  });
  const ctx = await setup(t, {
    tools: [note.tool],
    signoff: () => {
      hungSignoffs += 1;
      return new Promise(() => {});
    },
    maker: [
      planReply('Write the note'),
      stepReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      stepReply('step_done', { summary: 'wrote the note' }),
      { answer: 'noted' },
    ],
    checker: [verdict(true, 'plan ok'), verdict(true, 'write it')],
  });

  const abandoned = ctx.cycle();
  abandoned.catch(() => {});
  const started = Date.now();
  while (hungSignoffs < 1) {
    if (Date.now() - started > 1000) {
      abandoned.catch(() => {});
      assert.fail('sign-off was not reached');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(runs, 0);
  assert.equal(ctx.journal.entries().some((entry) => entry.kind === 'tool'), false);

  const gates = createGates({
    bench: ctx.bench,
    signoff: async () => 'signed',
  });
  const result = await ctx.cycle({
    gates,
    journal: ctx.freshJournal(),
  });

  assert.deepEqual(result, { status: 'done', output: { answer: 'noted' } });
  assert.equal(runs, 1);
  assert.equal(hungSignoffs, 1);
  const toolRows = ctx.journal.entries().filter((entry) => entry.kind === 'tool');
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].value.ok, true);
  abandoned.catch(() => {});
});

test('hostile step id cannot write compacted tool result outside bench', async (t) => {
  const hostileId = '../../../../tmp/pwned';
  const largeText = 'x'.repeat(5000);
  const escapePath = path.join(os.tmpdir(), 'tmp', `${hostileId}:0:echo.json`);
  const echo = makeTool({
    run(ctx) {
      return { text: /** @type {{ text?: string }} */ (ctx.args).text };
    },
  });
  const ctx = await setup(t, {
    tools: [echo.tool],
    config: { compact: { maxResultChars: 100 } },
    fast: [{
      thinking: 'sum',
      summary: 'brief',
    }],
    maker: [
      {
        thinking: 'plan',
        steps: [{ id: hostileId, goal: 'Echo a large payload' }],
      },
      stepReply('tool_call', { tool: 'echo', args: { text: largeText } }),
      stepReply('step_done', { summary: 'echoed' }),
      { answer: 'done' },
    ],
    checker: [verdict(true, 'plan ok')],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'done');
  assert.equal(fs.existsSync(escapePath), false);
  const resultsDir = path.join(ctx.benchDir, 'results');
  assert.equal(fs.existsSync(resultsDir), true);
  const saved = fs.readdirSync(resultsDir);
  assert.equal(saved.length, 1);
  assert.ok(!saved[0].includes('..'));
  const savedBody = fs.readFileSync(path.join(resultsDir, saved[0]), 'utf8');
  assert.ok(savedBody.includes(largeText));
});

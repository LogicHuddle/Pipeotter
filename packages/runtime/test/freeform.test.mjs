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
import { buildCheckerSystem, buildSystem, freeformInstruction } from '../src/core/prompts/index.mjs';
import { resolveConfig } from '../src/config.mjs';
import { defineTool } from '../src/define.mjs';
import { openStore } from '../src/store/db.mjs';
import { createJournal } from '../src/store/journal.mjs';

const IDENTITY = 'You are Test, a small assistant for the cycle.';

/**
 * @param {'tool_call' | 'done'} action
 * @param {object} [fields]
 */
function freeformReply(action, fields = {}) {
  return {
    thinking: action,
    action,
    tool: null,
    args: null,
    answer: null,
    ...fields,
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-freeform-'));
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
    strategy: 'freeform',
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

test('loops tool calls until done', async (t) => {
  const RAW_ONE = 'RAW_ONE_9f3c';
  const RAW_TWO = 'RAW_TWO_9f3c';
  const echo = makeTool();
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      freeformReply('tool_call', { tool: 'echo', args: { text: RAW_ONE } }),
      freeformReply('tool_call', { tool: 'echo', args: { text: RAW_TWO } }),
      freeformReply('done', { answer: 'Both echoes are in.' }),
    ],
  });

  const result = await ctx.cycle();

  assert.deepEqual(result, { status: 'done', output: { answer: 'Both echoes are in.' } });
  assert.equal(echo.calls, 2);
  assert.deepEqual(echo.argsSeen, [{ text: RAW_ONE }, { text: RAW_TWO }]);
  assert.equal(ctx.caps.snapshot().iterations, 3);
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    [
      'ask:turn:0',
      'tool:t0:0:echo',
      'ask:turn:1',
      'tool:t1:1:echo',
      'ask:turn:2',
    ],
  );

  const makers = ctx.driver.calls.filter((call) => call.role === 'maker');
  assert.equal(makers.length, 3);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'checker').length, 0);
  const expectedSystem = buildSystem({
    identity: IDENTITY,
    skill: { name: ctx.skill.name, body: ctx.skill.body },
    tools: ctx.tools,
  });
  const instruction = freeformInstruction();
  for (const call of makers) {
    assert.equal(call.schemaName, 'FreeformReply');
    assert.equal(call.system, expectedSystem);
    assert.equal(call.prompt.includes('# Plan'), false);
    assert.ok(call.prompt.includes(instruction));
    assert.ok(call.prompt.includes('# Task\nPlease greet Asha'));
  }
  assert.equal(makers[0].prompt.includes('# Finished steps'), false);
  assert.equal(makers[0].prompt.includes('# Latest result'), false);
  assert.ok(makers[1].prompt.includes('- t0:'));
  assert.equal(makers[1].prompt.includes('- t1:'), false);
  assert.ok(makers[1].prompt.includes(RAW_ONE));
  assert.equal(makers[1].prompt.includes(RAW_TWO), false);
  assert.ok(makers[2].prompt.includes('- t0:'));
  assert.ok(makers[2].prompt.includes('- t1:'));
  assert.ok(makers[2].prompt.includes(RAW_ONE));
  const latest = makers[2].prompt.slice(makers[2].prompt.indexOf('# Latest result'));
  assert.ok(latest.includes(RAW_TWO));
  assert.equal(latest.includes(RAW_ONE), false);

  const again = await ctx.cycle({ journal: ctx.freshJournal() });
  assert.deepEqual(again, { status: 'done', output: { answer: 'Both echoes are in.' } });
  assert.equal(echo.calls, 2);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'maker').length, 3);
});

test('irreversible call checked by checker', async (t) => {
  const order = [];
  const feedback = 'Do not write that note';
  const task = 'Please greet Asha';
  const note = makeTool({
    name: 'write-note',
    reversible: false,
    run() {
      order.push('run');
      return { file: 'note.txt' };
    },
  });
  const ctx = await setup(t, {
    task,
    tools: [note.tool],
    signoff: async () => {
      order.push('signoff');
      return 'signed';
    },
    maker: [
      freeformReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      freeformReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      freeformReply('done', { answer: 'noted' }),
    ],
    checker: [
      () => {
        order.push('check');
        return verdict(false, feedback);
      },
      () => {
        order.push('check');
        return verdict(true, 'action ok');
      },
    ],
  });

  const result = await ctx.cycle();

  assert.deepEqual(result, { status: 'done', output: { answer: 'noted' } });
  assert.deepEqual(order, ['check', 'check', 'signoff', 'run']);
  assert.equal(note.calls, 1);
  assert.deepEqual(note.argsSeen, [{ text: 'hello' }]);
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    [
      'ask:turn:0',
      'ask:check-step:t0:0',
      'ask:turn:1',
      'ask:check-step:t1:1',
      'tool:t1:1:write-note',
      'ask:turn:2',
    ],
  );

  const makers = ctx.driver.calls.filter((call) => call.role === 'maker');
  assert.equal(makers[0].prompt.includes('# Checker feedback'), false);
  assert.ok(makers[1].prompt.includes('# Checker feedback'));
  assert.ok(makers[1].prompt.includes(feedback));
  assert.equal(makers[1].prompt.includes('# Plan'), false);

  const checkers = ctx.driver.calls.filter((call) => call.role === 'checker');
  assert.equal(checkers.length, 2);
  const expectedChecker = buildCheckerSystem({ identity: IDENTITY });
  for (const call of checkers) {
    assert.equal(call.session, null);
    assert.equal(call.system, expectedChecker);
    assert.equal(call.schemaName, 'Verdict');
    assert.ok(call.prompt.includes('Tool: write-note (irreversible)'));
    assert.ok(call.prompt.includes('"text": "hello"'));
  }
  assert.match(checkers[0].prompt, /# Step\nt0\. Please greet Asha/);
  assert.match(checkers[1].prompt, /# Step\nt1\. Please greet Asha/);

  const checks = ctx.events.filter((event) => event.type === 'check');
  assert.equal(checks.length, 2);
  assert.deepEqual(checks[0], { type: 'check', target: 'step', approved: false, feedback });
  assert.equal(checks[1].target, 'step');
  assert.equal(checks[1].approved, true);
  const types = ctx.events.map((event) => event.type);
  const toolAt = types.indexOf('tool_call');
  assert.equal(types.filter((type) => type === 'tool_call').length, 1);
  assert.ok(types.indexOf('check') < toolAt);
});

test('caps stop as paused', async (t) => {
  const caps = createCaps({
    maxIterations: 1,
    maxCostUsd: 100,
    maxTokens: 1_000_000,
    timeoutMs: 600_000,
  });
  const echo = makeTool();
  const ctx = await setup(t, {
    caps,
    tools: [echo.tool],
    maker: [
      freeformReply('tool_call', { tool: 'echo', args: { text: 'hello' } }),
      freeformReply('done', { answer: 'should not run' }),
    ],
    checker: [verdict()],
  });

  const result = await ctx.cycle();

  assert.equal(result.status, 'paused');
  assert.equal(result.error.code, 'caps:iterations');
  assert.equal(echo.calls, 0);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'maker').length, 1);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'checker').length, 0);
  assert.equal(ctx.journal.entries().length, 1);
  assert.equal(ctx.journal.entries()[0].key, 'turn:0');
  assert.equal(caps.snapshot().iterations, 1);
});

test('emits the same events as plan-and-act except plan/step', async (t) => {
  const echo = makeTool();
  const note = makeTool({ name: 'write-note', reversible: false });
  const ctx = await setup(t, {
    tools: [echo.tool, note.tool],
    signoff: async () => 'signed',
    maker: [
      freeformReply('tool_call', { tool: 'echo', args: { text: 'hello' } }),
      freeformReply('tool_call', { tool: 'write-note', args: { text: 'hello' } }),
      freeformReply('done', { answer: 'all done' }),
    ],
    checker: [verdict(true, 'note is fine')],
  });

  const result = await ctx.cycle();
  assert.equal(result.status, 'done');

  const types = ctx.events.map((event) => event.type);
  for (const type of ['thinking', 'tool_call', 'tool_result', 'check', 'cost', 'answer']) {
    assert.ok(types.includes(type), `missing event ${type}`);
  }
  assert.equal(types.includes('plan'), false);
  assert.equal(types.includes('step'), false);
  assertSubsequence(types, [
    'thinking',
    'tool_call',
    'tool_result',
    'check',
    'cost',
    'answer',
  ]);

  const calls = ctx.events.filter((event) => event.type === 'tool_call');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tool, 'echo');
  assert.deepEqual(calls[0].args, { text: 'hello' });
  assert.equal(calls[0].reversible, true);
  assert.equal(calls[1].tool, 'write-note');
  assert.equal(calls[1].reversible, false);

  const toolResult = ctx.events.find((event) => event.type === 'tool_result');
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.tool, 'echo');
  assert.equal(typeof toolResult.preview, 'string');
  assert.ok(toolResult.preview.length <= 500);
  assert.ok(toolResult.preview.includes('hello'));

  const check = ctx.events.find((event) => event.type === 'check');
  assert.equal(check.target, 'step');
  assert.equal(check.approved, true);
  assert.equal(typeof check.feedback, 'string');
  assert.equal(ctx.events.some((event) => event.type === 'check' && event.target === 'plan'), false);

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
});

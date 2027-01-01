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
import { createGates } from '../src/core/gates.mjs';
import { resolveConfig } from '../src/config.mjs';
import { defineTool, defineWorkflow } from '../src/define.mjs';
import { openStore } from '../src/store/db.mjs';
import { createJournal } from '../src/store/journal.mjs';
import { runWorkflow } from '../src/workflow/runner.mjs';

const IDENTITY = 'You are Test, a small assistant for workflows.';
const SKILL_BODY = 'Write a careful title.';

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

/**
 * @param {{ name?: string, reversible?: boolean, run?: Function }} [options]
 */
function makeTool({ name = 'echo', reversible = true, run } = {}) {
  let calls = 0;
  /** @type {unknown[]} */
  const argsSeen = [];
  const tool = defineTool({
    name,
    description: reversible ? 'Returns the text it is given.' : 'Writes a note. Irreversible.',
    inputSchema: z.object({ text: z.string() }),
    reversible,
    async run(ctx) {
      calls += 1;
      argsSeen.push(ctx.args);
      if (run) return run(ctx, calls);
      if (name === 'write-note') return { file: 'note.txt' };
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
 * @param {Function} run
 * @param {{ name?: string, tools?: string[], schema?: import('zod').ZodType }} [meta]
 */
function workflow(run, { name = 'sample', tools = ['echo'], schema = z.object({}) } = {}) {
  return defineWorkflow({
    meta: {
      name,
      description: 'Test workflow.',
      tools,
      inputSchema: schema,
    },
    run,
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {object} options
 */
async function setup(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-workflow-'));
  const store = openStore(path.join(root, 'pipeotter.db'));
  const runId = 'run-1';
  const now = '2026-12-08T10:00:00.000Z';
  store.db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, 1, 'workflow', 'sample', '{}', NULL, 'running', NULL, NULL, NULL, NULL, NULL, ?, ?)
  `).run(runId, now, now);

  const bench = createBench({ root });
  const benchDir = await bench.forJob(runId);
  const skillDir = path.join(root, 'skills', 'writer');
  fs.mkdirSync(skillDir, { recursive: true });
  const driver = mockBrain({
    maker: options.maker ?? [],
    checker: options.checker ?? [],
    fast: options.fast ?? [],
  });
  const brains = createBrains({ drivers: [driver], sleep: async () => {} });
  const config = resolveConfig({ cycle: options.cycle ?? {} });
  const caps = options.caps ?? createCaps(config.caps);
  const compactor = createCompactor({
    brains,
    fastSpec: 'claude-code/haiku',
    maxResultChars: config.compact.maxResultChars,
  });
  const tools = options.tools ?? [makeTool().tool];
  const gates = options.gates ?? createGates({
    bench,
    signoff: options.signoff ?? (async () => 'signed'),
  });
  const agent = {
    identity: IDENTITY,
    meta: {
      brains: {
        maker: 'claude-code/sonnet',
        checker: 'claude-code/opus',
        fast: 'claude-code/haiku',
      },
    },
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    skills: new Map([
      ['writer', {
        name: 'writer',
        description: 'Writes files.',
        body: SKILL_BODY,
        dir: skillDir,
        tools: [],
        hands: 'files',
        strategy: 'plan-and-act',
        brains: {},
        scripts: [],
      }],
    ]),
  };
  const events = [];
  /** @type {unknown[]} */
  const sessions = [];
  /** @type {unknown[]} */
  const savedCaps = [];
  let session = options.session ?? null;
  const journal = createJournal(store, runId);
  const signal = options.signal;

  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * @param {object} [overrides]
   */
  function run(overrides = {}) {
    return runWorkflow({
      agent,
      workflow: overrides.workflow ?? options.workflow,
      input: Object.hasOwn(overrides, 'input') ? overrides.input : (options.input ?? {}),
      brains,
      gates: overrides.gates ?? gates,
      caps: overrides.caps ?? caps,
      journal: overrides.journal ?? journal,
      compactor,
      benchDir,
      config,
      waitFor: overrides.waitFor ?? options.waitFor ?? (async () => {
        throw new Error('unexpected waitFor');
      }),
      emit: (event) => events.push(event),
      signal: Object.hasOwn(overrides, 'signal') ? overrides.signal : signal,
      session: Object.hasOwn(overrides, 'session') ? overrides.session : session,
      setSession(id) {
        session = id;
        sessions.push(id);
      },
      saveCaps(snapshot) {
        savedCaps.push(snapshot);
      },
    });
  }

  return {
    agent,
    driver,
    events,
    caps,
    store,
    runId,
    bench,
    benchDir,
    skillDir,
    journal,
    sessions,
    savedCaps,
    config,
    run,
    freshJournal() {
      return createJournal(store, runId);
    },
  };
}

test('runs fixed steps in order', async (t) => {
  const echo = makeTool({ name: 'echo' });
  const note = makeTool({ name: 'write-note', reversible: false });
  /** @type {string[]} */
  const timeline = [];
  const signal = new AbortController().signal;
  const ctx = await setup(t, {
    tools: [echo.tool, note.tool],
    input: { topic: 'tea', extra: true },
    signal,
    maker: [
      () => {
        timeline.push('maker');
        return { title: 'Morning' };
      },
    ],
    checker: [
      () => {
        timeline.push('checker');
        return { approved: true, feedback: 'ok' };
      },
    ],
    workflow: workflow(async ({ input, tool, decide, bench, log, signal: seenSignal }) => {
      assert.equal(typeof log, 'function');
      log('starting');
      timeline.push('echo');
      const echoed = await tool('echo', { text: input.topic });
      const pick = await decide({
        question: 'Choose a title',
        context: { topic: echoed.text },
        returns: z.object({ title: z.string() }),
      });
      timeline.push('write-note');
      const noted = await tool('write-note', { text: pick.title });
      assert.equal(bench, ctxBench);
      assert.equal(seenSignal, signal);
      return { topic: input.topic, echoed: echoed.text, title: pick.title, file: noted.file };
    }, {
      tools: ['echo', 'write-note'],
      schema: z.object({ topic: z.string() }),
    }),
  });
  const ctxBench = ctx.benchDir;

  const result = await ctx.run();

  assert.deepEqual(result, {
    status: 'done',
    output: { topic: 'tea', echoed: 'tea', title: 'Morning', file: 'note.txt' },
  });
  assert.deepEqual(timeline, ['echo', 'maker', 'checker', 'write-note']);
  assert.equal(echo.calls, 1);
  assert.deepEqual(echo.argsSeen, [{ text: 'tea' }]);
  assert.equal(note.calls, 1);
  assert.deepEqual(note.argsSeen, [{ text: 'Morning' }]);
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    [
      'tool:w1:echo',
      'ask:w2:decide:0',
      'ask:w2:decide:check:0',
      'decide:w2:decide',
      'tool:w3:write-note',
    ],
  );
  assert.deepEqual(
    ctx.journal.entries().find((entry) => entry.kind === 'decide')?.value,
    { title: 'Morning' },
  );
  assert.equal(ctx.sessions.at(-1), 'mock-session');
  assert.ok(ctx.savedCaps.length >= 1);

  const callsBefore = ctx.driver.calls.length;
  const entriesBefore = ctx.journal.entries().length;
  const again = await ctx.run({ journal: ctx.freshJournal() });
  assert.deepEqual(again, result);
  assert.equal(echo.calls, 1);
  assert.equal(note.calls, 1);
  assert.equal(ctx.driver.calls.length, callsBefore);
  assert.equal(ctx.journal.entries().length, entriesBefore);
});

test('emits tool_call, tool_result, decide, check, build events', async (t) => {
  const echo = makeTool({ name: 'echo' });
  const ctx = await setup(t, {
    tools: [echo.tool],
    maker: [
      { title: 'Day' },
      (req) => {
        fs.writeFileSync(path.join(req.cwd, 'page.html'), '<p>day</p>');
        return 'Wrote page.html';
      },
    ],
    checker: [{ approved: true, feedback: 'ok' }],
    workflow: workflow(async ({ tool, decide, build }) => {
      await tool('echo', { text: 'hi' });
      await decide({
        question: 'Title?',
        context: { t: 'hi' },
        returns: z.object({ title: z.string() }),
        skill: 'writer',
      });
      await build({ skill: 'writer', input: { topic: 'day' } });
      return { ok: true };
    }),
  });

  const result = await ctx.run();
  assert.deepEqual(result, { status: 'done', output: { ok: true } });
  assertSubsequence(
    ctx.events.map((event) => event.type),
    ['tool_call', 'tool_result', 'decide', 'check', 'build'],
  );

  const call = ctx.events.find((event) => event.type === 'tool_call');
  assert.equal(call.tool, 'echo');
  assert.deepEqual(call.args, { text: 'hi' });
  assert.equal(call.reversible, true);

  const toolResult = ctx.events.find((event) => event.type === 'tool_result');
  assert.equal(toolResult.tool, 'echo');
  assert.equal(toolResult.ok, true);
  assert.match(toolResult.preview, /hi/);

  const decisions = ctx.events.filter((event) => event.type === 'decide');
  assert.equal(decisions[0].question, 'Title?');
  assert.deepEqual(decisions[0].proposal, { title: 'Day' });
  assert.equal(decisions[0].final, false);
  assert.equal(decisions.at(-1).final, true);
  assert.deepEqual(decisions.at(-1).proposal, { title: 'Day' });

  const check = ctx.events.find((event) => event.type === 'check');
  assert.deepEqual(check, {
    type: 'check',
    target: 'decision',
    approved: true,
    feedback: 'ok',
  });

  const build = ctx.events.find((event) => event.type === 'build');
  assert.deepEqual(build, { type: 'build', files: ['page.html'] });
});

test('tool outside meta.tools rejected', async (t) => {
  const echo = makeTool({ name: 'echo' });
  const note = makeTool({ name: 'write-note', reversible: false });
  const ctx = await setup(t, {
    tools: [echo.tool, note.tool],
    workflow: workflow(async ({ tool }) => {
      await tool('write-note', { text: 'nope' });
      return { ok: true };
    }, { tools: ['echo'] }),
  });

  const result = await ctx.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'tool_failed');
  assert.equal(result.error.message, 'tool not listed in workflow meta.tools');
  assert.equal(echo.calls, 0);
  assert.equal(note.calls, 0);
  assert.equal(ctx.journal.entries().length, 0);
  assert.equal(ctx.driver.calls.length, 0);
});

test('decide uses maker then checker', async (t) => {
  const ctx = await setup(t, {
    maker: [{ title: 'Morning' }],
    checker: [{ approved: true, feedback: 'fits the topic' }],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: { topic: 'tea' },
        returns: z.object({ title: z.string() }),
        skill: 'writer',
      });
    }),
  });

  const result = await ctx.run();
  assert.deepEqual(result, { status: 'done', output: { title: 'Morning' } });
  assert.deepEqual(ctx.driver.calls.map((call) => call.role), ['maker', 'checker']);

  const [makerCall, checkerCall] = ctx.driver.calls;
  assert.equal(makerCall.model, 'sonnet');
  assert.equal(checkerCall.model, 'opus');
  assert.equal(makerCall.session, null);
  assert.equal(checkerCall.session, null);
  assert.equal(makerCall.hands, 'none');
  assert.equal(checkerCall.hands, 'none');
  assert.equal(makerCall.schemaName, 'Decide');
  assert.equal(checkerCall.schemaName, 'Verdict');
  assert.match(makerCall.system, /You have no tools in this conversation\./);
  assert.match(makerCall.system, new RegExp(SKILL_BODY));
  assert.match(makerCall.system, /# Current skill: writer/);
  assert.equal(makerCall.system.includes('# Tools you may request'), false);
  assert.match(makerCall.prompt, /Choose a title/);
  assert.match(makerCall.prompt, /# Context\n\{\n  "topic": "tea"\n\}/);
  assert.match(checkerCall.prompt, /Choose a title/);
  assert.match(checkerCall.prompt, /"title": "Morning"/);
  assert.match(checkerCall.system, /Your role: checker/);
  assert.equal(ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`).join(','),
    'ask:w1:decide:0,ask:w1:decide:check:0,decide:w1:decide');
});

test('decide rejected repeatedly asks human via waitFor', async (t) => {
  /** @type {object[]} */
  const asks = [];
  const ctx = await setup(t, {
    cycle: { maxStepRejects: 1 },
    maker: [{ title: 'A' }, { title: 'B' }],
    checker: [
      { approved: false, feedback: 'no' },
      { approved: false, feedback: 'still no' },
    ],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: { topic: 'tea' },
        returns: z.object({ title: z.string() }),
      });
    }),
    waitFor: async (question) => {
      asks.push(question);
      if (asks.length === 1) return { title: 1 };
      return { title: 'Tea' };
    },
  });

  const result = await ctx.run();
  assert.deepEqual(result, { status: 'done', output: { title: 'Tea' } });
  assert.deepEqual(ctx.driver.calls.map((call) => call.role), [
    'maker', 'checker', 'maker', 'checker',
  ]);
  assert.match(ctx.driver.calls[2].prompt, /# Checker feedback\nno/);
  assert.equal(asks.length, 2);
  assert.equal(asks[0].kind, 'input');
  assert.equal(asks[0].question, 'Choose a title');
  assert.deepEqual(asks[0].payload, { proposal: { title: 'B' }, feedback: 'still no' });
  assert.equal(asks[1].kind, 'input');
  assert.equal(asks[1].question, 'Choose a title');
  assert.deepEqual(asks[1].payload.proposal, { title: 'B' });
  assert.match(asks[1].payload.feedback, /title: Invalid input: expected string, received number/);
  assert.deepEqual(
    ctx.journal.entries().find((entry) => entry.kind === 'decide')?.value,
    { title: 'Tea' },
  );

  const again = await ctx.run({
    journal: ctx.freshJournal(),
    waitFor: async () => {
      throw new Error('asked again');
    },
  });
  assert.deepEqual(again, result);
  assert.equal(asks.length, 2);
});

test('decide with check:false skips checker', async (t) => {
  const ctx = await setup(t, {
    maker: [{ title: 'Plain' }],
    checker: [{ approved: false, feedback: 'should not run' }],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: { topic: 'tea' },
        returns: z.object({ title: z.string() }),
        check: false,
      });
    }),
  });

  const result = await ctx.run();
  assert.deepEqual(result, { status: 'done', output: { title: 'Plain' } });
  assert.deepEqual(ctx.driver.calls.map((call) => call.role), ['maker']);
  assert.equal(ctx.events.some((event) => event.type === 'check'), false);
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    ['ask:w1:decide:0', 'decide:w1:decide'],
  );
});

test('build reports files written inside bench', async (t) => {
  /** @type {object | null} */
  let captured = null;
  const ctx = await setup(t, {
    maker: [
      (req) => {
        captured = req;
        fs.mkdirSync(path.join(req.cwd, 'sub'), { recursive: true });
        fs.mkdirSync(path.join(req.cwd, 'results'), { recursive: true });
        fs.writeFileSync(path.join(req.cwd, 'out.txt'), 'hello');
        fs.writeFileSync(path.join(req.cwd, 'sub', 'nested.txt'), 'n');
        fs.writeFileSync(path.join(req.cwd, 'results', 'skip.txt'), 'no');
        return 'Wrote the page.';
      },
    ],
    workflow: workflow(async ({ build }) => {
      return build({ skill: 'writer', input: { topic: 'day' } });
    }),
  });
  fs.writeFileSync(path.join(ctx.benchDir, 'keep.txt'), 'stay');
  fs.mkdirSync(path.join(ctx.benchDir, 'results'), { recursive: true });
  fs.writeFileSync(path.join(ctx.benchDir, 'results', 'old.txt'), 'old');

  const result = await ctx.run();
  assert.equal(captured?.cwd, ctx.benchDir);
  assert.equal(captured?.hands, 'files');
  assert.deepEqual(captured?.readDirs, [ctx.skillDir]);
  assert.equal(captured?.role, 'maker');
  assert.match(captured?.system ?? '', /You may read and write files/);
  assert.match(captured?.system ?? '', new RegExp(SKILL_BODY));
  assert.equal((captured?.system ?? '').includes('You have no tools in this conversation.'), false);
  assert.match(captured?.prompt ?? '', /# Input\n\{\n  "topic": "day"\n\}/);
  assert.deepEqual(result, {
    status: 'done',
    output: { files: ['out.txt', 'sub/nested.txt'], summary: 'Wrote the page.' },
  });
  assert.deepEqual(ctx.events.find((event) => event.type === 'build'), {
    type: 'build',
    files: ['out.txt', 'sub/nested.txt'],
  });
  assert.deepEqual(
    ctx.journal.entries().map((entry) => `${entry.kind}:${entry.key}`),
    ['ask:w1:build', 'build:w1:build'],
  );

  const again = await ctx.run({ journal: ctx.freshJournal() });
  assert.deepEqual(again, result);
  assert.equal(ctx.driver.calls.length, 1);
});

test('restart while awaiting signoff asks again and runs tool once', async (t) => {
  let hungSignoffs = 0;
  let signed = 0;
  const echo = makeTool({ name: 'echo' });
  const note = makeTool({ name: 'write-note', reversible: false });
  const ctx = await setup(t, {
    tools: [echo.tool, note.tool],
    signoff: () => {
      hungSignoffs += 1;
      return new Promise(() => {});
    },
    workflow: workflow(async ({ tool }) => {
      const echoed = await tool('echo', { text: 'hi' });
      const noted = await tool('write-note', { text: 'hello' });
      return { echoed: echoed.text, file: noted.file };
    }, { tools: ['echo', 'write-note'] }),
  });

  const abandoned = ctx.run();
  abandoned.catch(() => {});
  const started = Date.now();
  while (hungSignoffs < 1) {
    if (Date.now() - started > 1000) {
      abandoned.catch(() => {});
      assert.fail('sign-off was not reached');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(echo.calls, 1);
  assert.equal(note.calls, 0);
  assert.equal(
    ctx.journal.entries().some((entry) => entry.kind === 'tool' && entry.key === 'w2:write-note'),
    false,
  );

  const gates = createGates({
    bench: ctx.bench,
    signoff: async ({ tool, args }) => {
      signed += 1;
      assert.equal(tool, 'write-note');
      assert.deepEqual(args, { text: 'hello' });
      return 'signed';
    },
  });
  const result = await ctx.run({
    gates,
    journal: ctx.freshJournal(),
  });

  assert.deepEqual(result, {
    status: 'done',
    output: { echoed: 'hi', file: 'note.txt' },
  });
  assert.equal(echo.calls, 1);
  assert.equal(note.calls, 1);
  assert.equal(hungSignoffs, 1);
  assert.equal(signed, 1);
  const toolRows = ctx.journal.entries().filter((entry) => entry.kind === 'tool');
  assert.equal(toolRows.length, 2);
  assert.equal(toolRows[1].key, 'w2:write-note');
  assert.equal(toolRows[1].value.ok, true);
  abandoned.catch(() => {});
});

test('divergent replay fails journal_divergence', async (t) => {
  const echo = makeTool({ name: 'echo' });
  const ctx = await setup(t, {
    tools: [echo.tool],
    workflow: workflow(async ({ tool }) => {
      await tool('echo', { text: 'hi' });
      return { ok: true };
    }),
  });
  ctx.journal.record('tool', 'w1:other', { ok: true, value: { text: 'x' } });

  const result = await ctx.run({ journal: ctx.freshJournal() });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'journal_divergence');
  assert.equal(echo.calls, 0);
});

test('invalid input fails before run', async (t) => {
  let ran = false;
  const ctx = await setup(t, {
    input: {},
    maker: [{ title: 'nope' }],
    workflow: workflow(async () => {
      ran = true;
      return { ok: true };
    }, { schema: z.object({ topic: z.string() }) }),
  });

  const result = await ctx.run();
  assert.equal(ran, false);
  assert.deepEqual(result, {
    status: 'failed',
    error: {
      code: 'invalid_input',
      message: 'topic: Invalid input: expected string, received undefined',
    },
  });
  assert.equal(ctx.journal.entries().length, 0);
  assert.equal(ctx.driver.calls.length, 0);
  assert.equal(ctx.events.some((event) => event.type === 'error' && event.code === 'invalid_input'), true);
});

test('caps after a brain call return paused', async (t) => {
  const caps = createCaps({
    maxIterations: 1,
    maxCostUsd: 100,
    maxTokens: 1_000_000,
    timeoutMs: 600_000,
  });
  const ctx = await setup(t, {
    caps,
    maker: [{ title: 'X' }, { title: 'should not run' }],
    checker: [{ approved: true, feedback: 'ok' }],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: { topic: 'tea' },
        returns: z.object({ title: z.string() }),
      });
    }),
  });

  const result = await ctx.run();
  assert.equal(result.status, 'paused');
  assert.equal(result.error.code, 'caps:iterations');
  assert.match(result.error.message, /iterations/);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'maker').length, 1);
  assert.equal(ctx.driver.calls.filter((call) => call.role === 'checker').length, 0);
  assert.equal(ctx.journal.entries().length, 1);
  assert.equal(ctx.journal.entries()[0].key, 'w1:decide:0');
});

test('invalid maker reply fails protocol', async (t) => {
  const ctx = await setup(t, {
    maker: ['nope', 'still nope'],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: { topic: 'tea' },
        returns: z.object({ title: z.string() }),
      });
    }),
  });

  const result = await ctx.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'protocol');
  assert.match(result.error.message, /no JSON object found/);
});

test('brain failure keeps its code', async (t) => {
  const ctx = await setup(t, {
    maker: [{ throw: { code: 'brain_auth', message: 'not logged in' } }],
    workflow: workflow(async ({ decide }) => {
      return decide({
        question: 'Choose a title',
        context: {},
        returns: z.object({ title: z.string() }),
      });
    }),
  });

  const result = await ctx.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'brain_auth');
  assert.equal(result.error.message, 'not logged in');
});

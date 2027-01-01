import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createBrains } from '../src/brains/registry.mjs';
import { triagePrompts } from '../src/core/prompts/index.mjs';
import { triage } from '../src/core/triage.mjs';
import { TriageReply } from '../src/core/schemas.mjs';
import { BrainError } from '../src/errors.mjs';

/**
 * @param {object} input
 * @param {Array<[string, object]>} [input.skills]
 * @param {Array<[string, object]>} [input.workflows]
 */
function mockAgent({ skills = [], workflows = [] }) {
  return {
    meta: { brains: { fast: 'claude-code/haiku' } },
    skills: new Map(skills),
    workflows: new Map(workflows),
  };
}

/**
 * @param {(req: object) => Promise<object>} ask
 */
function brainsWith(ask) {
  return createBrains({
    drivers: [{ name: 'claude-code', ask }],
    sleep: async () => {},
  });
}

/**
 * @param {unknown} data
 */
function triageData(data) {
  return {
    data,
    text: JSON.stringify(data),
    session: null,
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
  };
}

const greeter = ['greeter', { name: 'greeter', description: 'Greets by name' }];
const topicSchema = z.object({ topic: z.string() });
const noteDay = [
  'note-day',
  {
    meta: {
      name: 'note-day',
      description: 'Writes a note',
      inputSchema: topicSchema,
      trigger: { onRequest: true },
    },
  },
];

test('routes to skill', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const reply = {
    needsAction: true,
    kind: 'skill',
    name: 'greeter',
    input: null,
    reason: 'fits greeter',
  };
  /** @type {object[]} */
  const events = [];
  const brains = brainsWith(async (req) => {
    assert.equal(req.role, 'fast');
    assert.equal(req.schema, TriageReply);
    assert.equal(req.schemaName, 'TriageReply');
    const expected = triagePrompts({ agent, text: 'greet Asha' });
    assert.equal(req.system, expected.system);
    assert.equal(req.prompt, expected.prompt);
    req.onEvent?.({ kind: 'thinking', text: 'route skill' });
    return triageData(reply);
  });

  const out = await triage({
    agent,
    text: 'greet Asha',
    brains,
    emit: (evt) => events.push(evt),
  });
  assert.deepEqual(out, { kind: 'skill', name: 'greeter' });
  assert.deepEqual(events, [
    { type: 'thinking', role: 'fast', callId: 'triage', text: 'route skill' },
  ]);
});

test('routes to workflow with parsed input', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: true,
      kind: 'workflow',
      name: 'note-day',
      input: { topic: 'Monday', unused: null },
      reason: 'note request',
    }),
  );

  const out = await triage({
    agent,
    text: 'note Monday',
    brains,
    emit: () => {},
  });
  assert.deepEqual(out, { kind: 'workflow', name: 'note-day', input: { topic: 'Monday' } });
});

test('plain question → chat', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: false,
      kind: 'none',
      name: null,
      input: null,
      reason: 'just chatting',
    }),
  );

  const out = await triage({
    agent,
    text: 'what is Pipeotter?',
    brains,
    emit: () => {},
  });
  assert.deepEqual(out, { kind: 'chat' });
});

test('action with no match → none', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: true,
      kind: 'none',
      name: null,
      input: null,
      reason: 'no workflow fits billing',
    }),
  );

  const out = await triage({
    agent,
    text: 'file my taxes',
    brains,
    emit: () => {},
  });
  assert.deepEqual(out, { kind: 'none', reason: 'no workflow fits billing' });
});

test('hallucinated name → none', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: true,
      kind: 'skill',
      name: 'invented-skill',
      input: null,
      reason: 'oops',
    }),
  );

  const out = await triage({
    agent,
    text: 'do something',
    brains,
    emit: () => {},
  });
  assert.deepEqual(out, { kind: 'none', reason: 'unknown "invented-skill"' });
});

test('invalid workflow input → none with zod message', async () => {
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: true,
      kind: 'workflow',
      name: 'note-day',
      input: { topic: null },
      reason: 'note',
    }),
  );

  const out = await triage({
    agent,
    text: 'write a note',
    brains,
    emit: () => {},
  });
  assert.equal(out.kind, 'none');
  assert.match(/** @type {{ reason: string }} */ (out).reason, /^missing or invalid input: /);
  assert.match(/** @type {{ reason: string }} */ (out).reason, /topic/);
});

test('no skills/workflows → chat without brain call', async () => {
  const agent = mockAgent({});
  let calls = 0;
  const brains = brainsWith(async () => {
    calls += 1;
    throw new Error('brain should not run');
  });

  const out = await triage({ agent, text: 'hello', brains, emit: () => {} });
  assert.deepEqual(out, { kind: 'chat' });
  assert.equal(calls, 0);
});

test('brain failure → triage unavailable', async () => {
  const agent = mockAgent({ skills: [greeter] });
  const brains = brainsWith(async () => {
    throw new BrainError('brain_auth', 'login required');
  });

  const out = await triage({ agent, text: 'hi', brains, emit: () => {} });
  assert.deepEqual(out, { kind: 'none', reason: 'triage unavailable: login required' });
});

test('schedule-only workflow name → unknown', async () => {
  const nightly = [
    'nightly',
    {
      meta: {
        name: 'nightly',
        description: 'Runs at night',
        inputSchema: topicSchema,
        trigger: { onRequest: false, schedule: '0 0 * * *' },
      },
    },
  ];
  const agent = mockAgent({ skills: [greeter], workflows: [noteDay, nightly] });
  const brains = brainsWith(async () =>
    triageData({
      needsAction: true,
      kind: 'workflow',
      name: 'nightly',
      input: { topic: 'x' },
      reason: 'picked nightly',
    }),
  );

  const out = await triage({ agent, text: 'run nightly', brains, emit: () => {} });
  assert.deepEqual(out, { kind: 'none', reason: 'unknown "nightly"' });
});
test('triage charges its usage', async () => {
  const agent = mockAgent({ skills: [greeter] });
  const usage = { inputTokens: 7, outputTokens: 3, costUsd: 0.01 };
  const brains = brainsWith(async () => ({
    ...triageData({ needsAction: false, kind: 'none', name: null, input: null, reason: 'chat' }),
    usage,
  }));
  const charged = [];
  await triage({ agent, text: 'hi', brains, emit: () => {}, charge: (u) => charged.push(u) });
  assert.deepEqual(charged, [usage]);

  const failing = brainsWith(async () => {
    throw new BrainError('brain_auth', 'login required');
  });
  const none = [];
  await triage({ agent, text: 'hi', brains: failing, emit: () => {}, charge: (u) => none.push(u) });
  assert.deepEqual(none, []);
});

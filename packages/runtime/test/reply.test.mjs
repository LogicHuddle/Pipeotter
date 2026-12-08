import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { BrainError } from '../src/errors.mjs';
import { extractJson, correctionPrompt, parseReply } from '../src/core/reply.mjs';
import {
  PlanReply,
  StepReply,
  Verdict,
  FinalReply,
  FreeformReply,
  TriageReply,
  SummaryReply,
} from '../src/core/schemas.mjs';

test('extractJson handles fenced, bare, and prose-wrapped JSON', () => {
  const value = { answer: 'hi' };
  const json = JSON.stringify(value);

  assert.deepEqual(extractJson('```json\n' + json + '\n```'), { ok: true, value });
  assert.deepEqual(extractJson('```JSON\n' + json + '\n```'), { ok: true, value });
  assert.deepEqual(extractJson('```\n' + json + '\n```'), { ok: true, value });
  assert.deepEqual(extractJson(json), { ok: true, value });
  assert.deepEqual(extractJson(`Here you go: ${json} thanks`), { ok: true, value });
  assert.deepEqual(extractJson('ignore {not} ```json\n' + json + '\n```'), {
    ok: true,
    value,
  });
});

test('extractJson fails on prose only', () => {
  for (const text of ['I cannot do that, sorry.', '', 'no braces here']) {
    const result = extractJson(text);
    assert.equal(result.ok, false, JSON.stringify(text));
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }
});

test("braces inside strings don't confuse extraction", () => {
  const value = { a: 'brace } inside', b: 'quote " and {', c: { d: 1 } };
  const result = extractJson(`note ${JSON.stringify(value)} tail`);
  assert.deepEqual(result, { ok: true, value });
});

test('extractJson does not throw on invalid JSON', () => {
  const result = extractJson('{not json}');
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
});

test('each schema accepts a valid example and rejects a missing field', () => {
  const step = {
    thinking: 't',
    action: 'tool_call',
    tool: 'echo',
    args: { text: 'hi' },
    summary: null,
    reason: null,
  };
  const triage = {
    needsAction: true,
    kind: 'skill',
    name: 'greeter',
    input: { who: 'Asha' },
    reason: 'fits the greeter',
  };
  const freeform = {
    thinking: 't',
    action: 'done',
    tool: null,
    args: null,
    answer: 'hello',
  };

  /** @type {Array<{ name: string, schema: { safeParse: (v: unknown) => { success: boolean } }, valid: unknown, missing: unknown }>} */
  const cases = [
    {
      name: 'PlanReply',
      schema: PlanReply,
      valid: { thinking: 't', steps: [{ id: '1', goal: 'g' }] },
      missing: { steps: [{ id: '1', goal: 'g' }] },
    },
    {
      name: 'StepReply',
      schema: StepReply,
      valid: step,
      missing: { thinking: 't', action: 'step_done', args: null, summary: 'did it', reason: null },
    },
    {
      name: 'Verdict',
      schema: Verdict,
      valid: { approved: false, feedback: 'Change step 2.' },
      missing: { approved: true },
    },
    {
      name: 'FinalReply',
      schema: FinalReply,
      valid: { answer: 'Hello Asha' },
      missing: {},
    },
    {
      name: 'FreeformReply',
      schema: FreeformReply,
      valid: freeform,
      missing: { thinking: 't', action: 'done', tool: null, args: null },
    },
    {
      name: 'TriageReply',
      schema: TriageReply,
      valid: triage,
      missing: { needsAction: false, kind: 'none', name: null, input: null },
    },
    {
      name: 'SummaryReply',
      schema: SummaryReply,
      valid: { summary: 'saved results/1.json' },
      missing: {},
    },
  ];

  for (const item of cases) {
    assert.equal(item.schema.safeParse(item.valid).success, true, `${item.name} valid`);
    assert.equal(item.schema.safeParse(item.missing).success, false, `${item.name} missing`);
  }

  assert.equal(PlanReply.safeParse({ thinking: 't', steps: [] }).success, false);
  const twenty = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), goal: 'g' }));
  assert.equal(PlanReply.safeParse({ thinking: 't', steps: twenty }).success, true);
  assert.equal(
    PlanReply.safeParse({ thinking: 't', steps: [...twenty, { id: '21', goal: 'g' }] }).success,
    false,
  );
  assert.equal(StepReply.safeParse({ ...step, action: 'dance' }).success, false);
  assert.equal(StepReply.safeParse({ ...step, tool: null, args: null, summary: 'done', action: 'step_done' }).success, true);
  assert.equal(TriageReply.safeParse({ ...triage, kind: 'chat' }).success, false);
  assert.equal(FreeformReply.safeParse({ ...freeform, action: 'replan' }).success, false);
});

test('correctionPrompt quotes the first three zod issues', () => {
  const schema = z.object({
    a: z.string(),
    b: z.string(),
    c: z.string(),
    d: z.string(),
  });
  const parsed = schema.safeParse({});
  assert.equal(parsed.success, false);
  const text = correctionPrompt(parsed.error);
  assert.equal(
    text,
    [
      'Your previous reply was not valid: a: Invalid input: expected string, received undefined; b: Invalid input: expected string, received undefined; c: Invalid input: expected string, received undefined.',
      'Reply again with JSON matching the required shape exactly.',
    ].join('\n'),
  );
  assert.equal(text.includes('d: Invalid input'), false);

  const fromBrain = correctionPrompt(new BrainError('bad_output', 'thinking: missing'));
  assert.equal(
    fromBrain,
    'Your previous reply was not valid: thinking: missing.\nReply again with JSON matching the required shape exactly.',
  );
});

test('parseReply returns validated data or an error', () => {
  const ok = parseReply('```json\n{"answer":"hi"}\n```', FinalReply);
  assert.deepEqual(ok, { ok: true, value: { answer: 'hi' } });

  const prose = parseReply('no json here', FinalReply);
  assert.equal(prose.ok, false);

  const shape = parseReply('{"thinking":1}', PlanReply);
  assert.equal(shape.ok, false);
  if (!shape.ok) assert.match(shape.error, /thinking/);
});

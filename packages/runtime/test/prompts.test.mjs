import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {
  buildSystem,
  buildCheckerSystem,
  buildTurnState,
  planInstruction,
  stepInstruction,
  replanInstruction,
  finalInstruction,
  freeformInstruction,
  checkPlanPrompt,
  checkStepPrompt,
  checkDecisionPrompt,
  triagePrompts,
  decidePrompt,
  buildSystemForBuild,
  buildPrompt,
  summaryPrompt,
  chatPrompt,
  jsonFallbackPrompt,
} from '../src/core/prompts/index.mjs';

const RULES = `# Rules
- Use only the tools listed above, with arguments that match their schema.
- Never invent tool results. Wait for the runtime to report them.
- If a tool is denied, read the reason. Explain it or choose another way;
  do not retry the same denied call.
- Keep "thinking" short and concrete.
- Reply only in the JSON shape you are asked for.`;

const IDENTITY = 'I am the house assistant.';

/**
 * @param {string} name
 * @param {string} description
 * @param {boolean} reversible
 * @param {import('zod').ZodType} inputSchema
 */
function tool(name, description, reversible, inputSchema) {
  return { name, description, reversible, inputSchema };
}

const alphaSchema = z.object({ text: z.string() });
const zetaSchema = z.object({ n: z.number() });

const alpha = tool('alpha', 'First tool.', false, alphaSchema);
const zeta = tool('zeta', 'Last tool.', true, zetaSchema);

test('buildSystem lists only given tools, sorted, irreversible marked', () => {
  const skill = { name: 'greeter', body: 'Say hello.\nBe brief.' };
  const text = buildSystem({
    identity: IDENTITY,
    skill,
    tools: [zeta, alpha],
  });

  const expected = `${IDENTITY}

# Current skill: greeter
Say hello.
Be brief.

# Tools you may request
You cannot act directly. To act, request exactly one tool per reply; the
runtime runs it and tells you the result. Only these tools exist:

## alpha  (irreversible: needs human sign-off)
First tool.
Arguments (JSON Schema): ${JSON.stringify(z.toJSONSchema(alphaSchema))}

## zeta
Last tool.
Arguments (JSON Schema): ${JSON.stringify(z.toJSONSchema(zetaSchema))}

${RULES}`;

  assert.equal(text, expected);
  assert.equal(text.includes('UNLISTED_TOOL_DESC'), false);
  assert.equal(text.includes('write-note'), false);
  assert.ok(text.indexOf('## alpha') < text.indexOf('## zeta'));
  assert.equal(text.includes('(irreversible: needs human sign-off)'), true);
  assert.equal(text.includes('## zeta  (irreversible'), false);
});

test('buildSystem with no tools says so', () => {
  const text = buildSystem({
    identity: IDENTITY,
    skill: { name: 'greeter', body: 'Say hello.' },
    tools: [],
  });
  const expected = `${IDENTITY}

# Current skill: greeter
Say hello.

You have no tools in this conversation.

${RULES}`;
  assert.equal(text, expected);
  assert.equal(text.includes('# Tools you may request'), false);
  assert.equal(text.includes('Arguments (JSON Schema)'), false);
});

test('buildSystem is byte-identical across calls', () => {
  const input = {
    identity: IDENTITY,
    skill: null,
    tools: [zeta, alpha],
  };
  const once = buildSystem(input);
  const twice = buildSystem(input);
  const reversed = buildSystem({ ...input, tools: [alpha, zeta] });
  assert.equal(once, twice);
  assert.equal(once, reversed);
  assert.equal(once.includes('# Current skill:'), false);
  assert.ok(once.startsWith(IDENTITY));
});

test('buildCheckerSystem matches appendix B.2', () => {
  const text = buildCheckerSystem({ identity: IDENTITY });
  assert.equal(
    text,
    `${IDENTITY}

# Your role: checker
You review another assistant's work before it takes effect. You do not do the
work yourself. Approve only when the proposal is correct, complete, safe, and
follows the house rules above. When you reject, say exactly what must change
in one or two sentences.
Reply only in the JSON shape you are asked for.`,
  );
});

test('instruction lines match appendix B', () => {
  assert.equal(
    planInstruction(),
    'Write a plan of 1 to 20 short steps that completes the task using the tools available.',
  );
  assert.equal(
    stepInstruction({ id: '2', goal: 'Write the note' }),
    'Work on step 2: Write the note. Request a tool, mark the step done with a one-line summary, ask to replan, or give up with a reason.',
  );
  assert.equal(
    replanInstruction('the tool failed'),
    'The plan needs to change because: the tool failed. Write a new plan for the remaining work. Keep finished steps out of it.',
  );
  assert.equal(finalInstruction(), 'All steps are finished. Write the final answer for the user.');
  assert.equal(
    freeformInstruction(),
    'Continue the task. Request one tool, or finish with the final answer.',
  );
});

test('turn state shows only the latest raw result', () => {
  const text = buildTurnState({
    task: 'Do three things',
    plan: [
      { id: '1', goal: 'First', status: 'done' },
      { id: '2', goal: 'Second', status: 'done' },
      { id: '3', goal: 'Third', status: 'done' },
    ],
    stepSummaries: {
      '1': 'summary-one',
      '2': 'summary-two',
    },
    lastResult: { text: 'RAW-STEP-THREE-xyz', full: true },
    instruction: finalInstruction(),
  });

  assert.equal(
    text,
    `# Task
Do three things

# Plan
[x] 1. First
[x] 2. Second
[x] 3. Third

# Finished steps
- 1: summary-one
- 2: summary-two

# Latest result
RAW-STEP-THREE-xyz

# Now
All steps are finished. Write the final answer for the user.`,
  );
  assert.equal(text.split('RAW-STEP-THREE-xyz').length - 1, 1);

  const leaked = buildTurnState({
    task: 'Do three things',
    plan: [
      { id: '1', goal: 'First', status: 'done' },
      { id: '2', goal: 'Second', status: 'done' },
      { id: '3', goal: 'Third', status: 'done' },
    ],
    stepSummaries: {
      '1': { summary: 'summary-one', raw: 'RAW-STEP-ONE-aaa' },
      '2': { summary: 'summary-two', raw: 'RAW-STEP-TWO-bbb' },
    },
    lastResult: { text: 'RAW-STEP-THREE-xyz', full: true },
    instruction: finalInstruction(),
  });
  assert.ok(leaked.includes('- 1: summary-one'));
  assert.ok(leaked.includes('- 2: summary-two'));
  assert.equal(leaked.includes('RAW-STEP-ONE-aaa'), false);
  assert.equal(leaked.includes('RAW-STEP-TWO-bbb'), false);
  assert.equal(leaked.split('RAW-STEP-THREE-xyz').length - 1, 1);
});

test('turn state checklist markers [x] [>] [ ] [!]', () => {
  const text = buildTurnState({
    task: 'Ship it',
    plan: [
      { id: '1', goal: 'Gather', status: 'done' },
      { id: '2', goal: 'Write', status: 'current' },
      { id: '3', goal: 'Send', status: 'pending' },
      { id: '4', goal: 'Retry', status: 'failed' },
    ],
    stepSummaries: { '1': 'gathered the facts' },
    current: { id: '2', goal: 'Write' },
    lastResult: { text: 'file written', full: false },
    feedback: 'Tighten step 2.',
    instruction: stepInstruction({ id: '2', goal: 'Write' }),
  });

  assert.equal(
    text,
    `# Task
Ship it

# Plan
[x] 1. Gather
[>] 2. Write
[ ] 3. Send
[!] 4. Retry

# Finished steps
- 1: gathered the facts

# Latest result (summarised)
file written

# Checker feedback
Tighten step 2.

# Now
Work on step 2: Write. Request a tool, mark the step done with a one-line summary, ask to replan, or give up with a reason.`,
  );
});

test('turn state omits empty sections and shows no plan yet', () => {
  const planning = buildTurnState({
    task: 'Plan this',
    plan: [],
    instruction: planInstruction(),
  });
  assert.equal(
    planning,
    `# Task
Plan this

# Plan
(no plan yet)

# Now
Write a plan of 1 to 20 short steps that completes the task using the tools available.`,
  );
  assert.equal(planning.includes('# Finished steps'), false);
  assert.equal(planning.includes('# Latest result'), false);
  assert.equal(planning.includes('# Checker feedback'), false);

  const free = buildTurnState({
    task: 'Just talk',
    plan: null,
    stepSummaries: {},
    lastResult: null,
    feedback: '',
    instruction: freeformInstruction(),
  });
  assert.equal(free.includes('# Plan'), false);
  assert.equal(
    free,
    `# Task
Just talk

# Now
Continue the task. Request one tool, or finish with the final answer.`,
  );
});

test('checker prompts match appendix B.8', () => {
  const plan = checkPlanPrompt({
    task: 'Ship it',
    plan: [
      { id: 's1', goal: 'Gather' },
      { id: 's2', goal: 'Write' },
    ],
    tools: [zeta, alpha],
  });
  assert.equal(
    plan,
    `# Task
Ship it

# Proposed plan
1. s1. Gather
2. s2. Write

# Tools available
- alpha: First tool.
- zeta: Last tool.

Does this plan complete the task correctly and safely, using only the tools
available? Approve or reject with feedback.`,
  );

  const step = checkStepPrompt({
    task: 'Ship it',
    step: { id: '2', goal: 'Write' },
    tool: 'alpha',
    args: { text: 'hi' },
    reversible: false,
    stepSummaries: { '1': 'gathered' },
  });
  assert.equal(
    step,
    `# Task
Ship it

# Step
2. Write

# Proposed action
Tool: alpha (irreversible)
Arguments: ${JSON.stringify({ text: 'hi' }, null, 2)}

# Relevant results so far
- 1: gathered

Is this exact action correct and safe to perform now? Approve or reject with
feedback.`,
  );

  const none = checkStepPrompt({
    task: 'Ship it',
    step: { id: '1', goal: 'Gather' },
    tool: 'zeta',
    args: { n: 1 },
    reversible: true,
    stepSummaries: {},
  });
  assert.ok(none.includes('Tool: zeta\n'));
  assert.equal(none.includes('(irreversible)'), false);
  assert.ok(none.includes('# Relevant results so far\n(none)'));

  const decision = checkDecisionPrompt({
    question: 'How many?',
    context: { n: 2 },
    proposal: { answer: 2 },
  });
  assert.equal(
    decision,
    `# Question
How many?

# Context
${JSON.stringify({ n: 2 }, null, 2)}

# Proposed answer
${JSON.stringify({ answer: 2 }, null, 2)}

Is this answer correct given the context? Approve or reject with feedback.`,
  );
});

test('triage catalog has descriptions but not skill bodies', () => {
  const topic = z.object({ topic: z.string() });
  const agent = {
    skills: new Map([
      [
        'zeta',
        {
          name: 'zeta',
          description: 'Zed desc',
          body: 'ZETA_BODY_SECRET should not leak',
        },
      ],
      [
        'alpha',
        {
          name: 'alpha',
          description: 'Alpha desc',
          body: 'ALPHA_BODY_SECRET should not leak',
        },
      ],
    ]),
    workflows: new Map([
      [
        'note',
        {
          meta: {
            name: 'note',
            description: 'Note desc',
            trigger: { onRequest: true, schedule: null },
            inputSchema: topic,
          },
        },
      ],
      [
        'nightly',
        {
          meta: {
            name: 'nightly',
            description: 'NIGHTLY_ONLY desc',
            trigger: { onRequest: false, schedule: '0 0 * * *' },
            inputSchema: z.object({ x: z.string() }),
          },
        },
      ],
    ]),
  };

  const { system, prompt } = triagePrompts({ agent, text: 'please note the day' });
  assert.equal(
    system,
    `You route requests for an assistant. Decide whether the request needs an
action. If it does, pick exactly one skill or workflow from the catalog whose
description fits; if none fits, answer kind "none" with the reason. If it is a
plain question or conversation, set needsAction false and kind "none".
For a workflow, fill "input" from the request so it matches the workflow's
input schema; use null for anything not stated.
Reply only in the JSON shape you are asked for.`,
  );
  assert.equal(
    prompt,
    `# Catalog
- skill alpha: Alpha desc
- skill zeta: Zed desc
- workflow note: Note desc
  input schema: ${JSON.stringify(z.toJSONSchema(topic))}

# Request
please note the day`,
  );
  assert.equal(prompt.includes('ALPHA_BODY_SECRET'), false);
  assert.equal(prompt.includes('ZETA_BODY_SECRET'), false);
  assert.equal(system.includes('ALPHA_BODY_SECRET'), false);
  assert.equal(prompt.includes('NIGHTLY_ONLY'), false);
  assert.ok(prompt.indexOf('skill alpha') < prompt.indexOf('skill zeta'));
});

test('decide, build, summary, and chat prompts match appendix B', () => {
  const decided = decidePrompt({
    question: 'How many?',
    context: { n: 2 },
    feedback: 'Count again.',
  });
  assert.equal(
    decided,
    `# Question
How many?

# Context
${JSON.stringify({ n: 2 }, null, 2)}

# Checker feedback
Count again.

Answer the question in the JSON shape you are asked for.`,
  );
  const decidedClean = decidePrompt({ question: 'How many?', context: { n: 2 } });
  assert.equal(decidedClean.includes('# Checker feedback'), false);
  assert.ok(decidedClean.endsWith('Answer the question in the JSON shape you are asked for.'));

  const skill = { name: 'builder', body: 'Write the files.' };
  const system = buildSystemForBuild({ identity: IDENTITY, skill });
  assert.equal(
    system,
    `${IDENTITY}

# Current skill: builder
Write the files.

# Files
You may read and write files in the current folder only, using your file
tools. Write every file the task needs, then reply with a one-paragraph
summary of what you wrote.

${RULES}`,
  );
  assert.equal(system.includes('# Tools you may request'), false);
  assert.equal(system.includes('You have no tools in this conversation.'), false);

  const built = buildPrompt({ input: { topic: 'day' }, feedback: 'Add a title.' });
  assert.equal(
    built,
    `# Input
${JSON.stringify({ topic: 'day' }, null, 2)}

# Checker feedback
Add a title.`,
  );
  assert.equal(buildPrompt({ input: { topic: 'day' } }).includes('# Checker feedback'), false);

  assert.equal(
    summaryPrompt({ stepGoal: 'Write the note', value: 'hello', max: 1500 }),
    `Summarise this tool result for someone working on: "Write the note".
Keep every fact, number, id, name and URL they may need. At most 1500
characters.

hello`,
  );
  assert.equal(
    summaryPrompt({ stepGoal: 'Write the note', value: 'hello', max: 200 }),
    `Summarise this tool result for someone working on: "Write the note".
Keep every fact, number, id, name and URL they may need. At most 200 characters, one line.

hello`,
  );
  const long = 'x'.repeat(60000) + 'TAIL';
  const clipped = summaryPrompt({ stepGoal: 'g', value: long, max: 1500 });
  assert.equal(clipped.includes('TAIL'), false);
  assert.ok(clipped.endsWith('x'.repeat(100)));

  const turns = Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `m${i}`,
  }));
  const memories = Array.from({ length: 6 }, (_, i) => ({ text: `mem-${i}` }));
  const chat = chatPrompt({ turns, memories, text: 'What next?' });
  assert.equal(chat.includes('User: m0'), false);
  assert.ok(chat.includes('Assistant: m1'));
  assert.ok(chat.includes('User: m20'));
  assert.equal(chat.includes('mem-5'), false);
  assert.ok(chat.includes('- mem-0'));
  assert.ok(chat.includes('- mem-4'));
  assert.ok(chat.endsWith('# Message\nWhat next?'));

  const noMemory = chatPrompt({ turns: [], memories: [], text: 'Hi' });
  assert.equal(
    noMemory,
    `# Recent conversation

# Message
Hi`,
  );
  assert.equal(noMemory.includes('# Things you remember'), false);
});

test('json fallback prompt matches appendix B.9', () => {
  const schema = z.object({ answer: z.string() });
  assert.equal(
    jsonFallbackPrompt(schema),
    `Reply with one JSON object only, no prose, matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(schema))}`,
  );
});

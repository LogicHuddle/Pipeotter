import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { isProject, loadProject } from '../src/pipeline/load.mjs';

const REEL = `name: reel-script
description: Turns a topic into a finished reel script
input:
  topic: What the reel is about
steps:
  - id: research
    agent: researcher
    ask: "Find five surprising facts about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Write a 30-second reel script from these facts: {{steps.research.output}}"
output: "{{steps.script.output}}"
`;

/** @param {string} name */
const agentMd = (name) => `---\nformat: 1\nname: ${name}\n---\n# Who you are\n`;

/**
 * @param {Record<string, string | null>} [files] Extra or replaced files; null leaves one out.
 */
async function project(files = {}) {
  const dir = await tempDir();
  const all = {
    'agents/researcher/AGENT.md': agentMd('researcher'),
    'agents/writer/AGENT.md': agentMd('writer'),
    'pipelines/reel-script.yaml': REEL,
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue;
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}

/** @param {string} yaml */
const load = async (yaml) =>
  loadProject(
    await project({
      'agents/writer/skills/tidy/SKILL.md': '---\nname: tidy\ndescription: Tidies\n---\nTidy.\n',
      'pipelines/reel-script.yaml': yaml,
    }),
  );

/**
 * @param {string} from
 * @param {string} to
 */
function change(from, to) {
  assert.ok(REEL.includes(from), `example has no ${from}`);
  return REEL.replace(from, to);
}

const ASK = 'ask: "Write a 30-second reel script from these facts: {{steps.research.output}}"';
const OUTPUT = 'output: "{{steps.script.output}}"';

test('loads the example project', async () => {
  const dir = await project();
  const loaded = await loadProject(dir);
  assert.deepEqual(loaded.problems, []);
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.dir, dir);
  assert.equal(loaded.name, path.basename(dir));
  assert.equal(loaded.agents.size, 2);
  const pipeline = loaded.pipelines.get('reel-script');
  assert.equal(pipeline.description, 'Turns a topic into a finished reel script');
  assert.deepEqual(pipeline.input, { topic: 'What the reel is about' });
  assert.equal(pipeline.output, '{{steps.script.output}}');
  assert.deepEqual(pipeline.steps.map((s) => [s.id, s.agent, s.kind, s.name, s.files]), [
    ['research', 'researcher', 'ask', null, []],
    ['script', 'writer', 'ask', null, []],
  ]);
  assert.equal(pipeline.steps[0].input, 'Find five surprising facts about {{input.topic}}');
});

test('output defaults to the last step, and .yml loads too', async () => {
  const dir = await project({
    'pipelines/reel-script.yaml': null,
    'pipelines/reel-script.yml': change(OUTPUT, ''),
  });
  const loaded = await loadProject(dir);
  assert.deepEqual(loaded.problems, []);
  assert.equal(loaded.pipelines.get('reel-script').output, '{{steps.script.output}}');
});

test('loads skill and workflow steps, with files and hyphenated names', async () => {
  const dir = await project({
    'agents/writer/skills/tidy-up/SKILL.md': '---\nname: tidy-up\ndescription: Tidies\n---\nTidy.\n',
    'agents/writer/workflows/make-video/workflow.mjs':
      "export default { meta: { name: 'make-video' }, run: async () => ({}) };\n",
    'pipelines/reel-script.yaml': `name: reel-script
input:
  main-topic: About
steps:
  - id: tidy-facts
    agent: writer
    skill: tidy-up
    task: "Tidy {{input.main-topic}}"
  - id: video
    agent: writer
    workflow: make-video
    input:
      script: "{{steps.tidy-facts.output}}"
    files: [tidy-facts]
  - id: again
    agent: writer
    workflow: make-video
output: "{{steps.video.output.file}}"
`,
  });
  const loaded = await loadProject(dir);
  assert.deepEqual(loaded.problems, []);
  const pipeline = loaded.pipelines.get('reel-script');
  assert.equal(pipeline.description, '');
  assert.deepEqual(pipeline.steps.map((s) => [s.kind, s.name, s.input, s.files]), [
    ['skill', 'tidy-up', 'Tidy {{input.main-topic}}', []],
    ['workflow', 'make-video', { script: '{{steps.tidy-facts.output}}' }, ['tidy-facts']],
    ['workflow', 'make-video', {}, []],
  ]);
});

test('a step may say how it looks on the page, and has nothing extra if it does not', async () => {
  const loaded = await load(change(ASK, `${ASK}\n    stage: Write it\n    icon: pen\n    summary: Writes the script`));
  assert.deepEqual(loaded.problems, []);
  const [research, script] = loaded.pipelines.get('reel-script').steps;
  assert.deepEqual([script.stage, script.icon, script.summary], ['Write it', 'pen', 'Writes the script']);
  assert.deepEqual(Object.keys(research), ['id', 'agent', 'kind', 'name', 'input', 'files']);
});

const MISTAKES = [
  ['broken YAML', change('name: reel-script', 'name: [reel'), 'reel-script.yaml:'],
  ['wrong name', change('name: reel-script', 'name: other'), 'name must be "reel-script"'],
  ['no steps', 'name: reel-script\nsteps: []\n', 'needs at least one step'],
  ['repeated id', change('id: script', 'id: research').replace(OUTPUT, ''), 'step id "research" is used twice'],
  ['unknown agent', change('agent: writer', 'agent: nobody'), 'unknown agent "nobody"'],
  ['unknown skill', change(ASK, 'skill: nope\n    task: x'), 'agent "writer" has no skill "nope"'],
  ['unknown workflow', change(ASK, 'workflow: nope'), 'agent "writer" has no workflow "nope"'],
  ['two kinds', change(ASK, 'ask: x\n    skill: nope'), 'use exactly one of ask, skill, workflow, check or approve'],
  ['no kind', change(ASK, ''), 'use exactly one of ask, skill, workflow, check or approve'],
  ['skill without task', change(ASK, 'skill: tidy'), 'skill needs a task'],
  ['unknown step key', change('ask: "Write', 'aks: "Write'), 'unknown key "aks"'],
  ['unknown top key', change('steps:', 'stpes:'), 'unknown key "stpes"'],
  ['misspelled input', change('input:\n', 'inputs:\n'), 'unknown key "inputs"'],
  ['later step', change('{{input.topic}}', '{{steps.later.output}}'), '"steps.later.output" is not an earlier step'],
  ['own step', change('{{input.topic}}', '{{steps.research.output}}'), '"steps.research.output" is not an earlier step'],
  ['output of missing step', change(OUTPUT, 'output: "{{steps.later.output}}"'), '"steps.later.output" is not an earlier step'],
  ['not .output', change('{{steps.research.output}}', '{{steps.research.result}}'), '"steps.research.result" must be steps.research.output'],
  ['unknown input', change('{{input.topic}}', '{{input.nope}} {{input.nope}}'), '"input.nope" is not in input'],
  ['unknown input in output', change(OUTPUT, 'output: "{{input.nope}}"'), '"input.nope" is not in input'],
  ['bare reference', change('{{input.topic}}', '{{topic}}'), '"topic" must start with input. or steps.'],
  ['later files', change(ASK, `${ASK}\n    files: [later]`), 'files: "later" is not an earlier step'],
  ['bad step id', change('id: script', 'id: Script').replace(OUTPUT, ''), 'step id "Script" must match'],
  ['unquoted output', change(OUTPUT, 'output: {{steps.script.output}}'), 'put {{...}} in quotes'],
  ['unquoted ask', change(ASK, 'ask: {{steps.research.output}}'), 'put {{...}} in quotes'],
  ['unquoted task', change(ASK, 'skill: tidy\n    task: {{steps.research.output}}'), 'put {{...}} in quotes'],
  [
    'unquoted workflow input',
    change(ASK, 'workflow: nope\n    input:\n      script: {{steps.research.output}}'),
    'put {{...}} in quotes',
  ],
  ['task without skill', change(ASK, `${ASK}\n    task: x`), 'task only goes with skill'],
  ['stage that is no text', change(ASK, `${ASK}\n    stage: 3`), 'step script: stage must be text'],
  ['empty summary', change(ASK, `${ASK}\n    summary: ""`), 'step script: summary must be text'],
  ['unknown icon', change(ASK, `${ASK}\n    icon: rocket`), 'step script: unknown icon "rocket". Use one of spark, search, pen,'],
  ['not a mapping', '- a\n', 'must be a mapping'],
];

for (const [title, yaml, text] of MISTAKES) {
  test(`one problem: ${title}`, async () => {
    const loaded = await load(yaml);
    assert.equal(loaded.problems.length, 1, loaded.problems.join('\n'));
    assert.match(loaded.problems[0], /reel-script\.yaml/);
    assert.ok(loaded.problems[0].includes(text), loaded.problems[0]);
    assert.equal(loaded.pipelines.size, 0);
  });
}

test('checks references in task and workflow input', async () => {
  const loaded = await load(`name: reel-script
steps:
  - id: a
    agent: writer
    skill: nope
    task: "{{input.one}}"
  - id: b
    agent: writer
    workflow: nope
    input:
      deep: ["{{input.two}}"]
`);
  const text = loaded.problems.join('\n');
  assert.match(text, /"input\.one" is not in input/);
  assert.match(text, /"input\.two" is not in input/);
});

test('the same pipeline in .yaml and .yml is a problem', async () => {
  const loaded = await loadProject(await project({ 'pipelines/reel-script.yml': REEL }));
  assert.equal(loaded.problems.length, 1);
  assert.match(loaded.problems[0], /reel-script\.yml: .*already/);
});

test('agent problems carry the agent folder', async () => {
  const loaded = await loadProject(
    await project({ 'agents/writer/AGENT.md': '---\nformat: 2\nname: writer\n---\n' }),
  );
  assert.equal(loaded.problems.length, 1);
  assert.match(loaded.problems[0], /^agents\/writer: .*format 2/);
});

test('an agent with schedules is a problem in a project', async () => {
  const workflow = (schedule) =>
    `export default { meta: { name: 'post', trigger: { schedule: ${schedule} } }, run: async () => ({}) };\n`;
  const problem = 'agents/writer: schedules work only for a single agent, not in a project. Give the pipeline a schedule instead';
  const inConfig = await loadProject(
    await project({
      'agents/writer/workflows/post/workflow.mjs': workflow('null'),
      'agents/writer/agent.config.mjs':
        "export default { schedules: [{ name: 'daily', workflow: 'post', cron: '0 9 * * *' }] };\n",
    }),
  );
  assert.deepEqual(inConfig.problems, [problem]);

  const inWorkflow = await loadProject(
    await project({ 'agents/writer/workflows/post/workflow.mjs': workflow("'0 9 * * *'") }),
  );
  assert.deepEqual(inWorkflow.problems, [problem]);

  const none = await loadProject(
    await project({
      'agents/writer/workflows/post/workflow.mjs': workflow('null'),
      'agents/writer/agent.config.mjs': 'export default { schedules: [] };\n',
    }),
  );
  assert.deepEqual(none.problems, []);
});

test('a folder without AGENT.md is one problem', async () => {
  const loaded = await loadProject(
    await project({ 'agents/writer/AGENT.md': null, 'agents/writer/notes.txt': 'x' }),
  );
  assert.deepEqual(loaded.problems, ['agents/writer: AGENT.md missing']);
});

test('a skill that fails to load is not also reported as unknown', async () => {
  const loaded = await loadProject(
    await project({
      'agents/writer/skills/tidy/SKILL.md': '---\nname: tidy\n---\n',
      'pipelines/reel-script.yaml': change(ASK, 'skill: tidy\n    task: x'),
    }),
  );
  assert.deepEqual(loaded.problems, ['agents/writer: skills/tidy: missing name/description']);
});

test('agent folder names follow the naming rule', async () => {
  const loaded = await loadProject(await project({ 'agents/Bad_One/AGENT.md': agentMd('bad') }));
  assert.equal(loaded.problems.length, 1);
  assert.match(loaded.problems[0], /^agents\/Bad_One: name must match/);
});

test('name and config come from the project files', async () => {
  const dir = await project({
    'package.json': '{ "name": "my-project" }',
    'pipeotter.config.mjs': "export default { port: 4100, host: '0.0.0.0' };\n",
  });
  const saved = process.env.PIPEOTTER_HOST;
  try {
    delete process.env.PIPEOTTER_HOST;
    const loaded = await loadProject(dir);
    assert.equal(loaded.name, 'my-project');
    assert.deepEqual(loaded.config, { host: '0.0.0.0', port: 4100, maxActive: 3 });
    process.env.PIPEOTTER_HOST = '10.0.0.1';
    assert.equal((await loadProject(dir)).config.host, '10.0.0.1');
  } finally {
    if (saved === undefined) delete process.env.PIPEOTTER_HOST;
    else process.env.PIPEOTTER_HOST = saved;
  }
});

test('broken project files are collected, not thrown', async () => {
  const loaded = await loadProject(
    await project({ 'package.json': '{', 'pipeotter.config.mjs': 'export default {' }),
  );
  assert.equal(loaded.problems.length, 2);
  assert.match(loaded.problems[0], /^package\.json: /);
  assert.match(loaded.problems[1], /^pipeotter\.config\.mjs: /);
  assert.equal(loaded.config.port, 3000);
});

test('a project is a folder with pipelines/, or with agents/ and no AGENT.md', async () => {
  const noPipelines = { 'pipelines/reel-script.yaml': null };
  const empty = { ...noPipelines, 'agents/researcher/AGENT.md': null, 'agents/writer/AGENT.md': null };
  assert.equal(await isProject(await project()), true);
  assert.equal(await isProject(await project(noPipelines)), true);
  assert.equal(await isProject(await project({ ...noPipelines, 'AGENT.md': agentMd('solo') })), false);
  assert.equal(await isProject(await project({ ...empty, 'AGENT.md': agentMd('solo') })), false);
  assert.equal(await isProject(await project(empty)), false);
  assert.equal(await isProject(await project({ ...empty, agents: 'not a folder' })), false);
});

test('agents/ without pipelines/ says how to add one', async () => {
  const loaded = await loadProject(await project({ 'pipelines/reel-script.yaml': null }));
  assert.deepEqual(loaded.problems, [
    'pipelines/ is missing. Add a pipeline with: pipeotter new pipeline <name>',
  ]);
});

test('AGENT.md beside pipelines/ is a problem', async () => {
  const loaded = await loadProject(await project({ 'AGENT.md': agentMd('solo') }));
  assert.deepEqual(loaded.problems, [
    'AGENT.md and pipelines/ are in the same folder, which can only be one or the other: '
      + 'a single agent (remove pipelines/) or a project (move the agent into agents/<name>/)',
  ]);
});

for (const [kind, work] of [
  ['ask', 'ask: x'],
  ['skill', 'skill: tidy\n    task: x'],
]) {
  test(`one problem: reading inside the text of a ${kind} step`, async () => {
    const loaded = await load(`name: reel-script
steps:
  - id: a
    agent: writer
    ${work}
output: "{{steps.a.output.title}}"
`);
    assert.deepEqual(loaded.problems, [
      'pipelines/reel-script.yaml: "steps.a.output.title" reads inside text: step "a" is not a workflow',
    ]);
  });
}

test('a workflow step can be read deeper', async () => {
  const dir = await project({
    'agents/writer/workflows/make-video/workflow.mjs':
      "export default { meta: { name: 'make-video' }, run: async () => ({}) };\n",
    'pipelines/reel-script.yaml': `name: reel-script
steps:
  - id: a
    agent: writer
    workflow: make-video
  - id: b
    agent: writer
    ask: "{{steps.a.output.file.name}}"
output: "{{steps.a.output.file}}"
`,
  });
  assert.deepEqual((await loadProject(dir)).problems, []);
});

test('maxActive is 3 unless pipeotter.config.mjs says otherwise', async () => {
  assert.equal((await loadProject(await project())).config.maxActive, 3);
  for (const maxActive of [1, 20]) {
    const loaded = await loadProject(
      await project({ 'pipeotter.config.mjs': `export default { maxActive: ${maxActive} };\n` }),
    );
    assert.deepEqual(loaded.problems, []);
    assert.equal(loaded.config.maxActive, maxActive);
  }
});

for (const value of ['0', '21', '2.5', '"3"']) {
  test(`maxActive: ${value} is a problem`, async () => {
    const loaded = await loadProject(
      await project({ 'pipeotter.config.mjs': `export default { maxActive: ${value} };\n` }),
    );
    assert.deepEqual(loaded.problems, ['pipeotter.config.mjs: maxActive must be a whole number from 1 to 20']);
  });
}

test('a config that reads a missing file is a problem, not silently dropped', async () => {
  const loaded = await loadProject(
    await project({
      'pipeotter.config.mjs':
        "import fs from 'node:fs';\nfs.readFileSync('/no/such/file');\nexport default { port: 4100 };\n",
    }),
  );
  assert.equal(loaded.problems.length, 1, loaded.problems.join('\n'));
  assert.match(loaded.problems[0], /^pipeotter\.config\.mjs: .*ENOENT/);
  assert.equal(loaded.config.port, 3000);
});

test('an agents folder that cannot be listed is one problem', async () => {
  const loaded = await loadProject(
    await project({
      'agents/researcher/AGENT.md': null,
      'agents/writer/AGENT.md': null,
      agents: 'not a folder',
    }),
  );
  assert.equal(loaded.problems.length, 1, loaded.problems.join('\n'));
  assert.match(loaded.problems[0], /^agents: .*ENOTDIR/);
});

test('a pipelines folder that cannot be listed is one problem', async () => {
  const loaded = await loadProject(
    await project({ 'pipelines/reel-script.yaml': null, pipelines: 'not a folder' }),
  );
  assert.equal(loaded.problems.length, 1, loaded.problems.join('\n'));
  assert.match(loaded.problems[0], /^pipelines: .*ENOTDIR/);
});

const MORE = `name: reel-script
input:
  topic: What the reel is about
steps:
  - id: facts
    agent: researcher
    ask: "Facts about {{input.topic}}"
    may_ask: true
  - id: jokes
    agent: writer
    beside: true
    ask: "Jokes about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Use {{steps.facts.output}} and {{steps.jokes.output}}"
  - id: review
    agent: researcher
    check: "Is this short? {{steps.script.output}}"
    back_to: script
    tries: 2
  - id: ok
    approve: "{{steps.script.output}}"
    back_to: script
output: "{{steps.ok.output}}"
`;

test('steps can check, ask, wait for approval and run side by side', async () => {
  const loaded = await load(MORE);
  assert.deepEqual(loaded.problems, []);
  const { steps } = loaded.pipelines.get('reel-script');
  assert.deepEqual(steps.map((step) => step.kind), ['ask', 'ask', 'ask', 'check', 'approve']);
  assert.deepEqual([steps[0].mayAsk, steps[1].beside, steps[3].backTo, steps[3].tries, steps[4].agent], [true, true, 'script', 2, '']);
});

for (const [name, from, to, problem] of [
  ['the first step beside nothing', 'may_ask: true', 'beside: true', 'step facts: beside needs a step before it'],
  ['a stage in the middle of a group', 'beside: true', 'beside: true\n    stage: Two', 'step jokes: a step with beside cannot start a stage'],
  ['using a step that runs at the same time', 'Jokes about {{input.topic}}', 'Jokes about {{steps.facts.output}}', 'step jokes: "steps.facts.output" is not an earlier step'],
  ['an id twice in a group', 'id: jokes', 'id: facts', 'step id "facts" is used twice'],
  ['sending back to a later step', 'back_to: script\n    tries: 2', 'back_to: ok', 'step review: back_to: "ok" is not an earlier step'],
  ['sending back to a check', 'approve: "{{steps.script.output}}"\n    back_to: script', 'approve: "x"\n    back_to: review', 'step ok: back_to: step "review" must be an ask or a skill'],
  ['too many tries', 'tries: 2', 'tries: 4', 'step review: tries must be 1 to 3'],
  ['tries without a target', 'back_to: script\n    tries: 2', 'tries: 2', 'step review: tries needs back_to'],
  ['an agent that approves', 'id: ok', 'id: ok\n    agent: writer', 'step ok: approve is done by you, so it has no agent'],
  ['a word for yes', 'may_ask: true', 'may_ask: "yes"', 'step facts: may_ask must be true or false'],
  ['a check that asks', 'tries: 2', 'may_ask: true', 'step review: may_ask only goes with ask'],
  ['a word for a review', 'may_ask: true', 'review: "yes"', 'step facts: review must be true or false'],
  ['a review of a check', 'tries: 2', 'review: true', 'step review: review only goes with ask or skill'],
  ['a review of an approval', 'id: ok', 'id: ok\n    review: true', 'step ok: review only goes with ask or skill'],
]) {
  test(`reports ${name}`, async () => {
    assert.ok(MORE.includes(from), from);
    const { problems } = await load(MORE.replace(from, to));
    assert.ok(problems.includes(`pipelines/reel-script.yaml: ${problem}`), JSON.stringify(problems));
  });
}

/** A project whose last step is a reviewed skill with one tool. @param {boolean} reversible */
const withReviewedSkill = async (reversible) =>
  loadProject(
    await project({
      'agents/writer/skills/post/SKILL.md': '---\nname: post\ndescription: Posts\ntools: [send]\n---\nPost.\n',
      'agents/writer/tools/send/tool.mjs':
        `export default { name: 'send', description: 'Sends.', inputSchema: { safeParse: (data) => ({ success: true, data }) }, reversible: ${reversible}, run: async () => ({}) };\n`,
      'pipelines/reel-script.yaml': change(ASK, 'skill: post\n    task: "Post {{steps.research.output}}"\n    review: true'),
    }),
  );

test('an ask and a skill can have a review', async () => {
  const asked = await load(change(ASK, `${ASK}\n    review: true`));
  assert.deepEqual(asked.problems, []);
  const [research, script] = asked.pipelines.get('reel-script').steps;
  assert.equal(script.review, true);
  assert.equal('review' in research, false);

  const skilled = await withReviewedSkill(true);
  assert.deepEqual(skilled.problems, []);
  assert.equal(skilled.pipelines.get('reel-script').steps[1].review, true);
});

test('a skill with a tool that cannot be undone has no review', async () => {
  const { problems, pipelines } = await withReviewedSkill(false);
  assert.deepEqual(problems, [
    'pipelines/reel-script.yaml: step script: review does not go with a skill that uses "send", because doing the work again would use it again',
  ]);
  assert.equal(pipelines.size, 0);
});

// ---------- tools a pipeline may use without asking ----------
/** @param {string} name @param {{ reversible?: boolean, run?: string }} [over] */
const tool = (name, { reversible = false, run = 'async () => ({})' } = {}) =>
  `export default { name: '${name}', description: 'A tool.', inputSchema: { safeParse: (data) => ({ success: true, data }) }, reversible: ${reversible}, run: ${run} };\n`;

const POSTER = {
  'agents/writer/skills/post/SKILL.md': '---\nname: post\ndescription: Posts\ntools: [send, look]\n---\nPost.\n',
  'agents/writer/workflows/pay/workflow.mjs': "export default { meta: { name: 'pay', tools: ['pay'] }, run: async () => ({}) };\n",
  'agents/writer/tools/send/tool.mjs': tool('send'),
  'agents/writer/tools/look/tool.mjs': tool('look', { reversible: true }),
  'agents/writer/tools/pay/tool.mjs': tool('pay'),
  'agents/writer/tools/spare/tool.mjs': tool('spare'),
};

/**
 * A pipeline that uses the tools `send`, `look` and `pay` of `writer`, with this `allow`.
 * @param {string} allow @param {Record<string, string | null>} [files]
 */
const allowing = async (allow, files = {}) =>
  loadProject(
    await project({
      ...POSTER,
      'pipelines/reel-script.yaml': `name: reel-script
steps:
  - id: post
    agent: writer
    skill: post
    task: Post it
  - id: pay
    agent: writer
    workflow: pay
  - id: last
    agent: researcher
    ask: Sum up
${allow}
`,
      ...files,
    }),
  );
const IN_REEL = 'pipelines/reel-script.yaml: ';
const COMMANDS = (/** @type {string} */ name) => `${IN_REEL}tool "${name}" is pre-approved and runs commands; make sure it never runs files from the bench`;

test('a pipeline may name tools of its skills and workflows that run without asking', async () => {
  const loaded = await allowing('allow: [send, pay]');
  assert.deepEqual([loaded.problems, loaded.warnings], [[], []]);
  assert.deepEqual(loaded.pipelines.get('reel-script').allow, ['send', 'pay']);
  for (const none of ['', 'allow: []']) {
    assert.deepEqual((await allowing(none)).pipelines.get('reel-script').allow, [], none);
  }
});

for (const [name, allow, problem] of [
  ['one word', 'allow: send', 'allow must be a list of tool names'],
  ['the word all', 'allow: all', 'allow must be a list of tool names'],
  ['a mapping', 'allow: { send: true }', 'allow must be a list of tool names'],
  ['a number in the list', 'allow: [send, 3]', 'allow must be a list of tool names'],
  ['all in the list', 'allow: [all]', 'allow: no step can use the tool "all"'],
  ['a tool nobody has', 'allow: [sned]', 'allow: no step can use the tool "sned"'],
  ['a tool of the agent that its steps do not use', 'allow: [spare]', 'allow: no step can use the tool "spare"'],
  ['a tool that never asks', 'allow: [look]', 'allow: the tool "look" never asks'],
]) {
  test(`one problem: allow with ${name}`, async () => {
    const loaded = await allowing(allow);
    assert.deepEqual(loaded.problems, [IN_REEL + problem]);
    assert.equal(loaded.pipelines.size, 0);
  });
}

test('whether an allowed tool asks also depends on the policies of its agent', async () => {
  const policies = (/** @type {string} */ text) => ({ 'agents/writer/agent.config.mjs': `export default { gates: { policies: { ${text} } } };\n` });
  assert.deepEqual((await allowing('allow: [look]', policies("look: 'signoff'"))).problems, []);
  for (const policy of ['allow', 'deny']) {
    const { problems } = await allowing('allow: [send]', policies(`send: '${policy}'`));
    assert.deepEqual(problems, [`${IN_REEL}allow: the tool "send" never asks`], policy);
  }
});

test('an allowed tool that runs commands warns', async () => {
  const sends = { 'agents/writer/tools/send/tool.mjs': tool('send', { run: "async ({ sh }) => sh('send')" }) };
  const loaded = await allowing('allow: [send, pay]', sends);
  assert.deepEqual([loaded.problems, loaded.warnings], [[], [COMMANDS('send')]]);
  assert.deepEqual((await allowing('allow: [pay]', sends)).warnings, []);
});

test('a tool name that several agents have counts for the agents that steps use', async () => {
  // `researcher` only has an `ask` step here, so its tools are never used.
  const other = (/** @type {string} */ name, /** @type {object} */ over) => ({ [`agents/researcher/tools/${name}/tool.mjs`]: tool(name, over) });
  const run = "async ({ sh }) => sh('send')";
  assert.deepEqual((await allowing('allow: [send]', other('send', { run }))).warnings, []);
  assert.deepEqual((await allowing('allow: [look]', other('look', {}))).problems, [`${IN_REEL}allow: the tool "look" never asks`]);

  // Now it has a step that uses its own `look`, which does ask.
  const uses = {
    ...other('look', { run }),
    'agents/researcher/skills/find/SKILL.md': '---\nname: find\ndescription: Finds\ntools: [look]\n---\nFind.\n',
    'pipelines/reel-script.yaml': `name: reel-script
steps:
  - id: post
    agent: writer
    skill: post
    task: Post it
  - id: find
    agent: researcher
    skill: find
    task: Find it
allow: [look]
`,
  };
  const loaded = await allowing('', uses);
  assert.deepEqual([loaded.problems, loaded.warnings], [[], [COMMANDS('look')]]);
});

test('a step or a tool that is wrong itself is not also reported for allow', async () => {
  const unknown = await allowing('allow: [send]', {
    'pipelines/reel-script.yaml': change(ASK, 'skill: nope\n    task: x') + 'allow: [send]\n',
  });
  assert.deepEqual(unknown.problems, [`${IN_REEL}step script: agent "writer" has no skill "nope"`]);

  const noTool = await allowing('allow: [send]', { 'agents/writer/tools/send/tool.mjs': null });
  assert.deepEqual(noTool.problems, ['agents/writer: skill "post" uses missing tool "send"']);
});

// ---------- schedules ----------
/** The example with this `schedule`, which begins on the same line. @param {string} schedule @param {string} [yaml] */
const scheduled = (schedule, yaml = REEL) => load(`${yaml}schedule:${schedule}\n`);
const TIME = 'cron: "0 9 * * 1-5"';
const INPUT = 'input: { topic: octopuses }';

test('a pipeline may have times at which it starts by itself', async () => {
  const loaded = await scheduled(`
  - ${TIME}
    timezone: Asia/Kolkata
    ${INPUT}
  - { cron: "30 18 1 * *", ${INPUT} }`);
  assert.deepEqual([loaded.problems, loaded.warnings], [[], []]);
  assert.deepEqual(loaded.pipelines.get('reel-script').schedule, [
    { cron: '0 9 * * 1-5', timezone: 'Asia/Kolkata', input: { topic: 'octopuses' } },
    { cron: '30 18 1 * *', input: { topic: 'octopuses' } },
  ]);
  for (const none of [REEL, `${REEL}schedule: []\n`]) {
    assert.deepEqual((await load(none)).pipelines.get('reel-script').schedule, []);
  }
  const noInput = REEL.replace('input:\n  topic: What the reel is about\n', '').replace('{{input.topic}}', 'otters');
  assert.deepEqual((await scheduled(` [{ ${TIME} }]`, noInput)).pipelines.get('reel-script').schedule, [{ cron: '0 9 * * 1-5', input: {} }]);
});

const FIVE = 'must have five parts: minute, hour, day, month and weekday';
const ZONE = 'is not a known time zone. Use a name such as Asia/Kolkata';
for (const [name, schedule, problem] of [
  ['text', ' "0 9 * * *"', 'schedule must be a list of times'],
  ['one time without a list', ` { ${TIME}, ${INPUT} }`, 'schedule must be a list of times'],
  ['an entry that is text', ' ["0 9 * * *"]', 'schedule 1 must be a mapping'],
  ['an unknown key', ` [{ ${TIME}, ${INPUT}, preapprove: all }]`, 'schedule 1: unknown key "preapprove"'],
  ['a misspelled cron', ` [{ corn: "0 9 * * *", ${INPUT} }]`, 'schedule 1: unknown key "corn"'],
  ['no cron', ` [{ ${TIME}, ${INPUT} }, { ${INPUT} }]`, 'schedule 2: needs a cron time, such as "0 9 * * 1-5"'],
  ['a number as cron', ` [{ cron: 9, ${INPUT} }]`, 'schedule 1: needs a cron time, such as "0 9 * * 1-5"'],
  ['seconds', ` [{ cron: "0 0 9 * * *", ${INPUT} }]`, `schedule 1: cron "0 0 9 * * *" ${FIVE}`],
  ['a nickname', ` [{ cron: "@daily", ${INPUT} }]`, `schedule 1: cron "@daily" ${FIVE}`],
  ['a wrong cron', ` [{ cron: "0 25 * * *", ${INPUT} }]`, 'schedule 1: cron "0 25 * * *" is not a valid time'],
  ['a day that never comes', ` [{ cron: "0 9 30 2 *", ${INPUT} }]`, 'schedule 1: cron "0 9 30 2 *" never comes'],
  ['days that never come', ` [{ cron: "0 9 31 2,4,6 *", ${INPUT} }]`, 'schedule 1: cron "0 9 31 2,4,6 *" never comes'],
  ['a question mark', ` [{ cron: "0 9 ? * 1", ${INPUT} }]`, 'schedule 1: cron "0 9 ? * 1" is not a valid time'],
  ...['Asia/Nowhere', '+05:30', 'IST', '', '5'].map((zone) =>
    /** @type {const} */ ([`the time zone "${zone}"`, ` [{ ${TIME}, timezone: "${zone}", ${INPUT} }]`, `schedule 1: timezone "${zone}" ${ZONE}`])),
  ['no input', ` [{ ${TIME} }]`, 'schedule 1: input "topic" must be text'],
  ['blank input', ` [{ ${TIME}, input: { topic: " " } }]`, 'schedule 1: input "topic" must be text'],
  ['a number as input', ` [{ ${TIME}, input: { topic: 3 } }]`, 'schedule 1: input "topic" must be text'],
  ['input that is not declared', ` [{ ${TIME}, input: { topic: x, tone: y } }]`, 'schedule 1: unknown input "tone"'],
  ['input that is text', ` [{ ${TIME}, input: x }]`, 'schedule 1: input must be a mapping'],
]) {
  test(`one problem: a schedule with ${name}`, async () => {
    const loaded = await scheduled(schedule);
    assert.deepEqual(loaded.problems, [IN_REEL + problem]);
    assert.equal(loaded.pipelines.size, 0);
  });
}

test('time zones have their real names, also older and short ones', async () => {
  for (const zone of ['UTC', 'Asia/Calcutta', 'America/Argentina/Buenos_Aires', 'CET', 'Japan']) {
    assert.deepEqual((await scheduled(` [{ ${TIME}, timezone: ${zone}, ${INPUT} }]`)).problems, [], zone);
  }
});

test('a scheduled pipeline that will wait for a person warns', async () => {
  const waits = `name: reel-script
steps:
  - id: post
    agent: writer
    skill: post
    task: Post it
  - id: pay
    agent: writer
    workflow: pay
  - id: last
    agent: researcher
    ask: Sum up
    may_ask: true
  - id: ok
    approve: Look at it
`;
  const warningsOf = async (/** @type {string} */ rest) => {
    const loaded = await allowing('', { 'pipelines/reel-script.yaml': waits + rest });
    assert.deepEqual(loaded.problems, []);
    return loaded.warnings;
  };
  const schedule = `schedule: [{ ${TIME} }]\n`;
  const at = (/** @type {string} */ step, /** @type {string} */ what) => `${IN_REEL}step ${step}: a scheduled run ${what}`;
  const sends = at('post', 'waits here for your sign-off of the tool "send"');
  const pays = at('pay', 'waits here for your sign-off of the tool "pay"');
  const others = [at('last', 'waits here when the agent asks you something'), at('ok', 'waits here for your approval')];
  assert.deepEqual(await warningsOf(schedule), [sends, pays, ...others]);
  assert.deepEqual(await warningsOf(`${schedule}allow: [send]\n`), [pays, ...others]);
  assert.deepEqual(await warningsOf(`${schedule}allow: [send, pay]\n`), others);
  assert.deepEqual(await warningsOf(''), []);
});

test('two entries of a schedule with the same times warn, as only one of them starts a run', async () => {
  const entry = (/** @type {string} */ cron, /** @type {string} */ zone = '') => `  - cron: "${cron}"\n${zone && `    timezone: ${zone}\n`}    input: { topic: x }\n`;
  const warningsOf = async (/** @type {string[]} */ ...entries) => {
    const loaded = await allowing('', { 'pipelines/reel-script.yaml': `name: reel-script
input:
  topic: Topic
steps:
  - id: one
    agent: writer
    ask: Write
schedule:
${entries.join('')}` });
    assert.deepEqual(loaded.problems, []);
    return loaded.warnings;
  };
  const same = (/** @type {number} */ later, /** @type {number} */ first) => `${IN_REEL}schedule ${later} has the same times as schedule ${first}, so only one of them starts a run`;
  assert.deepEqual(await warningsOf(entry('0 9 * * *'), entry('30 9 * * *'), entry('0  9 * * *')), [same(3, 1)]);
  assert.deepEqual(await warningsOf(entry('0 9 * * *', 'Asia/Kolkata'), entry('0 9 * * *', 'Asia/Kolkata')), [same(2, 1)]);
  assert.deepEqual(await warningsOf(entry('0 9 * * *', 'Asia/Kolkata'), entry('0 9 * * *'), entry('0 9 * * *', 'UTC')), []);
});

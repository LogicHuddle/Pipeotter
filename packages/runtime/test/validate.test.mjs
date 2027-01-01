import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent } from '../src/loader/index.mjs';
import { validateAgent } from '../src/loader/validate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const basicDir = path.join(here, 'fixtures', 'agent-basic');

/**
 * @param {Partial<import('../src/loader/index.mjs').Agent> & { meta?: object, problems?: string[] }} overrides
 * @returns {import('../src/loader/index.mjs').Agent}
 */
function minimalAgent(overrides = {}) {
  return {
    dir: '/agent',
    meta: {
      format: 1,
      name: 'test',
      brains: {
        maker: 'claude-code/sonnet',
        checker: 'claude-code/opus',
        fast: 'claude-code/haiku',
      },
      ...overrides.meta,
    },
    identity: '# Who you are',
    config: { bench: { keepDays: 30 } },
    rawConfig: {},
    tools: new Map(),
    skills: new Map(),
    workflows: new Map(),
    problems: [],
    ...overrides,
  };
}

test('AGENT.md format not supported', () => {
  const agent = minimalAgent({ meta: { format: 2, name: 'x', brains: {} } });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes('AGENT.md format 2 not supported (expected 1)'),
  );
});

test('skill uses missing tool', () => {
  const agent = minimalAgent();
  agent.skills.set('greeter', {
    name: 'greeter',
    description: 'd',
    body: '',
    dir: '/agent/skills/greeter',
    tools: ['missing-tool'],
    hands: 'none',
    brains: {},
    strategy: 'plan-and-act',
    scripts: [],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes('skill "greeter" uses missing tool "missing-tool"'),
  );
});

test('workflow uses missing tool', () => {
  const agent = minimalAgent();
  agent.workflows.set('note-day', {
    meta: {
      name: 'note-day',
      description: 'd',
      tools: ['no-such'],
      skills: [],
      trigger: { onRequest: true, schedule: null },
    },
    run: async () => ({}),
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes('workflow "note-day" uses missing tool "no-such"'),
  );
});

test('workflow uses missing skill', () => {
  const agent = minimalAgent();
  agent.workflows.set('wf', {
    meta: {
      name: 'wf',
      description: 'd',
      tools: [],
      skills: ['ghost'],
      trigger: { onRequest: true, schedule: null },
    },
    run: async () => ({}),
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes('workflow "wf" uses missing skill "ghost"'));
});

test('name used by more than one skill and workflow', () => {
  const agent = minimalAgent();
  agent.skills.set('note-day', {
    name: 'note-day',
    description: 'd',
    body: '',
    dir: '/agent/skills/note-day',
    tools: [],
    hands: 'none',
    brains: {},
    strategy: 'plan-and-act',
    scripts: [],
  });
  agent.workflows.set('note-day', {
    meta: {
      name: 'note-day',
      description: 'd',
      tools: [],
      skills: [],
      trigger: { onRequest: true, schedule: null },
    },
    run: async () => ({}),
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes('name "note-day" used by more than one skill/workflow'),
  );
});

test('brain spec must look like driver/model', () => {
  const agent = minimalAgent({
    meta: {
      format: 1,
      name: 'test',
      brains: {
        maker: 'not-a-valid-spec',
        checker: 'claude-code/opus',
        fast: 'claude-code/haiku',
      },
    },
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes(
      'brain "not-a-valid-spec" for maker must look like driver/model',
    ),
  );
});

test('workflow invalid schedule', () => {
  const agent = minimalAgent();
  agent.workflows.set('cron', {
    meta: {
      name: 'cron',
      description: 'd',
      tools: [],
      skills: [],
      trigger: { onRequest: false, schedule: 'not cron' },
    },
    run: async () => ({}),
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.includes('workflow "cron": invalid schedule "not cron"'),
  );
});

test('includes loader problems from agent', () => {
  const agent = minimalAgent({ problems: ['AGENT.md missing'] });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes('AGENT.md missing'));
});

test('hello-agent fixture is ok', async () => {
  const agent = await loadAgent(basicDir);
  const result = validateAgent(agent);
  assert.deepEqual(result, { ok: true, problems: [], warnings: [] });
});

test('old keepJobs gives a warning, not a problem', () => {
  const warning =
    'config: bench.keepJobs and bench.chatIdleMs are no longer used; use bench.keepDays';
  const old = minimalAgent({ rawConfig: { bench: { keepJobs: true } } });
  const result = validateAgent(old);
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.warnings, [warning]);
  const idle = validateAgent(minimalAgent({ rawConfig: { bench: { chatIdleMs: 5 } } }));
  assert.deepEqual(idle.warnings, [warning]);
  assert.deepEqual(validateAgent(minimalAgent()).warnings, []);
});

/**
 * An agent with a scheduled-ready `note-day` workflow using `echo` (reversible)
 * and `write-note` (irreversible). Tool sources are written to a temp folder so
 * the script-safety check can read them.
 * @param {import('node:test').TestContext} t
 * @param {{ schedules?: unknown[], gates?: object, writeNoteSource?: string, trigger?: object }} [opts]
 */
function scheduledAgent(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-validate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = {
    echo: 'export default { name: "echo", reversible: true };\n',
    'write-note': opts.writeNoteSource ?? 'export default { name: "write-note", reversible: false };\n',
  };
  for (const [name, text] of Object.entries(sources)) {
    fs.mkdirSync(path.join(dir, 'tools', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tools', name, 'tool.mjs'), text);
  }
  const agent = minimalAgent({
    dir,
    config: { bench: { keepDays: 30 }, schedules: opts.schedules ?? [], gates: opts.gates ?? {} },
  });
  agent.tools.set('echo', { name: 'echo', reversible: true });
  agent.tools.set('write-note', { name: 'write-note', reversible: false });
  agent.toolFiles = new Map([
    ['echo', path.join(dir, 'tools', 'echo', 'tool.mjs')],
    ['write-note', path.join(dir, 'tools', 'write-note', 'tool.mjs')],
  ]);
  agent.workflows.set('note-day', {
    meta: {
      name: 'note-day',
      description: 'd',
      tools: ['echo', 'write-note'],
      skills: [],
      trigger: opts.trigger ?? { onRequest: true, schedule: null },
    },
    run: async () => ({}),
  });
  return agent;
}

const UNATTENDED_WARNING =
  'workflow "note-day" is scheduled without pre-approval; irreversible steps will wait for sign-off';

test('valid preapprove schedule is ok with no warnings', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  assert.deepEqual(validateAgent(agent), { ok: true, problems: [], warnings: [] });
  const all = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  assert.deepEqual(validateAgent(all), { ok: true, problems: [], warnings: [] });
});

test('schedule unknown workflow', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'ghost', cron: '0 9 * * *' }],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ['schedule "daily": unknown workflow "ghost"']);
});

test('schedule preapprove lists a tool the workflow does not use', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note', 'rm-rf'] }],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, [
    'schedule "daily": preapprove lists "rm-rf" which the workflow does not use',
  ]);
});

test('schedule preapprove lists a tool which never asks', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['echo', 'write-note'] }],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, [
    'schedule "daily": preapprove lists "echo" which never asks',
  ]);
  const allowed = scheduledAgent(t, {
    gates: { policies: { 'write-note': 'allow' } },
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  assert.deepEqual(validateAgent(allowed).problems, [
    'schedule "daily": preapprove lists "write-note" which never asks',
  ]);
  const signoffPolicy = scheduledAgent(t, {
    gates: { policies: { echo: 'signoff' } },
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['echo', 'write-note'] }],
  });
  assert.deepEqual(validateAgent(signoffPolicy).problems, []);
});

test('schedule preapprove must be a list of tool names or "all"', (t) => {
  for (const preapprove of ['write-note', 'ALL', 42, [1], { all: true }, null]) {
    const agent = scheduledAgent(t, {
      schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove }],
    });
    const result = validateAgent(agent);
    assert.equal(result.ok, false, JSON.stringify(preapprove));
    assert.deepEqual(result.problems, [
      'schedule "daily": preapprove must be a list of tool names or "all"',
    ]);
  }
});

test('scheduled workflow without pre-approval warns', (t) => {
  const config = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *' }],
  });
  const result = validateAgent(config);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, [UNATTENDED_WARNING]);

  const partial = scheduledAgent(t, {
    gates: { policies: { echo: 'signoff' } },
    schedules: [
      { name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['echo'] },
      { name: 'nightly', workflow: 'note-day', cron: '0 21 * * *', preapprove: ['echo'] },
    ],
  });
  assert.deepEqual(validateAgent(partial).warnings, [UNATTENDED_WARNING]);

  const workflowLevel = scheduledAgent(t, {
    trigger: { onRequest: true, schedule: '0 9 * * *' },
  });
  assert.deepEqual(validateAgent(workflowLevel).warnings, [UNATTENDED_WARNING]);
});

test('pre-approved tool that runs commands warns', (t) => {
  const source = [
    'export default {',
    '  name: "write-note", reversible: false,',
    '  async run({ sh }) { return sh("ls"); },',
    '};',
    '',
  ].join('\n');
  const warning =
    'tool "write-note" is pre-approved and runs commands; make sure it never runs files from the bench';
  const listed = scheduledAgent(t, {
    writeNoteSource: source,
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  const result = validateAgent(listed);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, [warning]);

  const all = scheduledAgent(t, {
    writeNoteSource: source,
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  assert.deepEqual(validateAgent(all).warnings, [warning]);

  const notApproved = scheduledAgent(t, { writeNoteSource: source });
  assert.deepEqual(validateAgent(notApproved).warnings, []);
});

test('schedule name used by more than one schedule', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [
      { name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] },
      { name: 'daily', workflow: 'note-day', cron: '0 21 * * *', preapprove: ['write-note'] },
    ],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ['schedule "daily": name is used by more than one schedule']);
});

test("schedule name used by a workflow's own schedule", (t) => {
  const agent = scheduledAgent(t, {
    trigger: { onRequest: true, schedule: '0 6 * * *' },
    schedules: [{ name: 'note-day', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  const result = validateAgent(agent);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, [
    'schedule "note-day": name is used by workflow "note-day"\'s own schedule',
  ]);
  const noTrigger = scheduledAgent(t, {
    schedules: [{ name: 'note-day', workflow: 'note-day', cron: '0 9 * * *', preapprove: 'all' }],
  });
  assert.deepEqual(validateAgent(noTrigger).problems, []);
});

test("skill tools do not count as the workflow's tools", (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note', 'send-mail'] }],
  });
  agent.tools.set('send-mail', { name: 'send-mail', reversible: false });
  agent.skills.set('mailer', {
    name: 'mailer',
    description: 'd',
    body: '',
    dir: '/agent/skills/mailer',
    tools: ['send-mail'],
    hands: 'none',
    brains: {},
    strategy: 'plan-and-act',
    scripts: [],
  });
  agent.workflows.get('note-day').meta.skills = ['mailer'];
  const result = validateAgent(agent);
  assert.deepEqual(result.problems, [
    'schedule "daily": preapprove lists "send-mail" which the workflow does not use',
  ]);
  assert.deepEqual(result.warnings, []);
});

test('runs-commands warning follows the tool file, not the folder name', (t) => {
  const agent = scheduledAgent(t, {
    schedules: [{ name: 'daily', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] }],
  });
  const odd = path.join(agent.dir, 'tools', 'odd-folder');
  fs.mkdirSync(odd, { recursive: true });
  fs.writeFileSync(
    path.join(odd, 'tool.mjs'),
    'export default { name: "write-note", reversible: false, async run({ sh }) { return sh("ls"); } };\n',
  );
  fs.rmSync(path.join(agent.dir, 'tools', 'write-note'), { recursive: true });
  agent.toolFiles.set('write-note', path.join(odd, 'tool.mjs'));
  assert.deepEqual(validateAgent(agent).warnings, [
    'tool "write-note" is pre-approved and runs commands; make sure it never runs files from the bench',
  ]);
});

test('loadAgent records each tool source file by tool name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-toolfiles-'));
  try {
    fs.cpSync(basicDir, dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'tools', 'odd-folder'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tools', 'odd-folder', 'tool.mjs'), 'export default { name: "other-name", reversible: true };\n');
    const agent = await loadAgent(dir);
    assert.equal(agent.toolFiles.get('other-name'), path.join(path.resolve(dir), 'tools', 'odd-folder', 'tool.mjs'));
    assert.ok(agent.toolFiles instanceof Map);
    for (const name of agent.tools.keys()) {
      assert.ok(path.isAbsolute(agent.toolFiles.get(name)), name);
      assert.ok(fs.existsSync(agent.toolFiles.get(name)), name);
    }
    assert.ok(agent.toolFiles.size > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bench.keepDays must be a positive number', () => {
  for (const keepDays of [0, -3, 'x', NaN, Infinity, null]) {
    const result = validateAgent(minimalAgent({ config: { bench: { keepDays } } }));
    assert.equal(result.ok, false, String(keepDays));
    assert.ok(result.problems.includes('config: bench.keepDays must be a positive number'), String(keepDays));
  }
  for (const keepDays of [1, 0.5, 30]) {
    const result = validateAgent(minimalAgent({ config: { bench: { keepDays } } }));
    assert.equal(result.problems.includes('config: bench.keepDays must be a positive number'), false);
  }
});

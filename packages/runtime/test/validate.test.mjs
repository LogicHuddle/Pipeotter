import assert from 'node:assert/strict';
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
    config: {},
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

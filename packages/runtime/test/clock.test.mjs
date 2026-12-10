import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClock } from '../src/core/clock.mjs';
import { QueueFullError } from '../src/errors.mjs';

/**
 * @returns {{ Cron: new (pattern: string, fn: () => void) => { pattern: string, fn: () => void, stop: () => void, stopped: boolean }, jobs: Array<{ pattern: string, fn: () => void, instance: { stopped: boolean } }> }}
 */
function fakeCron() {
  /** @type {Array<{ pattern: string, fn: () => void, instance: { stopped: boolean, stop: () => void } }>} */
  const jobs = [];

  class Cron {
    /** @param {string} pattern */
    constructor(pattern, fn) {
      /** @type {string} */
      this.pattern = pattern;
      /** @type {() => void} */
      this.fn = fn;
      this.stopped = false;
      const instance = this;
      jobs.push({
        pattern,
        fn,
        instance,
      });
    }

    stop() {
      this.stopped = true;
    }
  }

  return { Cron, jobs };
}

/**
 * @param {object} [opts]
 * @param {Array<[string, object]>} [opts.workflows]
 */
function mockAgent({ workflows = [] } = {}) {
  return { workflows: new Map(workflows) };
}

test('registers workflow schedules', () => {
  const agent = mockAgent({
    workflows: [
      [
        'daily-note',
        {
          meta: {
            name: 'daily-note',
            trigger: { onRequest: false, schedule: '0 9 * * *' },
          },
        },
      ],
      [
        'on-demand',
        {
          meta: {
            name: 'on-demand',
            trigger: { onRequest: true, schedule: null },
          },
        },
      ],
    ],
  });

  const { Cron, jobs } = fakeCron();
  /** @type {object[]} */
  const submitted = [];
  const clock = createClock({
    agent,
    schedules: [],
    submit: (req) => {
      submitted.push(req);
    },
    Cron,
    log: { warn: () => {} },
  });

  assert.deepEqual(clock.list(), [
    { name: 'daily-note', workflow: 'daily-note', cron: '0 9 * * *' },
  ]);

  clock.start();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].pattern, '0 9 * * *');

  jobs[0].fn();
  assert.deepEqual(submitted, [
    { kind: 'workflow', name: 'daily-note', input: {}, source: 'schedule', schedule: 'daily-note' },
  ]);
});

test('config schedules pass input', () => {
  const agent = mockAgent();
  const { Cron, jobs } = fakeCron();
  /** @type {object[]} */
  const submitted = [];
  const clock = createClock({
    agent,
    schedules: [
      {
        name: 'morning',
        workflow: 'note-day',
        cron: '0 8 * * *',
        input: { topic: 'standup' },
      },
    ],
    submit: (req) => {
      submitted.push(req);
    },
    Cron,
    log: { warn: () => {} },
  });

  assert.deepEqual(clock.list(), [
    {
      name: 'morning',
      workflow: 'note-day',
      cron: '0 8 * * *',
    },
  ]);

  clock.start();
  assert.equal(jobs.length, 1);
  jobs[0].fn();
  assert.deepEqual(submitted, [
    {
      kind: 'workflow',
      name: 'note-day',
      input: { topic: 'standup' },
      source: 'schedule',
      schedule: 'morning',
    },
  ]);
});

test('queue full is logged', () => {
  const agent = mockAgent({
    workflows: [
      [
        'tick-me',
        {
          meta: {
            name: 'tick-me',
            trigger: { schedule: '*/5 * * * *' },
          },
        },
      ],
    ],
  });

  const { Cron, jobs } = fakeCron();
  /** @type {Array<{ msg: string, fields?: Record<string, unknown> }>} */
  const warnings = [];
  const clock = createClock({
    agent,
    schedules: [],
    submit: () => {
      throw new QueueFullError();
    },
    Cron,
    log: {
      warn: (msg, fields) => {
        warnings.push({ msg, fields });
      },
    },
  });

  clock.start();
  assert.doesNotThrow(() => jobs[0].fn());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].msg, /queue/i);
});

test('stop stops all', () => {
  const agent = mockAgent({
    workflows: [
      [
        'a',
        {
          meta: { name: 'a', trigger: { schedule: '0 * * * *' } },
        },
      ],
    ],
  });

  const { Cron, jobs } = fakeCron();
  const clock = createClock({
    agent,
    schedules: [{ name: 'b', workflow: 'b-flow', cron: '5 * * * *' }],
    submit: () => {},
    Cron,
    log: { warn: () => {} },
  });

  clock.start();
  assert.equal(jobs.length, 2);
  clock.stop();
  assert.ok(jobs.every((job) => job.instance.stopped));
});
test('clock submits source schedule with schedule name', () => {
  const agent = mockAgent({
    workflows: [
      ['wf-a', { meta: { name: 'wf-a', trigger: { schedule: '0 1 * * *' } } }],
    ],
  });
  const { Cron, jobs } = fakeCron();
  /** @type {object[]} */
  const submitted = [];
  const clock = createClock({
    agent,
    schedules: [
      { name: 'nightly', workflow: 'note-day', cron: '0 2 * * *', preapprove: ['write-note'] },
    ],
    submit: (req) => {
      submitted.push(req);
    },
    Cron,
  });

  assert.deepEqual(clock.list(), [
    { name: 'wf-a', workflow: 'wf-a', cron: '0 1 * * *' },
    { name: 'nightly', workflow: 'note-day', cron: '0 2 * * *' },
  ]);

  clock.start();
  for (const job of jobs) job.fn();
  assert.deepEqual(submitted, [
    { kind: 'workflow', name: 'wf-a', input: {}, source: 'schedule', schedule: 'wf-a' },
    { kind: 'workflow', name: 'note-day', input: {}, source: 'schedule', schedule: 'nightly' },
  ]);
});

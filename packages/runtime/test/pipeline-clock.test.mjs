import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { createProjectClock } from '../src/pipeline/clock.mjs';
import { createPipelineRunner } from '../src/pipeline/runner.mjs';
import { openPipelineStore } from '../src/pipeline/store.mjs';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A Cron that fires only by `tick`. Its next time is the same for all, and then a day later each time. */
function fakeCron() {
  const first = Math.ceil(Date.now() / MINUTE) * MINUTE;
  const jobs = [];
  class Cron {
    constructor(pattern, options, fn) {
      Object.assign(this, { pattern, options, fn, on: true, at: first });
      jobs.push(this);
    }

    nextRun() { return this.on ? new Date(this.at) : null; }

    stop() { this.on = false; }

    tick() {
      this.at += DAY;
      this.fn(this);
    }
  }
  return { Cron, jobs, first, live: () => jobs.filter((job) => job.on) };
}

/** Needs no agent: its runs wait for an approval. @param {object[]} schedule @param {object} [over] */
const pipeline = (schedule, over) => ({
  name: 'reel', description: '', input: { topic: 'Topic' }, allow: [], output: '{{steps.ok.output}}',
  steps: [{ id: 'ok', agent: '', kind: 'approve', name: null, input: 'Look', files: [] }], schedule, ...over,
});
const daily = { cron: '0 9 * * *', input: { topic: 'otters' } };
const weekly = { cron: '0 9 * * 1', timezone: 'Europe/Berlin', input: { topic: 'the week' } };
const BUSY = 'the last scheduled run was not finished';

/**
 * @param {import('node:test').TestContext} t
 * @param {{ schedule?: object[], file?: string, wrap?: (runner: object) => object, Cron?: unknown }} [options]
 */
function open(t, { schedule = [daily], file = ':memory:', wrap = (runner) => runner, Cron } = {}) {
  const store = openPipelineStore(file);
  const runner = createPipelineRunner({ agents: new Map(), store });
  const fake = fakeCron();
  const project = { pipelines: new Map([['reel', pipeline(schedule)]]), resting: new Set() };
  const logged = [];
  let changes = 0;
  const clock = createProjectClock({
    project, runner: wrap(runner), store, Cron: Cron ?? fake.Cron, onChange: () => { changes += 1; }, log: { warn: (msg, fields) => logged.push(fields) },
  });
  clock.update();
  const close = () => {
    clock.stop();
    runner.stop();
    store.close();
  };
  t.after(() => { try { close(); } catch { /* Closed by the test. */ } });
  /** Change the pipeline as the files do. */
  const change = (over) => {
    project.pipelines.set('reel', { ...project.pipelines.get('reel'), ...over });
    clock.update();
  };
  return { ...fake, store, runner, project, clock, logged, close, change, changes: () => changes, runs: () => store.list().reverse() };
}

test('a time starts one run with its input', (t) => {
  const { live, runs, clock, runner, first, changes } = open(t, { schedule: [daily, weekly] });
  assert.deepEqual(live().map(({ pattern, options }) => [pattern, options.timezone]), [['0 9 * * *', undefined], ['0 9 * * 1', 'Europe/Berlin']]);
  assert.deepEqual(clock.state('reel'), { next: new Date(first).toISOString(), paused: false, skipped: null });
  live()[1].tick();
  assert.deepEqual(runs().map((run) => [run.pipeline, run.input, run.startedBy]), [['reel', { topic: 'the week' }, 'schedule']]);
  assert.ok(changes() > 0);
  const byHand = runner.submit(pipeline([]), { topic: 'x' });
  assert.equal(runner.get(byHand.id).startedBy, 'person');
});

test('the next time is the earliest of all', (t) => {
  const { live, clock, first } = open(t, { schedule: [daily, weekly] });
  live()[0].at = first + 3 * DAY;
  live()[1].at = first + 2 * DAY;
  assert.equal(clock.state('reel').next, new Date(first + 2 * DAY).toISOString());
});

test('a time is skipped while the last scheduled run is unfinished, also after a restart', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file });
  before.live()[0].tick();
  before.close();

  const { live, runs, clock, runner, first, logged } = open(t, { file });
  live()[0].tick();
  assert.equal(runs().length, 1);
  assert.deepEqual(clock.state('reel').skipped, { at: new Date(first).toISOString(), reason: BUSY });
  assert.deepEqual([logged.length, logged[0].pipeline, logged[0].reason], [1, 'reel', BUSY]);

  runner.resume();
  runner.cancel(runs()[0].id);
  await new Promise(setImmediate);
  assert.equal(runs()[0].status, 'stopped');
  live()[0].tick();
  assert.equal(runs().length, 2);
  assert.equal(clock.state('reel').skipped, null);
});

test('a run started by hand keeps no schedule waiting', (t) => {
  const { live, runs, runner } = open(t);
  runner.submit(pipeline([]), { topic: 'x' });
  live()[0].tick();
  assert.deepEqual(runs().map((run) => run.startedBy), ['person', 'schedule']);
});

test('two times in the same minute start one run, even if that has already ended', async (t) => {
  const { live, runs, runner, clock, first } = open(t, { schedule: [daily, weekly] });
  live()[0].tick();
  runner.cancel(runs()[0].id);
  await new Promise(setImmediate);
  assert.equal(runs()[0].status, 'stopped');
  live()[1].tick();
  assert.equal(runs().length, 1);
  assert.deepEqual(clock.state('reel').skipped, { at: new Date(first).toISOString(), reason: 'another time in the same minute started a run' });
});

test('a pipeline that changed runs as it is now, and the same times keep their timers', (t) => {
  const { live, jobs, runs, change, project, clock } = open(t);
  const [old] = jobs;
  change({ description: 'new' });
  assert.deepEqual(live(), [old]);
  old.tick();
  assert.equal(runs()[0].definition.description, 'new');

  change({ schedule: [weekly] });
  assert.deepEqual(live().map((job) => job.pattern), ['0 9 * * 1']);
  project.resting.add('reel');
  clock.update();
  assert.deepEqual([live().length, clock.state('reel').next], [0, null]);
  project.resting.clear();
  clock.update();
  assert.equal(live().length, 1);
  project.pipelines.delete('reel');
  clock.update();
  assert.equal(live().length, 0);
  // Timers that were stopped while they fired do nothing any more.
  for (const job of jobs) job.tick();
  assert.equal(runs().length, 1);
});

test('a minute that started a run starts no second one after its times change', async (t) => {
  const { live, runs, runner, change } = open(t);
  live()[0].tick();
  runner.cancel(runs()[0].id);
  await new Promise(setImmediate);
  change({ schedule: [weekly] });
  live()[0].tick();
  assert.equal(runs().length, 1);
  live()[0].tick();
  assert.equal(runs().length, 2);
});

test('a pause stays over a restart and ends with resume', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file });
  before.clock.pause('reel');
  assert.deepEqual([before.live().length, before.clock.state('reel')], [0, { next: null, paused: true, skipped: null }]);
  before.close();

  const { live, clock, change } = open(t, { file });
  change({ schedule: [weekly] });
  assert.deepEqual([live().length, clock.state('reel').paused], [0, true]);
  clock.resume('reel');
  assert.deepEqual([live().length, clock.state('reel').paused], [1, false]);
});

test('a run that cannot start is logged, and the next time works', (t) => {
  const errors = ['the line is full', 'database is locked'];
  const wrap = (runner) => ({
    submit(...args) {
      if (errors.length > 0) throw new Error(errors.shift());
      return runner.submit(...args);
    },
  });
  const { live, runs, clock, logged } = open(t, { wrap });
  live()[0].tick();
  assert.equal(clock.state('reel').skipped.reason, 'the run could not start: the line is full');
  live()[0].tick();
  assert.deepEqual(logged.map((fields) => fields.reason), ['the run could not start: the line is full', 'the run could not start: database is locked']);
  assert.equal(runs().length, 0);
  live()[0].tick();
  assert.deepEqual([runs().length, clock.state('reel').skipped], [1, null]);
});

test('stop ends all timers for good', (t) => {
  const { live, clock, jobs, runs } = open(t, { schedule: [daily, weekly] });
  clock.stop();
  clock.update();
  clock.resume('reel');
  assert.equal(live().length, 0);
  for (const job of jobs) job.tick();
  assert.equal(runs().length, 0);
});

// The real timers, in a time that the test sets.
/** @param {import('node:test').TestContext} t @param {string} now @param {object} entry */
function real(t, now, entry) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(now) });
  const starts = [];
  const store = openPipelineStore(':memory:');
  const project = { pipelines: new Map([['reel', pipeline([entry])]]), resting: new Set() };
  const runner = { submit: () => starts.push(new Date().toISOString()) };
  const clock = createProjectClock({ project, runner, store, onChange: () => {} });
  clock.update();
  t.after(() => {
    clock.stop();
    store.close();
  });
  const pass = (minutes) => { for (let i = 0; i < minutes * 2; i += 1) t.mock.timers.tick(30_000); };
  return { starts, clock, pass };
}

test('a run starts at the local time of its time zone, also when summer time begins and ends', (t) => {
  const berlin = { ...daily, timezone: 'Europe/Berlin' };
  const spring = real(t, '2027-03-27T07:30:00.000Z', berlin);
  assert.equal(spring.clock.state('reel').next, '2027-03-27T08:00:00.000Z');
  spring.pass(60);
  assert.equal(spring.clock.state('reel').next, '2027-03-28T07:00:00.000Z');
  spring.pass(24 * 60);
  assert.deepEqual(spring.starts, ['2027-03-27T08:00:00.000Z', '2027-03-28T07:00:00.000Z']);
  spring.clock.stop();

  t.mock.timers.reset();
  const autumn = real(t, '2027-10-30T00:00:00.000Z', { ...berlin, cron: '30 2 * * *' });
  autumn.pass(3 * 24 * 60);
  // 02:30 comes twice on the 31st.
  assert.deepEqual(autumn.starts, ['2027-10-30T00:30:00.000Z', '2027-10-31T01:30:00.000Z', '2027-11-01T01:30:00.000Z']);
});

test('a time that the computer slept through is missed, not late', (t) => {
  const { starts, clock, pass } = real(t, '2027-01-04T08:00:00.000Z', { ...daily, timezone: 'UTC' });
  pass(59);
  t.mock.timers.setTime(Date.parse('2027-01-04T11:20:00.000Z'));
  pass(1);
  assert.deepEqual(starts, []);
  assert.deepEqual(clock.state('reel'), {
    next: '2027-01-05T09:00:00.000Z',
    paused: false,
    skipped: { at: '2027-01-04T09:00:00.000Z', reason: 'the computer was asleep or too busy' },
  });
  pass(24 * 60);
  assert.deepEqual([starts, clock.state('reel').skipped], [['2027-01-05T09:00:00.000Z'], null]);
});

test('a start that is less than a minute late still counts', (t) => {
  const { starts, pass } = real(t, '2027-01-04T08:00:00.000Z', { ...daily, timezone: 'UTC' });
  pass(59);
  t.mock.timers.setTime(Date.parse('2027-01-04T09:00:20.000Z'));
  pass(1);
  assert.equal(starts.length, 1);
});

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { createProjectClock } from '../src/pipeline/clock.mjs';
import { createPipelineRunner } from '../src/pipeline/runner.mjs';
import { openPipelineStore } from '../src/pipeline/store.mjs';
import { fakeTime } from './fixtures/fake-time.mjs';

/** Needs no agent: its runs wait for an approval. @param {object[]} schedule @param {object} [over] */
const pipeline = (schedule, over) => ({
  name: 'reel', description: '', input: { topic: 'Topic' }, allow: [], output: '{{steps.ok.output}}',
  steps: [{ id: 'ok', agent: '', kind: 'approve', name: null, input: 'Look', files: [] }], schedule, ...over,
});
/** Both at 09:00 on Mondays, such as the 4th of January. */
const daily = { cron: '0 9 * * *', timezone: 'UTC', input: { topic: 'otters' } };
const weekly = { cron: '0 9 * * 1', timezone: 'UTC', input: { topic: 'the week' } };
const MONDAY = '2027-01-04T09:00:00.000Z';
const TUESDAY = '2027-01-05T09:00:00.000Z';
const WEDNESDAY = '2027-01-06T09:00:00.000Z';
const BUSY = 'the last scheduled run was not finished';
const LATE = 'the computer was asleep or too busy';
const RAN = 'a run was already started for this time';

/**
 * @param {import('node:test').TestContext} t
 * @param {{ schedule?: object[], file?: string, at?: string, late?: number, wrap?: (runner: object) => object, onChange?: () => void, warn?: (msg: string, fields: object) => void }} [options]
 */
function open(t, { schedule = [daily], file = ':memory:', at = '2027-01-04T08:00:00.000Z', late = 0, wrap = (runner) => runner, onChange = () => {}, warn = () => {} } = {}) {
  const store = openPipelineStore(file);
  const runner = createPipelineRunner({ agents: new Map(), store });
  const fake = fakeTime(at);
  // The runner knows only the real time.
  const { insert } = store;
  store.insert = (run) => insert({ ...run, createdAt: new Date(fake.time.now()).toISOString() });
  const project = { pipelines: new Map([['reel', pipeline(schedule)]]), resting: new Set() };
  const logged = [];
  const log = {
    warn(msg, fields) {
      logged.push(fields);
      warn(msg, fields);
    },
  };
  // Each timer fires this much later than it was asked to.
  const time = { ...fake.time, setTimeout: (run, ms) => fake.time.setTimeout(run, ms + late) };
  const clock = createProjectClock({ project, runner: wrap(runner), store, time, onChange, log });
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
  const runs = () => store.list().reverse();
  /** End the newest run. */
  const end = async () => {
    runner.cancel(runs().at(-1).id);
    await new Promise(setImmediate);
    assert.equal(runs().at(-1).status, 'stopped');
  };
  return { ...fake, store, runner, project, clock, logged, close, change, runs, end };
}

test('a time starts one run with its input', (t) => {
  let changes = 0;
  const { until, runs, clock, runner } = open(t, { schedule: [weekly], onChange: () => { changes += 1; } });
  assert.deepEqual(clock.state('reel'), { next: MONDAY, paused: false, skipped: null });
  until('2027-01-04T08:59:59.999Z');
  assert.equal(runs().length, 0);
  until(MONDAY);
  assert.deepEqual(runs().map((run) => [run.pipeline, run.input, run.startedBy]), [['reel', { topic: 'the week' }, 'schedule']]);
  assert.equal(changes, 1);
  const byHand = runner.submit(pipeline([]), { topic: 'x' });
  assert.equal(runner.get(byHand.id).startedBy, 'person');
});

test('the next time is the earliest of all', (t) => {
  const { clock, until } = open(t, { schedule: [weekly, { ...daily, cron: '30 8 * * *' }, daily] });
  assert.equal(clock.state('reel').next, '2027-01-04T08:30:00.000Z');
  until('2027-01-04T08:45:00.000Z');
  assert.equal(clock.state('reel').next, MONDAY);
});

test('a time is skipped while the last scheduled run is unfinished, also after a restart', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file });
  before.until(MONDAY);
  before.close();

  const { until, runs, clock, runner, logged, end } = open(t, { file, at: '2027-01-04T10:00:00.000Z' });
  until(TUESDAY);
  assert.equal(runs().length, 1);
  assert.deepEqual(clock.state('reel').skipped, { at: TUESDAY, reason: BUSY });
  assert.deepEqual([logged.length, logged[0].pipeline, logged[0].reason], [1, 'reel', BUSY]);

  runner.resume();
  await end();
  until(WEDNESDAY);
  assert.equal(runs().length, 2);
  assert.equal(clock.state('reel').skipped, null);
});

test('a run started by hand keeps no schedule waiting', (t) => {
  const { until, runs, runner } = open(t);
  runner.submit(pipeline([]), { topic: 'x' });
  until(MONDAY);
  assert.deepEqual(runs().map((run) => run.startedBy), ['person', 'schedule']);
});

test('two times in the same minute start one run, even if that has already ended', async (t) => {
  const { waiting, until, runs, clock, end } = open(t, { schedule: [daily, weekly] });
  until('2027-01-04T08:59:59.000Z');
  const [, second] = waiting();
  const { run } = second;
  let late;
  second.run = () => { late = run; };
  until(MONDAY);
  await end();
  late();
  assert.equal(runs().length, 1);
  assert.deepEqual(clock.state('reel').skipped, { at: MONDAY, reason: RAN });
});

test('a pipeline that changed runs as it is now, and the same times keep their timers', (t) => {
  const { waiting, until, runs, change, project, clock } = open(t);
  const before = waiting();
  change({ description: 'new' });
  assert.deepEqual(waiting(), before);
  until(MONDAY);
  assert.equal(runs()[0].definition.description, 'new');

  change({ schedule: [weekly] });
  assert.deepEqual([waiting().length, clock.state('reel').next], [1, '2027-01-11T09:00:00.000Z']);
  const [old] = waiting();
  project.resting.add('reel');
  clock.update();
  assert.deepEqual([waiting().length, clock.state('reel').next], [0, null]);
  project.resting.clear();
  clock.update();
  assert.equal(waiting().length, 1);
  project.pipelines.delete('reel');
  clock.update();
  assert.equal(waiting().length, 0);
  // A timer that was stopped just as it fired does nothing any more.
  old.run();
  assert.deepEqual([runs().length, waiting().length], [1, 0]);
});

test('a minute that started a run starts no second one after its times change', async (t) => {
  const { until, jump, runs, change, end } = open(t);
  until(MONDAY);
  await end();
  jump('2027-01-04T08:59:59.000Z');
  change({ schedule: [weekly, daily] });
  until('2027-01-04T10:00:00.000Z');
  assert.equal(runs().length, 1);
  until(TUESDAY);
  assert.equal(runs().length, 2);
});

test('a pause stays over a restart and ends with resume', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file });
  before.clock.pause('reel');
  assert.deepEqual([before.waiting().length, before.clock.state('reel')], [0, { next: null, paused: true, skipped: null }]);
  before.close();

  const { waiting, clock, change } = open(t, { file });
  change({ schedule: [weekly] });
  assert.deepEqual([waiting().length, clock.state('reel').paused], [0, true]);
  clock.resume('reel');
  assert.deepEqual([waiting().length, clock.state('reel').paused], [1, false]);
});

test('a run that cannot start is logged, and the next time works', (t) => {
  const errors = ['the line is full', 'database is locked'];
  const wrap = (runner) => ({
    submit(...args) {
      if (errors.length > 0) throw new Error(errors.shift());
      return runner.submit(...args);
    },
  });
  const { until, runs, clock, logged } = open(t, { wrap });
  until(MONDAY);
  assert.equal(clock.state('reel').skipped.reason, 'the run could not start: the line is full');
  until(TUESDAY);
  assert.deepEqual(logged.map((fields) => fields.reason), ['the run could not start: the line is full', 'the run could not start: database is locked']);
  assert.equal(runs().length, 0);
  until(WEDNESDAY);
  assert.deepEqual([runs().length, clock.state('reel').skipped], [1, null]);
});

test('an error while it logs or tells about a change stops no later time', async (t) => {
  const fail = () => { throw new Error('broken pipe'); };
  const { until, runs, clock, end } = open(t, { onChange: fail, warn: fail });
  until(MONDAY);
  until(TUESDAY);
  assert.deepEqual([runs().length, clock.state('reel').skipped.reason], [1, BUSY]);
  await end();
  until(WEDNESDAY);
  assert.equal(runs().length, 2);
});

test('stop ends all timers for good', (t) => {
  const { waiting, clock, runs } = open(t, { schedule: [daily, weekly] });
  const before = waiting();
  clock.stop();
  clock.update();
  clock.resume('reel');
  assert.equal(waiting().length, 0);
  for (const timer of before) timer.run();
  assert.deepEqual([runs().length, waiting().length], [0, 0]);
});

// ---------- changes of the clock, and sleep ----------
/**
 * A clock whose runs end at once.
 * @param {import('node:test').TestContext} t @param {string} at @param {string} cron @param {string} [timezone]
 */
function watch(t, at, cron, timezone) {
  const starts = [];
  const fake = fakeTime(at);
  const store = openPipelineStore(':memory:');
  const project = { pipelines: new Map([['reel', pipeline([{ cron, timezone, input: daily.input }])]]), resting: new Set() };
  const logged = [];
  const runner = { submit: () => starts.push(new Date(fake.time.now()).toISOString()) };
  const clock = createProjectClock({ project, runner, store, time: fake.time, onChange: () => {}, log: { warn: (_msg, { due, reason }) => logged.push([due, reason]) } });
  clock.update();
  t.after(() => {
    clock.stop();
    store.close();
  });
  return { ...fake, starts, logged, next: () => clock.state('reel').next };
}

/** Let the computer itself be in this zone. @param {import('node:test').TestContext} t @param {string} zone */
function liveIn(t, zone) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
}

for (const [zone, days, autumn] of /** @type {const} */ ([
  ['Europe/Berlin', ['2027-03-27T12:00:00.000Z', '2027-03-28T01:30:00.000Z', '2027-03-29T00:30:00.000Z', '2027-03-30T00:30:00.000Z'],
    ['2027-10-31T00:00:00.000Z', '2027-10-31T01:00:00.000Z', '2027-11-01T01:30:00.000Z', '2027-11-02T01:30:00.000Z']],
  ['America/New_York', ['2027-03-13T12:00:00.000Z', '2027-03-14T07:30:00.000Z', '2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z'],
    ['2027-11-07T05:00:00.000Z', '2027-11-07T06:00:00.000Z', '2027-11-08T06:30:00.000Z', '2027-11-09T06:30:00.000Z']],
])) {
  // The hour that comes twice is the one from 02:00 in Berlin and from 01:00 in New York.
  const twice = zone === 'Europe/Berlin' ? '30 2 * * *' : '30 1 * * *';
  for (const own of [false, true]) {
    const title = own ? `${zone} as the zone of the computer` : zone;

    test(`no day is lost when summer time begins: ${title}`, (t) => {
      if (own) liveIn(t, zone);
      const [opened, ...times] = days;
      const { until, starts, logged, next } = watch(t, opened, '30 2 * * *', own ? undefined : zone);
      assert.equal(next(), times[0]);
      until(times[2]);
      assert.deepEqual([starts, logged], [times, []]);
    });

    test(`no day is lost when summer time ends, and a time that comes twice starts one run: ${title}`, (t) => {
      if (own) liveIn(t, zone);
      const [firstHour, secondHour, ...later] = autumn;
      const plus = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
      const before = watch(t, plus(firstHour, -600), twice, own ? undefined : zone);
      before.until(later[1]);
      assert.equal(before.starts.length, 3);
      assert.ok([plus(firstHour, 30), plus(secondHour, 30)].includes(before.starts[0]), before.starts[0]);
      assert.deepEqual([before.starts.slice(1), before.logged], [later, []]);

      // Opened after the first of the two: if it runs on that day, then at the second.
      const between = watch(t, plus(firstHour, 35), twice, own ? undefined : zone);
      between.until(later[1]);
      assert.deepEqual(between.starts.filter((at) => at !== plus(secondHour, 30)), later);
      assert.deepEqual(between.logged, []);
    });
  }
}

test('setting the clock back loses no day and repeats none', (t) => {
  const first = watch(t, '2027-01-04T10:00:00.000Z', '0 9 * * *', 'UTC');
  first.until('2027-01-04T10:01:10.000Z');
  first.jump('2027-01-04T08:00:00.000Z');
  first.until('2027-01-06T10:00:00.000Z');
  assert.deepEqual([first.starts, first.logged], [[MONDAY, TUESDAY, WEDNESDAY], []]);

  const after = watch(t, '2027-01-04T08:00:00.000Z', '0 9 * * *', 'UTC');
  after.until('2027-01-04T10:00:00.000Z');
  after.jump('2027-01-04T08:00:00.000Z');
  after.until('2027-01-06T10:00:00.000Z');
  assert.deepEqual([after.starts, after.logged], [[MONDAY, TUESDAY, WEDNESDAY], []]);
});

test('a time that a wrong clock only skipped still starts its run once the clock is right', (t) => {
  const { until, jump, starts, logged } = watch(t, '2027-01-04T07:00:00.000Z', '0 9 * * *', 'UTC');
  jump('2027-01-04T10:00:00.000Z');
  until('2027-01-04T10:01:00.000Z');
  assert.deepEqual([starts, logged], [[], [[MONDAY, LATE]]]);
  jump('2027-01-04T07:10:00.000Z');
  until('2027-01-05T10:00:00.000Z');
  assert.deepEqual(starts, [MONDAY, TUESDAY]);
});

for (const [title, { closed, opened, back }] of Object.entries({
  'restarted at 09:00:20, then set back 45 seconds': { opened: '2027-01-04T09:00:20.000Z', back: '2027-01-04T08:59:36.000Z' },
  'restarted at 09:30, then set back one hour': { opened: '2027-01-04T09:30:00.000Z', back: '2027-01-04T08:30:01.000Z' },
  'set back before 09:00, then restarted': { closed: '2027-01-04T08:50:00.000Z', opened: '2027-01-04T08:50:10.000Z' },
})) {
  test(`a time starts no second run: ${title}`, async (t) => {
    const file = path.join(await tempDir(), 'pipeotter.db');
    const before = open(t, { file });
    before.until(MONDAY);
    await before.end();
    if (closed) before.jump(closed);
    before.close();

    const { until, jump, runs, clock } = open(t, { file, at: opened });
    if (back) {
      until(new Date(Date.parse(opened) + 1000).toISOString());
      jump(back);
    }
    until('2027-01-04T12:00:00.000Z');
    assert.equal(runs().length, 1);
    assert.deepEqual(clock.state('reel').skipped, { at: MONDAY, reason: RAN });
    until(TUESDAY);
    assert.equal(runs().length, 2);
  });
}

test('a time that started no run still does after a restart and a clock that goes back', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file, at: '2027-01-03T08:00:00.000Z' });
  before.until('2027-01-03T09:00:00.000Z');
  await before.end();
  before.close();
  const { until, jump, runs, clock } = open(t, { file, at: '2027-01-04T09:30:00.000Z' });
  until('2027-01-04T09:30:05.000Z');
  jump('2027-01-04T08:59:50.000Z');
  until('2027-01-04T12:00:00.000Z');
  assert.deepEqual([runs().length, clock.state('reel').skipped], [2, null]);
});

/** Times that have started their runs, the clock that is then set back over them, and the time after them. */
const PASSED = {
  'every ten minutes': {
    schedule: [{ ...daily, cron: '*/10 * * * *' }], at: '2027-01-04T08:05:00.000Z',
    ran: ['2027-01-04T08:10:00.000Z', '2027-01-04T08:20:00.000Z', '2027-01-04T08:30:00.000Z'],
    shown: '2027-01-04T08:31:00.000Z', back: '2027-01-04T08:01:00.000Z', next: '2027-01-04T08:40:00.000Z',
  },
  'two entries': {
    schedule: [daily, { ...daily, cron: '30 9 * * *' }], at: '2027-01-04T08:05:00.000Z',
    ran: [MONDAY, '2027-01-04T09:30:00.000Z'],
    shown: '2027-01-04T09:31:00.000Z', back: '2027-01-04T08:31:00.000Z', next: TUESDAY,
  },
};
for (const [times, { schedule, at, ran, shown, back, next }] of Object.entries(PASSED)) {
  for (const how of ['set back', 'set back, then restarted', 'restarted, then set back', 'set back, then paused and resumed', 'set back, then edited']) {
    test(`a clock that goes back over several times repeats none: ${times}, ${how}`, async (t) => {
      const file = path.join(await tempDir(), 'pipeotter.db');
      let app = open(t, { file, schedule, at });
      for (const time of ran) {
        app.until(time);
        await app.end();
      }
      app.until(shown);
      const restart = (now) => {
        app.close();
        app = open(t, { file, schedule, at: now });
      };
      if (how === 'restarted, then set back') restart(shown);
      if (how === 'set back, then restarted') restart(back);
      else app.jump(back);
      if (how === 'set back, then paused and resumed') {
        app.clock.pause('reel');
        app.clock.resume('reel');
      }
      if (how === 'set back, then edited') app.change({ schedule: [...schedule, { ...daily, cron: '0 0 1 1 *' }] });
      app.until(next);
      assert.deepEqual(app.runs().map((run) => run.createdAt), [...ran, next]);
    });
  }
}

test('a run counts for its time after a restart with a clock that is years behind', async (t) => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const before = open(t, { file });
  before.until(MONDAY);
  await before.end();
  before.close();
  const { until, jump, runs, clock } = open(t, { file, at: '2020-01-01T00:00:00.000Z' });
  until('2020-01-01T00:00:05.000Z');
  jump('2027-01-04T09:00:25.000Z');
  until('2027-01-04T12:00:00.000Z');
  assert.deepEqual([runs().length, clock.state('reel').skipped], [1, { at: MONDAY, reason: RAN }]);
  until(TUESDAY);
  assert.equal(runs().length, 2);
});

for (const restarted of [false, true]) {
  test(`a run that a clock a week ahead has started counts for that time, and no other is lost: ${restarted ? 'restarted' : 'not restarted'}`, async (t) => {
    const file = path.join(await tempDir(), 'pipeotter.db');
    let app = open(t, { file, at: '2027-01-11T08:59:50.000Z' });
    app.until('2027-01-11T09:00:00.000Z');
    await app.end();
    if (restarted) {
      app.close();
      app = open(t, { file, at: '2027-01-04T10:00:00.000Z' });
    } else {
      app.jump('2027-01-04T10:00:00.000Z');
    }
    for (const day of ['05', '06', '07', '08', '09', '10']) {
      app.until(`2027-01-${day}T09:00:00.000Z`);
      assert.equal(app.runs().at(-1).createdAt, `2027-01-${day}T09:00:00.000Z`);
      await app.end();
    }
    app.until('2027-01-11T12:00:00.000Z');
    assert.deepEqual([app.runs().length, app.clock.state('reel').skipped], [7, { at: '2027-01-11T09:00:00.000Z', reason: RAN }]);
    app.until('2027-01-12T09:00:00.000Z');
    assert.deepEqual([app.runs().length, app.clock.state('reel').skipped], [8, null]);
  });
}

test('a schedule for every minute loses none when each look at the clock is 30 seconds late', async (t) => {
  const { until, runs, end, logged } = open(t, { schedule: [{ ...daily, cron: '* * * * *' }], at: '2027-01-04T08:00:30.000Z', late: 30_000 });
  for (let minute = 1; minute < 60; minute += 1) {
    const time = `2027-01-04T08:${String(minute).padStart(2, '0')}`;
    until(`${time}:59.000Z`);
    assert.equal(runs().at(-1)?.createdAt, `${time}:30.000Z`);
    await end();
  }
  assert.deepEqual(logged, []);
});

test('a time that comes just after the clock was set back is not missed', (t) => {
  const { until, jump, starts, logged } = watch(t, '2027-01-04T09:30:00.000Z', '0 9 * * *', 'UTC');
  until('2027-01-04T09:30:05.000Z');
  jump('2027-01-04T08:59:50.000Z');
  until('2027-01-04T12:00:00.000Z');
  assert.deepEqual([starts, logged], [['2027-01-04T09:00:15.000Z'], []]);
});

test('opened in the second of two equal hours, the next time is the one of the day after', (t) => {
  liveIn(t, 'Europe/Berlin');
  const { until, starts, logged, next } = watch(t, '2027-10-31T01:05:00.000Z', '30 2 * * *');
  assert.equal(next(), '2027-11-01T01:30:00.000Z');
  until('2027-11-01T12:00:00.000Z');
  assert.deepEqual([starts, logged], [['2027-11-01T01:30:00.000Z'], []]);
});

test('after days of sleep the time that is now still starts its run', (t) => {
  for (const [wakes, at] of [['2027-01-04T08:59:40.000Z', MONDAY], ['2027-01-04T09:00:05.000Z', '2027-01-04T09:00:10.000Z']]) {
    const { until, jump, starts, logged } = watch(t, '2027-01-01T18:00:10.000Z', '0 9 * * *', 'UTC');
    until('2027-01-01T18:00:35.000Z');
    jump(wakes);
    until('2027-01-04T12:00:00.000Z');
    // Awake at 08:59:40, it first sees that Sunday was missed.
    assert.deepEqual(starts.length, 1, wakes);
    assert.ok(Math.abs(Date.parse(starts[0]) - Date.parse(at)) <= 30_000, starts[0]);
    assert.ok(logged.every(([due, reason]) => due === '2027-01-03T09:00:00.000Z' && reason === LATE), JSON.stringify(logged));
  }
});

test('a time that the computer slept through is missed, not late', (t) => {
  const { until, jump, clock, runs } = open(t);
  until('2027-01-04T08:59:00.000Z');
  jump('2027-01-04T11:20:00.000Z');
  until('2027-01-04T11:21:00.000Z');
  assert.equal(runs().length, 0);
  assert.deepEqual(clock.state('reel'), { next: TUESDAY, paused: false, skipped: { at: MONDAY, reason: LATE } });
  until(TUESDAY);
  assert.deepEqual([runs().length, clock.state('reel').skipped], [1, null]);
});

test('a start that is less than a minute late still counts', (t) => {
  const { until, jump, starts } = watch(t, '2027-01-04T08:00:00.000Z', '0 9 * * *', 'UTC');
  until('2027-01-04T08:59:00.000Z');
  jump('2027-01-04T09:00:20.000Z');
  until('2027-01-04T09:01:00.000Z');
  assert.equal(starts.length, 1);
});

test('a long sleep of a schedule for every minute is looked through quickly', (t) => {
  const { until, jump, starts, logged } = watch(t, '2026-01-01T00:00:10.000Z', '* * * * *', 'Europe/Berlin');
  jump('2027-01-04T09:00:10.000Z');
  const began = performance.now();
  until('2027-01-04T09:00:50.000Z');
  assert.ok(performance.now() - began < 1000);
  assert.deepEqual([starts.length, logged], [1, []]);
});

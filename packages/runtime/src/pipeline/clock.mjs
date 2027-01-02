import { Cron } from 'croner';

const MINUTE = 60_000;
/** A start that is later than this is a missed time: nobody expects it any more. */
const LATE_MS = MINUTE;
/** How long to wait at most before looking at the time again, as it can jump while a timer waits. */
const LOOK_MS = 30_000;
/** A time that is further ahead than this was taken from a wrong clock. */
const AHEAD_MS = 24 * 60 * MINUTE;

/**
 * What a clock knows of the time. Tests give their own.
 * @typedef {{ now: () => number, setTimeout: (run: () => void, ms: number) => any, clearTimeout: (timer: any) => void }} Time
 */

/** @type {Time} */
const REAL_TIME = { now: () => Date.now(), setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (timer) => clearTimeout(timer) };

/**
 * The first time of a cron after this one. Of two equal local times, when
 * summer time ends, it knows only one.
 * @param {Cron} cron
 * @param {number} after
 * @returns {number | null} Null if it never comes.
 */
export function nextTime(cron, after) {
  try {
    // In the hour that comes twice, croner can answer with a time of the first one. It is past it a little later.
    for (let from = after; from < after + 24 * 60 * MINUTE; from += MINUTE) {
      const next = cron.nextRun(new Date(from))?.getTime();
      if (next === undefined) return null;
      if (next > after) return next;
    }
  } catch {
    // It looks for some days that never come until the stack is full.
  }
  return null;
}

/**
 * The newest time of a cron that is not after `now`, from `due` on.
 * @param {Cron} cron
 * @param {number} due Itself a time of the cron, and not after `now`.
 * @param {number} now
 */
function newestTime(cron, due, now) {
  let newest = due;
  // Backwards in growing steps, as there can be very many times since `due`.
  for (let back = LATE_MS; now - back > due; back *= 2) {
    const found = nextTime(cron, now - back);
    if (found === null || found > now) continue;
    newest = found;
    break;
  }
  for (;;) {
    const next = nextTime(cron, newest);
    if (next === null || next > now) return newest;
    newest = next;
  }
}

/**
 * @param {number} due
 * @param {number} now
 */
const isLate = (due, now) => now - due > LATE_MS;

/**
 * Calls back at the times of a cron. After a sleep, or when the clock was set
 * forward, only for the newest of the times that have passed.
 * @param {Cron} cron Used only to work out times.
 * @param {(due: number) => void} onTime
 * @param {() => void} onSetBack Called when the clock was set back, before the time is looked at.
 * @param {Time} time
 */
function createTimer(cron, onTime, onSetBack, time) {
  let seen = time.now();
  /** The last time that was not too late. It never comes twice. */
  let handled = -Infinity;
  let due = nextTime(cron, seen);
  /** @type {any} */
  let timer;
  let stopped = false;
  wait();

  function wait() {
    if (due !== null && !stopped) timer = time.setTimeout(look, Math.min(Math.max(due - time.now(), 0), LOOK_MS));
  }

  function look() {
    if (stopped) return;
    const now = time.now();
    if (now < seen && due !== null) {
      // The clock was set back, so another time may come before `due`, or have come since then.
      if (handled > now + AHEAD_MS) handled = -Infinity;
      onSetBack();
      due = Math.min(due, nextTime(cron, Math.max(now - LATE_MS, handled)) ?? due);
    }
    seen = now;
    if (due === null || due > now) {
      wait();
      return;
    }
    const passed = newestTime(cron, due, now);
    if (!isLate(passed, now)) handled = passed;
    due = nextTime(cron, passed);
    wait();
    onTime(passed);
  }

  return {
    due: () => due,
    stop() {
      stopped = true;
      time.clearTimeout(timer);
    },
  };
}

/**
 * Nobody would catch an error inside a timer, and it would end the process.
 * @param {() => void} act
 */
function quietly(act) {
  try {
    act();
  } catch {
    // The times after it matter more than what was to be told.
  }
}

/**
 * @typedef {Object} ScheduleState
 * @property {string | null} next When the next run starts. Null while the schedule is paused or rests.
 * @property {boolean} paused
 * @property {{ at: string, reason: string } | null} skipped The last time that started no run, if none has started since.
 */

/**
 * Starts the runs of pipelines with a `schedule` at their times. Times that
 * pass while it is off, or while the computer sleeps, are not made up.
 *
 * @param {object} options
 * @param {Pick<import('./load.mjs').Project, 'pipelines' | 'resting'>} options.project Read anew each time, as it changes in place.
 * @param {Pick<ReturnType<typeof import('./runner.mjs').createPipelineRunner>, 'submit'>} options.runner
 * @param {import('./store.mjs').PipelineStore} options.store
 * @param {() => void} options.onChange Called when the state of a schedule is another one.
 * @param {import('../store/runs.mjs').Logger} [options.log]
 * @param {Time} [options.time]
 */
export function createProjectClock({ project, runner, store, onChange, log, time = REAL_TIME }) {
  const paused = new Set(store.pausedSchedules());
  /** @type {Map<string, { times: string, all: ReturnType<typeof createTimer>[] }>} By pipeline; only those that are on. */
  const timers = new Map();
  /** @type {Map<string, { at: string, reason: string }>} */
  const skipped = new Map();
  /** @type {Map<string, number>} The time for which each pipeline last started a run. */
  const started = new Map();
  /** @type {Map<string, number>} When each pipeline last started a run, if a wrong clock said so. */
  const wrong = new Map();
  let stopped = false;

  /**
   * Whether the store has a run for this time, as what the timers know ends with a restart.
   * @param {string} name
   * @param {number} due
   */
  function hasRun(name, due) {
    const last = store.lastScheduledAt(name);
    return last !== null && last >= due && !isLate(due, last) && last !== wrong.get(name);
  }

  /**
   * Let a run that is far ahead keep no time from starting one: its time is still to come.
   * @param {string} name
   */
  function forgetAhead(name) {
    const limit = time.now() + AHEAD_MS;
    const last = store.lastScheduledAt(name);
    if (last !== null && last > limit) wrong.set(name, last);
    if ((started.get(name) ?? -Infinity) > limit) started.delete(name);
  }

  /**
   * @param {string} name
   * @param {number} due
   * @returns {string | null} Why no run may start now.
   */
  function obstacle(name, due) {
    if (isLate(due, time.now())) return 'the computer was asleep or too busy';
    if (started.get(name) === due) return 'another time in the same minute started a run';
    if (hasRun(name, due)) return 'a run was already started for this time';
    return store.scheduledRunOpen(name) ? 'the last scheduled run was not finished' : null;
  }

  /**
   * Never throws, as nobody would catch it.
   * @param {string} name
   * @param {number} due
   * @param {Record<string, string>} input
   */
  function startRun(name, due, input) {
    /** @type {string | null} */
    let reason;
    try {
      reason = obstacle(name, due);
      if (reason === null) {
        const pipeline = /** @type {import('./load.mjs').Pipeline} */ (project.pipelines.get(name));
        runner.submit(pipeline, input, { startedBy: 'schedule' });
        started.set(name, due);
        skipped.delete(name);
      }
    } catch (err) {
      reason = `the run could not start: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason !== null) {
      const at = new Date(due).toISOString();
      const fields = { pipeline: name, due: at, reason };
      skipped.set(name, { at, reason });
      quietly(() => log?.warn?.('no scheduled run started', fields));
    }
    quietly(onChange);
  }

  /** @param {string} name */
  function turnOff(name) {
    for (const timer of timers.get(name)?.all ?? []) timer.stop();
    timers.delete(name);
  }

  /**
   * Bring the timers of one pipeline in step. Those of the same times go on.
   * @param {string} name
   */
  function set(name) {
    const schedule = project.pipelines.get(name)?.schedule ?? [];
    if (stopped || schedule.length === 0 || paused.has(name) || project.resting.has(name)) {
      turnOff(name);
      return;
    }
    const times = JSON.stringify(schedule);
    if (timers.get(name)?.times === times) return;
    turnOff(name);
    quietly(() => forgetAhead(name));
    const own = {
      times,
      all: schedule.map(({ cron, timezone, input }) =>
        createTimer(new Cron(cron, { timezone, paused: true }), (due) => {
          if (timers.get(name) === own) startRun(name, due, input);
        }, () => quietly(() => forgetAhead(name)), time)),
    };
    timers.set(name, own);
  }

  return {
    /** Take in the pipelines as they are now. */
    update() {
      for (const name of new Set([...timers.keys(), ...project.pipelines.keys()])) set(name);
    },

    /**
     * @param {string} name
     * @returns {ScheduleState}
     */
    state(name) {
      const times = (timers.get(name)?.all ?? []).flatMap((timer) => timer.due() ?? []);
      return {
        next: times.length > 0 ? new Date(Math.min(...times)).toISOString() : null,
        paused: paused.has(name),
        skipped: skipped.get(name) ?? null,
      };
    },

    /** @param {string} name */
    pause(name) {
      store.pauseSchedule(name, true);
      paused.add(name);
      set(name);
      onChange();
    },

    /** @param {string} name */
    resume(name) {
      store.pauseSchedule(name, false);
      paused.delete(name);
      set(name);
      onChange();
    },

    /** End all timers, for good. */
    stop() {
      stopped = true;
      for (const name of [...timers.keys()]) turnOff(name);
    },
  };
}

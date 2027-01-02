import { Cron as DefaultCron } from 'croner';

/** A start that is later than this is a missed time: nobody expects it any more. */
const LATE_MS = 60_000;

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
 * @param {typeof DefaultCron} [options.Cron]
 */
export function createProjectClock({ project, runner, store, onChange, log, Cron = DefaultCron }) {
  const paused = new Set(store.pausedSchedules());
  /** @type {Map<string, { times: string, crons: InstanceType<typeof DefaultCron>[] }>} By pipeline; only those that are on. */
  const timers = new Map();
  /** @type {Map<string, { at: string, reason: string }>} */
  const skipped = new Map();
  /** @type {Map<string, number>} The time for which each pipeline last started a run. */
  const started = new Map();
  let stopped = false;

  /**
   * @param {string} name
   * @param {Date} due
   * @returns {string | null} Why no run may start now.
   */
  function obstacle(name, due) {
    // Timers stand still while the computer sleeps, and fire after it.
    if (Date.now() - due.getTime() > LATE_MS) return 'the computer was asleep or too busy';
    if (started.get(name) === due.getTime()) return 'another time in the same minute started a run';
    return store.scheduledRunOpen(name) ? 'the last scheduled run was not finished' : null;
  }

  /**
   * Never throws, as nobody would catch it.
   * @param {string} name
   * @param {Date} due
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
        started.set(name, due.getTime());
        skipped.delete(name);
      }
    } catch (err) {
      reason = `the run could not start: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason !== null) {
      skipped.set(name, { at: due.toISOString(), reason });
      log?.warn?.('no scheduled run started', { pipeline: name, due: due.toISOString(), reason });
    }
    onChange();
  }

  /** @param {string} name */
  function turnOff(name) {
    for (const cron of timers.get(name)?.crons ?? []) cron.stop();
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
    const own = {
      times,
      crons: schedule.map(({ cron, timezone, input }) => {
        const job = new Cron(cron, { timezone }, () => {
          const now = due;
          due = job.nextRun();
          if (now && timers.get(name) === own) startRun(name, now, input);
        });
        // Kept, because a timer does not say for which time it fires.
        let due = job.nextRun();
        return job;
      }),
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
      const times = (timers.get(name)?.crons ?? []).flatMap((cron) => cron.nextRun()?.getTime() ?? []);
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

import { Cron as DefaultCron } from 'croner';
import { QueueFullError } from '../errors.mjs';

/**
 * @typedef {object} ClockJob
 * @property {string} name
 * @property {string} workflow
 * @property {string} cron
 * @property {Record<string, unknown>} input
 * @property {string[] | 'all'} preapprove Tools this schedule's runs may use without waiting for sign-off.
 */

/**
 * @typedef {object} Clock
 * @property {() => void} start
 * @property {() => void} stop
 * @property {() => Array<{ name: string, workflow: string, cron: string }>} list
 */

/**
 * @param {object} opts
 * @param {{ workflows: Map<string, { meta?: { name?: string, trigger?: { schedule?: string | null } } }> }} opts.agent
 * @param {Array<{ name: string, workflow: string, cron: string, input?: Record<string, unknown>, preapprove?: string[] | 'all' }>} opts.schedules
 * @param {(req: { kind: 'workflow', name: string, input: Record<string, unknown>, source: 'schedule', schedule: string }) => void} opts.submit
 *   Called on each tick; `schedule` is the job name (the workflow name for workflow-level schedules).
 * @param {typeof DefaultCron} [opts.Cron]
 * @param {{ warn: (msg: string, fields?: Record<string, unknown>) => void }} [opts.log]
 * @returns {Clock}
 */
export function createClock({
  agent,
  schedules,
  submit,
  Cron = DefaultCron,
  log = { warn: () => {} },
}) {
  /** @type {ClockJob[]} */
  const jobs = [];

  for (const [wname, workflow] of agent.workflows) {
    const schedule = workflow.meta?.trigger?.schedule;
    if (schedule == null || schedule === '') continue;
    jobs.push({
      name: wname,
      workflow: wname,
      cron: schedule,
      input: {},
      preapprove: [],
    });
  }

  for (const entry of schedules ?? []) {
    jobs.push({
      name: entry.name,
      workflow: entry.workflow,
      cron: entry.cron,
      input: entry.input ?? {},
      preapprove: entry.preapprove ?? [],
    });
  }

  /** @type {InstanceType<typeof DefaultCron>[]} */
  let crons = [];
  let started = false;

  /**
   * @param {ClockJob} job
   */
  function onTick(job) {
    try {
      submit({
        kind: 'workflow',
        name: job.workflow,
        input: job.input,
        source: 'schedule',
        schedule: job.name,
      });
    } catch (err) {
      if (err instanceof QueueFullError) {
        log.warn('clock submit rejected: queue full', {
          name: job.name,
          workflow: job.workflow,
        });
        return;
      }
      throw err;
    }
  }

  return {
    list() {
      return jobs.map(({ name, workflow, cron }) => ({ name, workflow, cron }));
    },

    start() {
      if (started) return;
      started = true;
      crons = jobs.map(
        (job) => new Cron(job.cron, () => {
          onTick(job);
        }),
      );
    },

    stop() {
      for (const cron of crons) {
        cron.stop();
      }
      crons = [];
      started = false;
    },
  };
}
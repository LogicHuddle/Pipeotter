import path from 'node:path';
import express from 'express';
import { AgentInvalid } from '../errors.mjs';
import { createGuard } from '../http/guard.mjs';
import { createPulse } from '../http/pulse.mjs';
import { sendError } from '../http/server.mjs';
import { createLogger } from '../log.mjs';
import { boundAddress, closeServer, listen, resolveDrivers, start } from '../start.mjs';
import { createBrains } from '../brains/registry.mjs';
import { loadAgent } from '../loader/index.mjs';
import { createProjectClock } from './clock.mjs';
import { createDrafter } from './draft.mjs';
import { createLiveProject } from './live.mjs';
import { loadProject } from './load.mjs';
import { lockProject } from './lock.mjs';
import { allowedTools, createPipelineRunner } from './runner.mjs';
import { createProjectServer } from './server.mjs';
import { openPipelineStore } from './store.mjs';

/** How many steps may wait in line for one agent, unless the agent says so itself. */
const MAX_QUEUE = 10_000;

/**
 * Boot a project in one process: every agent, the pipeline runner and one HTTP
 * server. All history is kept under `<project>/data/`. Only one process at a time
 * may have a project open. The port is taken before anything starts, and requests
 * get 503 until everything has.
 *
 * @param {object} [options]
 * @param {string} [options.dir]
 * @param {{ host?: string, port?: number }} [options.config]
 * @param {unknown[]} [options.drivers]
 * @param {boolean} [options.listen]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.requireIdle] Refuse a project with unfinished pipeline
 *   runs, which would otherwise be taken up again.
 * @param {boolean} [options.schedules] False starts no run by itself, whatever the pipelines say.
 * @param {typeof import('croner').Cron} [options.Cron] Cron class for the schedules; tests pass a fake to fire times by hand.
 * @returns {Promise<{ url: string | null, app: import('express').Express, project: import('./load.mjs').Project, runner: ReturnType<typeof createPipelineRunner>, reload: () => Promise<void>, stop: () => Promise<void> }>}
 */
export async function startProject({
  dir = process.cwd(),
  config: override = {},
  drivers,
  listen: shouldListen = true,
  env = process.env,
  requireIdle = false,
  schedules = true,
  Cron,
} = {}) {
  const project = await loadProject(dir, { env });
  if (project.problems.length > 0) throw new AgentInvalid(project.problems);
  const host = env.PIPEOTTER_HOST || override.host || project.config.host;
  const port = override.port ?? project.config.port;
  const driverList = await resolveDrivers(drivers, env);
  const data = path.join(project.dir, 'data');

  /** @type {ReturnType<typeof lockProject> | null} */
  let unlock = null;
  /** @type {Map<string, Awaited<ReturnType<typeof start>>>} */
  const agents = new Map();
  /** @type {ReturnType<typeof openPipelineStore> | null} */
  let store = null;
  /** @type {ReturnType<typeof createPipelineRunner> | null} */
  let runner = null;
  /** @type {ReturnType<typeof createProjectClock> | null} */
  let clock = null;
  /** @type {ReturnType<typeof createLiveProject> | null} */
  let live = null;
  /** @type {ReturnType<typeof createDrafter> | null} */
  let drafter = null;
  /** @type {import('node:http').Server | null} */
  let server = null;

  /** Attempt every close, then report the first that failed. */
  async function shutDown() {
    const closers = [
      () => clock?.stop(),
      () => drafter?.stop(),
      () => live?.close(),
      () => server && closeServer(server),
      () => runner?.stop(),
      ...[...agents.values()].map((agent) => agent.stop),
      () => store?.close(),
      () => unlock?.(),
    ];
    /** @type {{ err: unknown } | undefined} */
    let failed;
    for (const close of closers) {
      try {
        await close();
      } catch (err) {
        failed ??= { err };
      }
    }
    if (failed) throw failed.err;
  }

  /** @type {Promise<void> | undefined} */
  let stopping;
  const stop = () => (stopping ??= shutDown());

  const app = express();
  app.disable('x-powered-by');
  // Before the 503 too, so that no answer at all goes to another website.
  app.use(createGuard({ host, address: () => boundAddress(server), env }));
  let ready = false;
  app.use((_req, res, next) => {
    if (ready) next();
    else sendError(res, 503, 'starting', 'the project is still starting');
  });

  try {
    // A second process would take up the first one's runs and do their work again.
    unlock = lockProject(path.join(data, 'lock.db'));
    // Before any agent, so that a port that is taken starts no agent and no work.
    if (shouldListen) server = await listen(app, port, host);
    const pipelineStore = openPipelineStore(path.join(data, 'pipeotter.db'));
    store = pipelineStore;
    if (requireIdle && store.unfinished().length > 0) {
      throw Object.assign(
        new Error('an earlier run is not finished. Open it with: pipeotter start'),
        { code: 'unfinished_run' },
      );
    }

    /** @param {string} name */
    const startAgent = async (name) => {
      const home = path.join(data, 'agents', name);
      const dir = path.join(project.dir, 'agents', name);
      // As the file says it, before the defaults: only then is it the agent's own choice.
      const { rawConfig } = await loadAgent(dir);
      const own = /** @type {{ concurrency?: number, maxQueue?: number } | undefined} */ (rawConfig.runs);
      const agent = await start({
        dir,
        drivers: driverList,
        config: {
          // Both: a loaded agent config already names a database inside the agent folder.
          benchDir: path.join(home, 'bench'),
          storePath: path.join(home, 'pipeotter.db'),
          runs: {
            // So that runs of the pipeline do not wait for each other at an agent.
            ...(own?.concurrency === undefined && { concurrency: Math.max(2, project.config.maxActive) }),
            // A step that cannot get in line fails, so there is room for every run.
            ...(own?.maxQueue === undefined && { maxQueue: MAX_QUEUE }),
          },
        },
        listen: false,
        env,
        allowed: (runId) => allowedTools(pipelineStore, name, runId),
      });
      agents.set(name, agent);
      runner?.follow(agent);
    };
    for (const name of project.agents.keys()) await startAgent(name);
    const log = createLogger();
    runner = createPipelineRunner({ agents, store, log, maxActive: project.config.maxActive });

    // The page loads a run itself, so there is nothing to replay on connect.
    const pulse = createPulse({ events: /** @type {*} */ ({ list: () => [] }) });
    runner.on('update', (run) => pulse.send({ type: 'pipeline', runId: run.id, run }));
    runner.on('event', (event) => pulse.send({ type: 'step', ...event }));

    const tellPage = () => pulse.send({ type: 'project' });
    const projectClock = createProjectClock({ project, runner, store, onChange: tellPage, log, Cron });
    clock = projectClock;
    const onChange = () => {
      projectClock.update();
      tellPage();
    };
    live = createLiveProject({ project, agents, startAgent, env, onChange });
    drafter = createDrafter({ project, brains: createBrains({ drivers: /** @type {*} */ (driverList), log }), check: live.checkDraft, cwd: data });
    app.use(createProjectServer({ project, live, drafter, agents, runner, clock: projectClock, pulse, log }));
    ready = true;
    runner.resume();
    // After it, so that the runs from before are in line first.
    if (schedules) projectClock.update();
    else projectClock.stop();

    const address = server?.address();
    const url = address && typeof address === 'object' ? `http://${host}:${address.port}` : null;
    return { url, app, project, runner, reload: live.reload, stop };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

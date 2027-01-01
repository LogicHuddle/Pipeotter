import path from 'node:path';
import { AgentInvalid } from '../errors.mjs';
import { createPulse } from '../http/pulse.mjs';
import { createLogger } from '../log.mjs';
import { closeServer, listen, resolveDrivers, start } from '../start.mjs';
import { loadProject } from './load.mjs';
import { createPipelineRunner } from './runner.mjs';
import { createProjectServer } from './server.mjs';
import { openPipelineStore } from './store.mjs';

/**
 * Boot a project in one process: every agent, the pipeline runner and one HTTP
 * server. All history is kept under `<project>/data/`.
 *
 * @param {object} [options]
 * @param {string} [options.dir]
 * @param {{ host?: string, port?: number }} [options.config]
 * @param {unknown[]} [options.drivers]
 * @param {boolean} [options.listen]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<{ url: string | null, app: import('express').Express, project: import('./load.mjs').Project, runner: ReturnType<typeof createPipelineRunner>, stop: () => Promise<void> }>}
 */
export async function startProject({
  dir = process.cwd(),
  config: override = {},
  drivers,
  listen: shouldListen = true,
  env = process.env,
} = {}) {
  const project = await loadProject(dir);
  if (project.problems.length > 0) throw new AgentInvalid(project.problems);
  const host = env.PIPEOTTER_HOST || override.host || project.config.host;
  const port = override.port ?? project.config.port;
  const driverList = await resolveDrivers(drivers, env);
  const data = path.join(project.dir, 'data');

  /** @type {Map<string, Awaited<ReturnType<typeof start>>>} */
  const agents = new Map();
  /** @type {ReturnType<typeof openPipelineStore> | null} */
  let store = null;
  /** @type {ReturnType<typeof createPipelineRunner> | null} */
  let runner = null;
  /** @type {import('node:http').Server | null} */
  let server = null;

  async function shutDown() {
    if (server) await closeServer(server);
    runner?.stop();
    for (const agent of agents.values()) await agent.stop();
    store?.close();
  }

  /** @type {Promise<void> | undefined} */
  let stopping;
  const stop = () => (stopping ??= shutDown());

  try {
    for (const name of project.agents.keys()) {
      const home = path.join(data, 'agents', name);
      agents.set(
        name,
        await start({
          dir: path.join(project.dir, 'agents', name),
          drivers: driverList,
          // Both: a loaded agent config already names a database inside the agent folder.
          config: { benchDir: path.join(home, 'bench'), storePath: path.join(home, 'pipeotter.db') },
          listen: false,
          env,
        }),
      );
    }
    store = openPipelineStore(path.join(data, 'pipeotter.db'));
    // The runner follows the agents it is given here, so the map has to be full.
    runner = createPipelineRunner({ agents, store, log: createLogger() });

    // The page loads a run itself, so there is nothing to replay on connect.
    const pulse = createPulse({ events: /** @type {*} */ ({ list: () => [] }) });
    runner.on('update', (run) => pulse.send({ type: 'pipeline', runId: run.id, run }));
    runner.on('event', (event) => pulse.send({ type: 'step', ...event }));

    const app = createProjectServer({ project, agents, runner, pulse });
    if (shouldListen) server = await listen(app, port, host);
    runner.resume();

    const address = server?.address();
    const url = address && typeof address === 'object' ? `http://${host}:${address.port}` : null;
    return { url, app, project, runner, stop };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

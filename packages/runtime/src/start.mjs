import fs from 'node:fs/promises';
import path from 'node:path';
import { createBench } from './bench/local.mjs';
import { createBrains } from './brains/registry.mjs';
import { resolveConfig } from './config.mjs';
import { createClock } from './core/clock.mjs';
import { createExecutor } from './core/execute.mjs';
import { createRecall } from './core/recall.mjs';
import { AgentInvalid } from './errors.mjs';
import { mountMcp } from './http/mcp.mjs';
import { createGuard } from './http/guard.mjs';
import { createPulse } from './http/pulse.mjs';
import { createServer } from './http/server.mjs';
import { loadAgent } from './loader/index.mjs';
import { validateAgent } from './loader/validate.mjs';
import { createLogger } from './log.mjs';
import { openStore } from './store/db.mjs';
import { createEventLog } from './store/events.mjs';
import { createRuns } from './store/runs.mjs';

const SWEEP_MS = 6 * 60 * 60 * 1000;
const BRAIN_PACKAGE = '@pipeotter/brain-claude-code';

/** @typedef {Record<string, unknown>} PlainObject */

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {unknown}
 */
function deepMerge(a, b) {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) {
    return b;
  }
  if (a === null || typeof a !== 'object' || Array.isArray(a)) {
    return structuredClone(/** @type {PlainObject} */ (b));
  }
  /** @type {PlainObject} */
  const out = { .../** @type {PlainObject} */ (a) };
  for (const key of Object.keys(/** @type {PlainObject} */ (b))) {
    const bv = /** @type {PlainObject} */ (b)[key];
    const av = out[key];
    if (bv !== null && typeof bv === 'object' && !Array.isArray(bv)) {
      out[key] = deepMerge(av, bv);
    } else {
      out[key] = bv;
    }
  }
  return out;
}

/**
 * @param {unknown} err
 * @param {string} specifier
 */
function missingPackage(err, specifier) {
  const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
  if (code !== 'ERR_MODULE_NOT_FOUND') return false;
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(specifier);
}

/**
 * @param {unknown[] | undefined} drivers
 * @param {NodeJS.ProcessEnv} env
 */
export async function resolveDrivers(drivers, env) {
  if (drivers !== undefined) return drivers;
  if (env.PIPEOTTER_MOCK_BRAIN) {
    const raw = await fs.readFile(env.PIPEOTTER_MOCK_BRAIN, 'utf8');
    const script = JSON.parse(raw);
    const testing = await import('@pipeotter/testing');
    return [testing.mockBrain(script)];
  }
  try {
    const brain = await import(BRAIN_PACKAGE);
    return [brain.createClaudeCodeBrain()];
  } catch (err) {
    if (missingPackage(err, BRAIN_PACKAGE)) {
      throw new AgentInvalid([
        `brain driver package ${BRAIN_PACKAGE} is not installed`,
      ]);
    }
    throw err;
  }
}

/**
 * Listen, or reject when that fails.
 * @param {import('express').Express} app
 * @param {number} port
 * @param {string} host
 * @returns {Promise<import('node:http').Server>}
 */
export function listen(app, port, host) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
  });
}

/**
 * @param {import('node:http').Server | null} server
 * @returns {string | undefined} The address it listens on.
 */
export function boundAddress(server) {
  const bound = server?.address();
  return bound && typeof bound === 'object' ? bound.address : undefined;
}

/**
 * @param {import('node:http').Server} server
 */
export function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err && /** @type {NodeJS.ErrnoException} */ (err).code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(err);
      } else {
        resolve();
      }
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

/**
 * Boot an agent: load and validate the folder, then wire the store, bench,
 * brains, runs, clock, pulse, and HTTP server.
 *
 * @param {object} [options]
 * @param {string} [options.dir]
 * @param {PlainObject} [options.config]
 * @param {unknown[]} [options.drivers]
 * @param {boolean} [options.listen]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {typeof import('croner').Cron} [options.Cron] Cron class for the clock; tests pass a fake to fire ticks by hand.
 * @param {(runId: string) => string[]} [options.allowed] The tools that a run with `source: 'pipeline'` may use without asking.
 * @returns {Promise<{ url: string | null, app: import('express').Express, runs: import('./store/runs.mjs').Runs, agent: import('./loader/index.mjs').Agent, events: import('./store/events.mjs').EventLog, benchRoot: string, stop: () => Promise<void> }>}
 */
export async function start({
  dir = process.cwd(),
  config: override = {},
  drivers,
  listen: shouldListen = true,
  env = process.env,
  Cron,
  allowed,
} = {}) {
  const agent = await loadAgent(dir);
  const config = /** @type {PlainObject} */ (
    resolveConfig(/** @type {PlainObject} */ (deepMerge(agent.config, override)), env)
  );
  // Validate against the merged config so override schedules are checked too.
  const validation = validateAgent({ ...agent, config });
  if (!validation.ok) {
    throw new AgentInvalid(validation.problems);
  }
  config.benchDir = path.resolve(dir, String(config.benchDir));
  config.storePath = path.resolve(dir, String(config.storePath));

  const driverList = await resolveDrivers(drivers, env);
  const log = createLogger();
  for (const warning of validation.warnings) log.warn(warning);
  const store = openStore(String(config.storePath));

  /** @type {import('node:http').Server | null} */
  let server = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let sweepTimer = null;
  /** @type {ReturnType<typeof createClock>} */
  let clock;
  /** @type {import('./store/runs.mjs').Runs | undefined} */
  let runs;

  try {
    const bench = createBench({ root: String(config.benchDir) });
    const brains = createBrains({
      drivers: driverList,
      retries: /** @type {number} */ (/** @type {PlainObject} */ (config.brains).retries),
      backoffMs: /** @type {number} */ (/** @type {PlainObject} */ (config.brains).backoffMs),
      log,
    });
    const recall = createRecall(store);
    const events = createEventLog(store);
    const execute = createExecutor({
      agent,
      config,
      brains,
      bench,
      store,
      recall,
      events,
      log,
      allowed,
    });
    const runsConfig = /** @type {{ concurrency: number, maxQueue: number }} */ (config.runs);
    runs = createRuns({
      store,
      concurrency: runsConfig.concurrency,
      maxQueue: runsConfig.maxQueue,
      execute,
      log,
    });
    clock = createClock({
      agent,
      schedules: /** @type {Array<{ name: string, workflow: string, cron: string, input?: Record<string, unknown>, preapprove?: string[] | 'all' }>} */ (
        config.schedules ?? []
      ),
      submit: (req) => {
        runs.submit(req);
      },
      ...(Cron ? { Cron } : {}),
      log,
    });
    clock.start();

    const pulse = createPulse({ events });
    runs.on('update', (run) => {
      pulse.send({
        type: 'run',
        runId: run.id,
        chatId: run.chatId,
        status: run.status,
        waiting: run.waiting,
        error: run.error,
      });
    });
    runs.on('emit', (event) => {
      pulse.send(event);
    });
    runs.resumeAll();

    const guard = createGuard({ host: String(config.host), address: () => boundAddress(server), env });
    const app = createServer({ agent, runs, pulse, recall, benchRoot: String(config.benchDir), guard });
    mountMcp(app, { agent, runs });
    if (shouldListen) {
      server = await listen(
        app,
        /** @type {number} */ (config.port),
        /** @type {string} */ (config.host),
      );
    }

    const keepDays = /** @type {{ keepDays: number }} */ (config.bench).keepDays;
    const sweep = () => {
      bench.sweep({ keepDays }).catch((err) => {
        log.warn('bench sweep failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      });
    };
    sweep();
    sweepTimer = setInterval(sweep, SWEEP_MS);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

    let stopped = false;
    /**
     * Close the HTTP server, clock, sweep timer, and store.
     */
    async function stop() {
      if (stopped) return;
      stopped = true;
      if (server) await closeServer(server);
      runs.stop();
      clock.stop();
      if (sweepTimer) clearInterval(sweepTimer);
      store.close();
    }

    /** @type {string | null} */
    let url = null;
    if (server) {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : config.port;
      url = `http://${config.host}:${port}`;
    }

    return { url, app, runs, agent, events, benchRoot: String(config.benchDir), stop };
  } catch (err) {
    if (sweepTimer) clearInterval(sweepTimer);
    runs?.stop();
    clock?.stop();
    if (server) {
      await closeServer(server).catch(() => {});
    }
    store.close();
    throw err;
  }
}

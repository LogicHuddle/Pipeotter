import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {object} TrialSpec
 * @property {string} name
 * @property {string} [request]
 * @property {string} [workflow]
 * @property {Record<string, unknown>} [input]
 * @property {(output: unknown, run: object) => unknown} expect
 * @property {number} [timeoutMs]
 */

/**
 * @param {TrialSpec} spec
 * @returns {TrialSpec}
 */
export function defineTrial(spec) {
  const hasRequest = spec.request !== undefined && spec.request !== null;
  const hasWorkflow = spec.workflow !== undefined && spec.workflow !== null;
  if (hasRequest === hasWorkflow) {
    throw new Error('trial must set exactly one of request or workflow');
  }
  if (typeof spec.expect !== 'function') {
    throw new Error('trial must set expect');
  }
  if (typeof spec.name !== 'string' || spec.name.length === 0) {
    throw new Error('trial must set name');
  }
  return {
    timeoutMs: 300_000,
    ...spec,
    timeoutMs: spec.timeoutMs ?? 300_000,
  };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorText(value) {
  if (value instanceof Error) return value.message;
  return String(value);
}

/**
 * @param {*} run
 * @returns {string | null}
 */
function waitingKind(run) {
  if (!run || typeof run !== 'object') return null;
  if (run.status !== 'waiting') return null;
  const kind = run.waiting?.kind;
  return typeof kind === 'string' ? kind : 'unknown';
}

/**
 * @param {import('@logichuddle/doot-runtime').Runs} runs
 * @param {string} runId
 * @param {number} timeoutMs
 * @returns {Promise<*>}
 */
function waitForRun(runs, runId, timeoutMs) {
  return new Promise((resolve, reject) => {
    /** @type {number} */
    let costUsd = 0;
    const started = Date.now();

    /**
     * @param {*} run
     */
    const finish = (run) => {
      cleanup();
      resolve({ run, costUsd });
    };

    const onUpdate = (run) => {
      if (settled) return;
      if (!run || run.id !== runId) return;
      const kind = waitingKind(run);
      if (kind) {
        cleanup();
        resolve({ run, costUsd, waiting: kind });
        return;
      }
      if (run.status === 'done' || run.status === 'failed' || run.status === 'paused') {
        finish(run);
      }
    };

    const onEmit = (event) => {
      if (settled) return;
      if (!event || typeof event !== 'object') return;
      if (event.runId !== runId) return;
      if (event.type === 'cost' && typeof event.costUsd === 'number') {
        costUsd = event.costUsd;
      }
    };

    const timer = setInterval(() => {
      if (settled) return;
      const current = runs.get(runId);
      const kind = waitingKind(current);
      if (kind) {
        cleanup();
        resolve({ run: current, costUsd, waiting: kind });
        return;
      }
      if (current && (current.status === 'done' || current.status === 'failed' || current.status === 'paused')) {
        finish(current);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        cleanup();
        reject(new Error(`trial timed out after ${timeoutMs}ms`));
      }
    }, 25);

    let settled = false;
    const cleanup = () => {
      settled = true;
      clearInterval(timer);
    };

    runs.on('update', onUpdate);
    runs.on('emit', onEmit);

    const existing = runs.get(runId);
    onUpdate(existing);
  });
}

/**
 * @param {TrialSpec} trial
 * @param {*} output
 * @param {*} run
 * @returns {{ ok: boolean, message: string }}
 */
function evaluateExpect(trial, output, run) {
  try {
    const result = trial.expect(output, run);
    if (result === true) return { ok: true, message: '' };
    if (result === false) return { ok: false, message: 'expectation returned false' };
    if (typeof result === 'string') return { ok: false, message: result };
    return { ok: false, message: 'expectation returned false' };
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
}

/**
 * @param {object} options
 * @param {string} options.dir
 * @param {typeof import('@logichuddle/doot-runtime').start} options.start
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<{ passed: number, failed: number, results: Array<{ name: string, ok: boolean, message: string, runId: string, costUsd: number }> }>}
 */
export async function runTrials({ dir, start: startFn, env = process.env }) {
  const trialsDir = path.join(dir, 'trials');
  /** @type {string[]} */
  let names;
  try {
    names = (await fs.readdir(trialsDir))
      .filter((name) => name.endsWith('.trial.mjs'))
      .sort();
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      names = [];
    } else {
      throw err;
    }
  }

  const mergedEnv = { ...process.env, ...env };

  /** @type {Array<{ name: string, ok: boolean, message: string, runId: string, costUsd: number }>} */
  const results = [];

  for (const file of names) {
    const mod = await import(pathToFileURL(path.join(trialsDir, file)).href);
    const trial = mod.default;
    if (!trial || typeof trial !== 'object') {
      results.push({
        name: file,
        ok: false,
        message: 'trial file must default-export defineTrial(...)',
        runId: '',
        costUsd: 0,
      });
      continue;
    }

    const started = await startFn({
      dir,
      listen: false,
      env: mergedEnv,
      config: { port: 0 },
    });

    /** @type {{ name: string, ok: boolean, message: string, runId: string, costUsd: number }} */
    let row = {
      name: trial.name,
      ok: false,
      message: 'trial did not run',
      runId: '',
      costUsd: 0,
    };
    try {
      const submit = trial.request != null
        ? { kind: 'auto', input: { text: String(trial.request) }, source: /** @type {const} */ ('api') }
        : {
            kind: 'workflow',
            name: String(trial.workflow),
            input: trial.input ?? {},
            source: /** @type {const} */ ('api'),
          };

      const { id } = started.runs.submit(submit);
      try {
        const waited = await waitForRun(started.runs, id, trial.timeoutMs ?? 300_000);
        if (waited.waiting) {
          row = {
            name: trial.name,
            ok: false,
            message: `run is waiting for ${waited.waiting}`,
            runId: id,
            costUsd: waited.costUsd ?? 0,
          };
        } else if (waited.run?.status === 'done') {
          const verdict = evaluateExpect(trial, waited.run.output, waited.run);
          row = {
            name: trial.name,
            ok: verdict.ok,
            message: verdict.message,
            runId: id,
            costUsd: waited.costUsd ?? 0,
          };
        } else {
          const message = waited.run?.error?.message
            ?? `run ${waited.run?.status ?? 'unknown'}`;
          row = {
            name: trial.name,
            ok: false,
            message,
            runId: id,
            costUsd: waited.costUsd ?? 0,
          };
        }
      } catch (err) {
        row = {
          name: trial.name,
          ok: false,
          message: errorText(err),
          runId: id,
          costUsd: 0,
        };
      }
    } catch (err) {
      row = {
        name: trial.name,
        ok: false,
        message: errorText(err),
        runId: '',
        costUsd: 0,
      };
    } finally {
      await started.stop();
    }
    results.push(row);
  }

  const passed = results.filter((row) => row.ok).length;
  const failed = results.length - passed;
  return { passed, failed, results };
}
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { copyStepFiles } from './files.mjs';
import { sumUsage } from './store.mjs';
import { fill } from './template.mjs';

/**
 * @typedef {import('./load.mjs').Pipeline} Pipeline
 * @typedef {import('./load.mjs').Step} Step
 * @typedef {import('./store.mjs').PipelineRun} PipelineRun
 * @typedef {import('./store.mjs').StepRun} StepRun
 * @typedef {import('../store/runs.mjs').Run} AgentRun
 */

/**
 * @typedef {Object} RunningAgent What `start()` returns, as far as it is needed here.
 * @property {import('../store/runs.mjs').Runs} runs
 * @property {import('../store/events.mjs').EventLog} events
 * @property {string} benchRoot
 */

/**
 * @typedef {Object} Watch The agent run being waited for.
 * @property {PipelineRun} run
 * @property {StepRun} step
 * @property {RunningAgent} agent
 * @property {import('./store.mjs').Usage} earlier Usage of the step's earlier attempts.
 * @property {(ended: AgentRun) => void} resolve
 */

/** @typedef {{ code: string, message: string }} RunError */

const SAVE_AGAIN_MS = 1000;

/**
 * @param {'invalid_input' | 'not_failed' | 'not_waiting' | 'stale_question' | 'unknown_run'} code
 * @param {string} message
 */
function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** @param {unknown} err */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} err
 * @returns {RunError}
 */
function stepFailed(err) {
  return { code: 'step_failed', message: errorMessage(err) };
}

/**
 * @param {Pipeline} pipeline
 * @param {unknown} input
 * @returns {asserts input is Record<string, string>}
 */
function checkInput(pipeline, input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw codedError('invalid_input', 'input must be an object');
  }
  for (const name of Object.keys(pipeline.input)) {
    const value = Object.hasOwn(input, name) ? /** @type {*} */ (input)[name] : undefined;
    if (typeof value !== 'string' || value.trim() === '') {
      throw codedError('invalid_input', `input "${name}" must be text`);
    }
  }
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(pipeline.input, name)) {
      throw codedError('invalid_input', `unknown input "${name}"`);
    }
  }
}

/**
 * @param {Step} step
 * @returns {StepRun}
 */
function newStepRun({ id, agent, kind, name }) {
  return {
    id,
    agent,
    kind,
    name,
    status: 'pending',
    runId: null,
    attempts: [],
    input: null,
    output: null,
    error: null,
    waiting: null,
    usage: sumUsage([]),
    startedAt: null,
    finishedAt: null,
  };
}

/**
 * What `ask` and `skill` steps send to Claude. Their agent run takes only text,
 * and would pay for an empty message instead of any other value.
 * @param {unknown} value
 * @returns {string}
 */
function asPrompt(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.trim() === '') {
    throw new Error('there is no text to send to Claude: the values filled in are blank');
  }
  return text;
}

/**
 * The question of an agent run with an id, so that an answer can name the one
 * it was given to. The id stays the same while the question is open. Answering
 * clears the question first, so the next one gets a new id even if it reads the same.
 * @param {AgentRun['waiting']} asked
 * @param {StepRun['waiting']} known
 * @returns {StepRun['waiting']}
 */
function withId(asked, known) {
  if (!asked) return null;
  if (known && isDeepStrictEqual({ ...asked, id: known.id }, known)) return known;
  return { ...asked, id: randomUUID() };
}

/**
 * Run pipelines one at a time and their steps in order, one agent run per
 * step. Every change is saved before it is acted on, so `resume()` can go on
 * after a restart without paying for an agent run twice.
 * @param {{ agents: Map<string, RunningAgent>, store: import('./store.mjs').PipelineStore, log?: import('../store/runs.mjs').Logger }} options
 */
export function createPipelineRunner({ agents, store, log }) {
  /** @type {{ update: Array<(run: PipelineRun) => void>, event: Array<(payload: { runId: string, stepId: string, event: object }) => void> }} */
  const listeners = { update: [], event: [] };
  /** @type {string[]} Ids of the runs to work on next. */
  const queue = [];
  /** @type {string | null} */
  let active = null;
  /** @type {Watch | null} */
  let watch = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let saveAgain;
  let stopped = false;

  /** @param {RunningAgent} agent */
  function follow({ runs }) {
    runs.on('update', observe);
    runs.on('emit', (event) => {
      if (!watch || watch.step.runId !== event.runId) return;
      tell('event', { runId: watch.run.id, stepId: watch.step.id, event });
    });
  }
  for (const agent of agents.values()) follow(agent);

  /**
   * @param {'update' | 'event'} type
   * @param {*} payload
   */
  function tell(type, payload) {
    for (const fn of [...listeners[type]]) {
      try {
        fn(payload);
      } catch (err) {
        // This may be called from inside an agent's queue, which an error would break.
        log?.warn?.('pipeline listener failed', { message: errorMessage(err) });
      }
    }
  }

  function now() {
    return new Date().toISOString();
  }

  /** @param {PipelineRun} run */
  function save(run) {
    run.updatedAt = now();
    store.save(run);
    tell('update', store.get(run.id));
  }

  /** @param {string} name */
  function getAgent(name) {
    const agent = agents.get(name);
    if (!agent) throw new Error(`unknown agent "${name}"`);
    return agent;
  }

  /** @param {string} id */
  function getRun(id) {
    const run = store.get(id);
    if (!run) throw codedError('unknown_run', `unknown run "${id}"`);
    return run;
  }

  /**
   * Take in the state of an agent run. Never throws: agents call it from
   * inside their queue.
   * @param {AgentRun | null} agentRun
   */
  function observe(agentRun) {
    if (!watch || !agentRun || agentRun.id !== watch.step.runId) return;
    const { run, step, earlier, resolve } = watch;
    clearTimeout(saveAgain);
    step.usage = sumUsage([earlier, agentRun.usage]);
    if (['done', 'failed', 'paused'].includes(agentRun.status)) {
      watch = null;
      resolve(agentRun);
      return;
    }
    step.status = agentRun.status === 'waiting' ? 'waiting' : 'running';
    step.waiting = withId(agentRun.waiting, step.waiting);
    run.status = step.status;
    try {
      save(run);
    } catch (err) {
      // The agent run goes on, so keep following it. One that waits sends no
      // further update, and its question has to be seen: do not rely on one.
      log?.warn?.('pipeline run not saved', { runId: run.id, message: errorMessage(err) });
      saveAgain = setTimeout(() => observe(agentRun), SAVE_AGAIN_MS);
      saveAgain.unref();
    }
  }

  /**
   * @param {PipelineRun} run
   * @param {RunError} error
   * @param {StepRun} [step]
   */
  function fail(run, error, step) {
    if (step) {
      step.status = 'failed';
      step.error = error;
      step.waiting = null;
      step.finishedAt = now();
    }
    run.status = 'failed';
    run.error = { ...error, message: `${step ? `step "${step.id}"` : 'output'}: ${error.message}` };
    save(run);
  }

  /** @param {PipelineRun} run */
  function scope(run) {
    const done = run.steps.filter((step) => step.status === 'done');
    return {
      input: run.input,
      steps: Object.fromEntries(done.map((step) => [step.id, { output: step.output }])),
    };
  }

  /**
   * Put the files of earlier steps where the step's agent run will work.
   * @param {PipelineRun} run
   * @param {Step} definition
   * @param {string} destDir
   */
  function copyFiles(run, definition, destDir) {
    const sources = run.steps
      .filter((step) => definition.files.includes(step.id))
      .map((step) => ({
        id: step.id,
        dir: path.join(getAgent(step.agent).benchRoot, 'jobs', String(step.runId)),
      }));
    return copyStepFiles(sources, destDir);
  }

  /**
   * Run one step, or go on with it after a restart.
   * @param {PipelineRun} run
   * @param {StepRun} step
   * @param {Step} definition
   * @returns {Promise<AgentRun | null>} The ended agent run; null once stopped.
   */
  async function runStep(run, step, definition) {
    step.startedAt ??= now();
    const agent = getAgent(step.agent);
    if (!step.runId) {
      const filled = fill(definition.input, scope(run));
      step.input = step.kind === 'workflow' ? filled : asPrompt(filled);
      step.runId = randomUUID();
      step.attempts.push(step.runId);
      step.status = 'running';
      run.status = 'running';
      save(run);
    }
    const runId = step.runId;

    const isNew = !agent.runs.get(runId);
    if (isNew && definition.files.length > 0) {
      await copyFiles(run, definition, path.join(agent.benchRoot, 'jobs', runId));
    }
    if (stopped) return null;

    const earlier = step.attempts
      .filter((id) => id !== runId)
      .flatMap((id) => agent.runs.get(id)?.usage ?? []);
    return new Promise((resolve) => {
      watch = { run, step, agent, earlier: sumUsage(earlier), resolve };
      if (isNew) {
        agent.runs.submit({
          id: runId,
          source: 'pipeline',
          kind: step.kind === 'ask' ? 'chat' : step.kind,
          name: step.name,
          input: step.kind === 'workflow' ? step.input : { text: step.input },
        });
      }
      // After a restart the agent run may have moved on before anyone listened,
      // maybe to another question that reads the same.
      step.waiting = null;
      observe(agent.runs.get(runId));
    });
  }

  /**
   * Work on one run until it ends or the runner stops.
   * @param {PipelineRun} run
   */
  async function drive(run) {
    for (const [index, step] of run.steps.entries()) {
      if (step.status === 'done') continue;
      /** @type {AgentRun | null} */
      let ended;
      try {
        ended = await runStep(run, step, run.definition.steps[index]);
      } catch (err) {
        watch = null;
        if (!stopped) fail(run, stepFailed(err), step);
        return;
      }
      if (!ended || stopped) return;
      if (ended.status !== 'done') {
        fail(run, ended.error ?? stepFailed(`agent run ${ended.status}`), step);
        return;
      }
      step.status = 'done';
      step.output = (step.kind === 'workflow' ? ended.output : ended.output?.answer) ?? null;
      step.waiting = null;
      step.finishedAt = now();
      run.status = 'running';
      save(run);
      if (stopped) return;
    }

    try {
      run.output = fill(run.definition.output, scope(run));
    } catch (err) {
      fail(run, stepFailed(err));
      return;
    }
    run.status = 'done';
    save(run);
  }

  /**
   * Never rejects. Besides a broken store nothing gets past `drive`, so the run
   * is marked failed with one more save: steps that are done stay done, and
   * `retry` goes on from there.
   * @param {string} id
   */
  async function work(id) {
    /** @type {PipelineRun | undefined} */
    let run;
    try {
      run = getRun(id);
      await drive(run);
    } catch (err) {
      if (stopped) return;
      try {
        run ??= getRun(id);
        if (run.status !== 'failed') {
          run.status = 'failed';
          run.output = null;
          run.error = stepFailed(`could not save the run: ${errorMessage(err)}`);
        }
        save(run);
      } catch (again) {
        log?.error?.('pipeline run not saved', { runId: id, message: errorMessage(again) });
      }
    }
  }

  function pump() {
    if (stopped || active) return;
    const id = queue.shift();
    if (!id) return;
    active = id;
    work(id).then(() => {
      active = null;
      pump();
    });
  }

  /**
   * Whether the step's agent run has failed for good. If not, it may still be
   * open or even be done, and a second one could repeat what it does.
   * @param {StepRun} step
   */
  function needsNewRun(step) {
    if (!step.runId) return true;
    const agent = agents.get(step.agent);
    if (!agent) return false; // Cannot tell; the step fails again without its agent.
    const agentRun = agent.runs.get(step.runId);
    return !agentRun || ['failed', 'paused'].includes(agentRun.status);
  }

  return {
    /** Take up an agent that was added to `agents` later. */
    follow,

    /**
     * @param {Pipeline} pipeline
     * @param {unknown} input
     * @returns {{ id: string }}
     */
    submit(pipeline, input) {
      checkInput(pipeline, input);
      const id = randomUUID();
      const createdAt = now();
      store.insert({
        id,
        pipeline: pipeline.name,
        definition: pipeline,
        input,
        status: 'queued',
        steps: pipeline.steps.map(newStepRun),
        output: null,
        error: null,
        createdAt,
        updatedAt: createdAt,
      });
      tell('update', store.get(id));
      queue.push(id);
      pump();
      return { id };
    },

    /** @param {string} id */
    get(id) {
      return store.get(id);
    },

    /** @param {number} [limit] */
    list(limit) {
      return store.list(limit);
    },

    /**
     * Run the failed step again, and then the steps after it. An agent run that
     * is still open or ended well is taken up again instead of starting another.
     * @param {string} id
     */
    retry(id) {
      const run = getRun(id);
      if (run.status !== 'failed') throw codedError('not_failed', 'the run has not failed');
      const step = run.steps.find((item) => item.status === 'failed');
      if (step) {
        // `attempts` already has the old run id, and `usage` its cost.
        if (needsNewRun(step)) Object.assign(step, { runId: null, input: null, startedAt: null });
        Object.assign(step, { status: 'pending', output: null, error: null, finishedAt: null });
      }
      run.status = 'queued';
      run.error = null;
      save(run);
      queue.push(id);
      pump();
    },

    /**
     * Answer the question or sign-off a run is waiting for.
     * @param {string} id
     * @param {*} value
     * @param {string} questionId The `waiting.id` of the question that was shown.
     */
    answer(id, value, questionId) {
      getRun(id);
      if (!watch || watch.run.id !== id || watch.step.status !== 'waiting') {
        throw codedError('not_waiting', 'the run is not waiting for an answer');
      }
      if (!questionId || watch.step.waiting?.id !== questionId) {
        throw codedError('stale_question', 'the run is waiting for the answer to another question');
      }
      watch.agent.runs.answer(String(watch.step.runId), value);
    },

    /**
     * @param {'update' | 'event'} type
     * @param {(payload: *) => void} fn
     */
    on(type, fn) {
      listeners[type].push(fn);
    },

    /** Go on with the runs that an earlier process left unfinished. */
    resume() {
      const known = new Set([active, ...queue]);
      const left = store.unfinished().filter((run) => !known.has(run.id));
      queue.unshift(...left.map((run) => run.id));
      pump();
    },

    /** Leave everything as it is; agent runs go on, but are no longer followed. */
    stop() {
      stopped = true;
      watch = null;
      clearTimeout(saveAgain);
    },
  };
}

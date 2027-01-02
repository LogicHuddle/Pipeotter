import fs from 'node:fs';
import readline from 'node:readline/promises';
import { start, startProject } from '@pipeotter/runtime';
import { isProject } from '@pipeotter/runtime/internal';

/** @typedef {NonNullable<ReturnType<Awaited<ReturnType<typeof startProject>>['runner']['get']>>} PipelineRun */

/**
 * @param {Record<string, unknown>} event
 * @returns {string}
 */
function compact(event) {
  const type = typeof event.type === 'string' ? event.type : 'event';
  if (type === 'run') {
    const status = typeof event.status === 'string' ? event.status : '';
    const waiting = event.waiting && typeof event.waiting === 'object'
      ? /** @type {{ kind?: unknown }} */ (event.waiting).kind
      : null;
    const error = event.error && typeof event.error === 'object'
      ? /** @type {{ code?: unknown }} */ (event.error).code
      : null;
    const bits = [`run ${status}`];
    if (typeof waiting === 'string' && waiting.length > 0) bits.push(`waiting=${waiting}`);
    if (typeof error === 'string' && error.length > 0) bits.push(`error=${error}`);
    if (typeof event.runId === 'string') bits.push(event.runId);
    return bits.join(' ');
  }
  if (type === 'tool_call') {
    return `tool_call ${event.tool ?? ''} ${JSON.stringify(event.args ?? {})}`;
  }
  if (type === 'tool_result') {
    const denied = event.denied && typeof event.denied === 'object'
      ? /** @type {{ reason?: unknown }} */ (event.denied).reason
      : null;
    const state = event.ok === true ? 'ok' : 'failed';
    const reason = typeof denied === 'string' ? ` ${denied}` : '';
    return `tool_result ${event.tool ?? ''} ${state}${reason}`;
  }
  if (type === 'signoff') {
    return `signoff ${event.tool ?? ''} ${JSON.stringify(event.args ?? {})}`;
  }
  if (type === 'decide') {
    return `decide ${event.question ?? ''}`;
  }
  if (type === 'answer') {
    return `answer ${event.text ?? ''}`;
  }
  if (type === 'error') {
    return `error ${event.code ?? ''} ${event.message ?? ''}`.trim();
  }
  if (type === 'step') {
    return `step ${event.stepId ?? ''} ${event.state ?? ''}`.trim();
  }
  return type;
}

/**
 * @param {{ yes: boolean, tool: string, args: unknown, onInterrupt?: () => void }} opts
 *   With `onInterrupt`, Ctrl+C at the prompt calls it and decides nothing;
 *   without, it counts as no.
 * @returns {Promise<'signed' | 'denied'>}
 */
async function signoffDecision({ yes, tool, args, onInterrupt }) {
  if (yes) return 'signed';
  if (!process.stdin.isTTY) return 'denied';
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  if (onInterrupt) rl.once('SIGINT', onInterrupt);
  try {
    const answer = (await rl.question(
      `Sign off ${tool} ${JSON.stringify(args)}? (y/N) `,
    )).trim().toLowerCase();
    return answer === 'y' || answer === 'yes' ? 'signed' : 'denied';
  } finally {
    rl.close();
  }
}

/**
 * @param {{ dir: string, workflow: string, input: Record<string, unknown>, yes: boolean }} opts
 * @returns {Promise<number>}
 */
export async function runCommand({ dir, workflow, input, yes }) {
  if (await isProject(dir)) return runPipeline({ dir, name: workflow, input, yes });
  const started = await start({ dir, listen: false });
  try {
    const { runs } = started;
    /** @type {string | null} */
    let targetId = null;
    /** @type {((run: { status?: string, output?: unknown }) => void) | null} */
    let finish = null;
    const done = new Promise((resolve) => {
      finish = resolve;
    });
    let answering = false;

    runs.on('emit', (event) => {
      if (!event || typeof event !== 'object') return;
      const runId = /** @type {{ runId?: unknown }} */ (event).runId;
      if (targetId && typeof runId === 'string' && runId !== targetId) return;
      console.error(compact(/** @type {Record<string, unknown>} */ (event)));
    });

    runs.on('update', (run) => {
      if (!run || typeof run !== 'object') return;
      if (targetId && run.id !== targetId) return;
      console.error(compact({
        type: 'run',
        runId: run.id,
        status: run.status,
        waiting: run.waiting,
        error: run.error,
      }));
      if (run.status === 'waiting' && run.waiting?.kind === 'signoff') {
        if (answering) return;
        answering = true;
        const tool = typeof run.waiting.payload?.tool === 'string'
          ? run.waiting.payload.tool
          : 'tool';
        const args = run.waiting.payload?.args ?? {};
        signoffDecision({ yes, tool, args }).then(
          (decision) => {
            runs.answer(run.id, decision);
          },
          (err) => {
            console.error(err instanceof Error ? err.message : String(err));
            try {
              runs.answer(run.id, 'denied');
            } catch {
              // The run already left the waiting state.
            }
          },
        ).finally(() => {
          answering = false;
        });
        return;
      }
      if (run.status === 'done' || run.status === 'failed' || run.status === 'paused') {
        finish?.(run);
      }
    });

    const submitted = runs.submit({
      kind: 'workflow',
      name: workflow,
      input,
      source: 'cli',
    });
    targetId = submitted.id;

    const run = await done;
    process.stdout.write(`${JSON.stringify(run.output ?? null)}\n`);
    return run.status === 'done' ? 0 : 1;
  } finally {
    await started.stop();
  }
}

/** @param {string} text */
function oneLine(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * What to say about a step: its status or, in a step with a review, who works now.
 * @param {PipelineRun['steps'][number]} step
 * @returns {string}
 */
function stateOf(step) {
  if (step.status !== 'running' || !step.reviewId) return step.status;
  const last = step.reviews?.at(-1);
  // The newest review is over, and the work is no longer what it was about.
  const again = last?.reviewId === step.reviewId && last?.runId !== step.runId;
  return again ? 'doer works again' : 'reviewer starts';
}

/**
 * Say on stderr which steps have changed since `seen`.
 * @param {PipelineRun} run
 * @param {Map<string, string>} seen Step id to what was last said about it.
 */
function reportSteps(run, seen) {
  for (const step of run.steps) {
    const state = stateOf(step);
    if (state === 'pending' || seen.get(step.id) === state) continue;
    seen.set(step.id, state);
    console.error(`step ${step.id} (${step.agent || 'you'}) ${state}`);
  }
}

/** Say that the run is still open, then end the way Ctrl+C ends a program. */
function interrupted() {
  // First: dying by a signal would leave the prompt's raw mode on, and with it no echo or Ctrl+C.
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  // Written and ended at once: the run must stay as it is, so nothing more may happen.
  fs.writeSync(2, 'the run is not finished. Continue it with: pipeotter start\n');
  process.removeAllListeners('SIGINT');
  process.kill(process.pid, 'SIGINT');
}

/**
 * Run one pipeline of a project and print its output. An earlier unfinished run
 * is refused: `--yes` or a missing terminal must not decide anything for it.
 * @param {{ dir: string, name: string, input: Record<string, unknown>, yes: boolean }} opts
 * @returns {Promise<number>}
 */
async function runPipeline({ dir, name, input, yes }) {
  const started = await startProject({ dir, listen: false, requireIdle: true, schedules: false });
  try {
    const { runner, project } = started;
    const pipeline = project.pipelines.get(name);
    if (!pipeline) {
      const known = [...project.pipelines.keys()].join(', ') || 'none';
      console.error(`unknown pipeline "${name}". Available: ${known}`);
      return 1;
    }

    /** @type {(run: PipelineRun | null) => void} */
    let finish;
    /** @type {(err: unknown) => void} */
    let abort;
    /** Resolves with the ended run, or null when it cannot be finished here. */
    const ended = new Promise((resolve, reject) => {
      finish = resolve;
      abort = reject;
    });

    let asking = false;
    /**
     * Decide what the run is waiting for. Every decision is for the question
     * that was shown, and goes with its id.
     * @param {string} id
     */
    async function decide(id) {
      if (asking) return;
      asking = true;
      try {
        /** @type {string | undefined} */
        let last;
        for (;;) {
          const step = runner.get(id)?.steps.find((item) => item.status === 'waiting');
          const question = step?.waiting;
          // The same question again: wait for the run to move on.
          if (!step || !question || question.id === last) return;
          last = question.id;
          if (question.kind !== 'signoff') {
            console.error(
              `step "${step.id}" asks a question that run cannot answer. Open it with: pipeotter start`,
            );
            finish(null);
            return;
          }
          const decision = await signoffDecision({
            yes,
            tool: String(question.payload?.tool ?? 'tool'),
            args: question.payload?.args ?? {},
            onInterrupt: () => {
              fs.writeSync(2, '\n');
              interrupted();
            },
          }).catch((err) => {
            console.error(oneLine(err instanceof Error ? err.message : String(err)));
            return /** @type {const} */ ('denied');
          });
          try {
            runner.answer(id, decision, question.id);
          } catch (err) {
            const { code } = /** @type {{ code?: string }} */ (err);
            if (code !== 'stale_question' && code !== 'not_waiting') throw err;
          }
        }
      } finally {
        asking = false;
      }
    }

    /** @type {Map<string, string>} */
    const seen = new Map();
    // The only run there is: `requireIdle` saw to that.
    runner.on('update', (run) => {
      reportSteps(run, seen);
      if (run.status === 'done' || run.status === 'failed' || run.status === 'stopped') finish(run);
      else if (run.status === 'waiting') decide(run.id).catch(abort);
    });
    runner.on('event', ({ event }) => console.error(compact(event)));
    process.on('SIGINT', interrupted);
    runner.submit(pipeline, input);

    const run = await ended.finally(() => process.off('SIGINT', interrupted));
    if (!run) return 1;
    if (run.error) console.error(`error ${run.error.code} ${oneLine(run.error.message)}`);
    process.stdout.write(`${JSON.stringify(run.output ?? null)}\n`);
    return run.status === 'done' ? 0 : 1;
  } finally {
    await started.stop();
  }
}

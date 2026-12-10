import readline from 'node:readline/promises';
import { start } from '@logichuddle/doot-runtime';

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
 * @param {{ yes: boolean, tool: string, args: unknown }} opts
 * @returns {Promise<'signed' | 'denied'>}
 */
async function signoffDecision({ yes, tool, args }) {
  if (yes) return 'signed';
  if (!process.stdin.isTTY) return 'denied';
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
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

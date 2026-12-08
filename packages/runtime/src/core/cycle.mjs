import { BrainError, JournalDivergence, ProtocolError } from '../errors.mjs';
import { correctionPrompt } from './reply.mjs';
import { planAndAct } from './plan-and-act.mjs';
import { freeform } from './freeform.mjs';

/**
 * Thrown inside a cycle when a brain call crosses a cap. `runCycle` turns it
 * into `{ status: 'paused' }` so the cycle itself never rejects.
 */
class CapsPaused extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(`caps exceeded: ${reason}`);
    this.name = 'CapsPaused';
    this.code = `caps:${reason}`;
  }
}

/**
 * @param {object} opts
 * @param {'maker' | 'checker' | 'fast'} role
 * @param {{ usage?: { inputTokens?: number, outputTokens?: number, costUsd?: number | null }, session?: string | null }} result
 */
function account(opts, role, result) {
  opts.caps.charge(result?.usage ?? {});
  if (role === 'maker') opts.caps.tick();
  const snap = opts.caps.snapshot();
  opts.emit({
    type: 'cost',
    costUsd: snap.costUsd,
    tokens: snap.tokens,
    iterations: snap.iterations,
    caps: opts.caps.limits,
  });
  opts.saveCaps(snap);
  if (role === 'maker') {
    opts.session = result?.session ?? null;
    opts.setSession(opts.session);
  }
}

/**
 * A maker reply that fails validation still counts as an iteration.
 * The brain throws before usage is available, so only the iteration moves.
 * @param {object} opts
 * @param {string} role
 */
function accountInvalid(opts, role) {
  if (role !== 'maker') return;
  opts.caps.tick();
  const snap = opts.caps.snapshot();
  opts.emit({
    type: 'cost',
    costUsd: snap.costUsd,
    tokens: snap.tokens,
    iterations: snap.iterations,
    caps: opts.caps.limits,
  });
  opts.saveCaps(snap);
}

/**
 * Journaled brain call shared by plan-and-act, freeform, and workflows.
 * Replays a recorded answer without calling the brain. A `bad_output` reply
 * is re-asked once with the correction prompt; a second failure throws
 * `ProtocolError`. Maker calls tick caps. Crossing a cap throws `CapsPaused`.
 *
 * @param {object} opts
 * @param {{ role: 'maker' | 'checker' | 'fast', spec: string, system: string, prompt: string, schema?: object, schemaName?: string, key: string, hands?: 'none' | 'files', readDirs?: string[], cwd?: string }} call
 * @returns {Promise<*>}
 */
export async function askJournaled(opts, call) {
  const replay = opts.journal.replay('ask', call.key);
  if (replay.hit) return replay.value;

  const role = call.role;
  let prompt = call.prompt;
  /** @type {unknown} */
  let lastErr;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt === 1) {
      prompt = `${call.prompt}\n\n${correctionPrompt(lastErr)}`;
    }
    try {
      const result = await opts.brains.ask(call.spec, {
        role,
        system: call.system,
        prompt,
        session: role === 'maker' ? (opts.session ?? null) : null,
        cwd: call.cwd ?? opts.benchDir,
        hands: call.hands ?? 'none',
        readDirs: call.readDirs,
        schema: call.schema,
        schemaName: call.schemaName,
        signal: opts.signal,
        onEvent(evt) {
          if (evt && evt.kind === 'thinking') {
            opts.emit({
              type: 'thinking',
              role,
              callId: call.key,
              text: evt.text,
            });
          }
        },
      });
      account(opts, role, result);
      const value = result.data ?? result.text;
      opts.journal.record('ask', call.key, value);
      const exceeded = opts.caps.exceeded();
      if (exceeded) throw new CapsPaused(exceeded.reason);
      return value;
    } catch (err) {
      if (err instanceof CapsPaused) throw err;
      if (!(err instanceof BrainError) || err.code !== 'bad_output') throw err;
      accountInvalid(opts, role);
      if (attempt === 1) throw new ProtocolError(err.message);
      const exceeded = opts.caps.exceeded();
      if (exceeded) throw new CapsPaused(exceeded.reason);
      lastErr = err;
    }
  }
  throw new ProtocolError('invalid reply');
}

/**
 * @param {unknown} err
 * @returns {{ status: 'paused' | 'failed', error: { code: string, message: string } }}
 */
function failure(err) {
  if (err instanceof CapsPaused) {
    return { status: 'paused', error: { code: err.code, message: err.message } };
  }
  if (err instanceof ProtocolError) {
    return { status: 'failed', error: { code: 'protocol', message: err.message } };
  }
  if (err instanceof BrainError) {
    return { status: 'failed', error: { code: err.code, message: err.message } };
  }
  if (err instanceof JournalDivergence) {
    return {
      status: 'failed',
      error: { code: 'journal_divergence', message: err.message },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { status: 'failed', error: { code: 'internal', message } };
}

/**
 * Run one skill. Dispatches on `skill.strategy`. Never throws.
 *
 * @param {object} opts
 * @returns {Promise<{ status: 'done' | 'failed' | 'paused', output?: { answer?: string }, error?: { code: string, message: string } }>}
 */
export async function runCycle(opts) {
  try {
    if (opts.skill?.strategy === 'freeform') return await freeform(opts);
    return await planAndAct(opts);
  } catch (err) {
    const result = failure(err);
    try {
      opts.emit?.({
        type: 'error',
        code: result.error.code,
        message: result.error.message,
      });
    } catch {
      // A failing emit must not escape the cycle.
    }
    return result;
  }
}

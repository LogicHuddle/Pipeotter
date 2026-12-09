import { BrainError } from '../errors.mjs';
import { extractJson } from '../core/reply.mjs';
import { costFor } from './prices.mjs';

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @param {unknown} err
 * @returns {BrainError}
 */
function normalizeError(err) {
  if (err instanceof BrainError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new BrainError('brain_unavailable', message);
}

/**
 * @param {{ issues?: Array<{ path?: Array<string | number>, message: string }> }} error
 */
function zodMessage(error) {
  const issues = (error.issues ?? []).slice(0, 3).map((issue) => {
    const path = (issue.path ?? []).map((segment) => String(segment)).join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  return issues.join('; ');
}

/**
 * @param {object} result
 * @param {string} model
 * @param {{ safeParse: (value: unknown) => { success: true, data: unknown } | { success: false, error: { issues: Array<{ path?: Array<string | number>, message: string }> } } }} [schema]
 */
function finishResult(result, model, schema) {
  let next = { ...result };
  if (schema) {
    if (next.data == null) {
      const extracted = extractJson(typeof next.text === 'string' ? next.text : '');
      if (!extracted.ok) {
        throw new BrainError('bad_output', extracted.error, { retryable: false });
      }
      const parsed = schema.safeParse(extracted.value);
      if (!parsed.success) {
        throw new BrainError('bad_output', zodMessage(parsed.error), { retryable: false });
      }
      next = { ...next, data: parsed.data };
    } else {
      const parsed = schema.safeParse(next.data);
      if (!parsed.success) {
        throw new BrainError('bad_output', zodMessage(parsed.error), { retryable: false });
      }
      next = { ...next, data: parsed.data };
    }
  }

  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    ...next.usage,
  };
  if (usage.costUsd == null) {
    usage.costUsd = costFor(model, usage);
  }
  return { ...next, usage };
}

/**
 * @param {{ drivers?: Array<{ name: string, ask: (req: object) => Promise<object> }>, retries?: number, backoffMs?: number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, log?: { warn?: (msg: string, fields?: object) => void } }} [options]
 */
export function createBrains({
  drivers = [],
  retries = 3,
  backoffMs = 1000,
  sleep = defaultSleep,
  log,
} = {}) {
  /** @type {Map<string, { name: string, ask: (req: object) => Promise<object> }>} */
  const byName = new Map();
  for (const entry of drivers) {
    if (!byName.has(entry.name)) byName.set(entry.name, entry);
  }

  return {
    /**
     * @param {string} spec `<driver>/<model>`
     * @param {object} req
     */
    async ask(spec, req) {
      const raw = String(spec);
      const slash = raw.indexOf('/');
      const driverName = slash === -1 ? raw : raw.slice(0, slash);
      const model = slash === -1 ? '' : raw.slice(slash + 1);
      const brain = byName.get(driverName);
      if (!brain) {
        throw new BrainError('brain_unavailable', `unknown brain driver "${driverName}"`);
      }

      const callReq = { ...req, model };
      let attempt = 0;
      for (;;) {
        try {
          const result = await brain.ask(callReq);
          return finishResult(result, model, req?.schema);
        } catch (err) {
          const brainErr = normalizeError(err);
          const aborted = req?.signal?.aborted === true;
          if (!aborted && brainErr.retryable === true && attempt < retries) {
            attempt += 1;
            const waitMs = backoffMs * 2 ** (attempt - 1);
            log?.warn?.('brain retry', {
              driver: driverName,
              model,
              attempt,
              waitMs,
              message: String(err?.message ?? '').slice(0, 300),
              code: brainErr.code,
            });
            await sleep(waitMs, req?.signal);
            if (req?.signal?.aborted) throw brainErr;
            continue;
          }
          throw brainErr;
        }
      }
    },
  };
}

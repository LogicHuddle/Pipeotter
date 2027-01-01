import { BrainError } from '@logichuddle/doot-runtime/internal';

const USAGE = { inputTokens: 100, outputTokens: 10, costUsd: 0.001 };

/**
 * @param {unknown} reply
 * @returns {reply is { throw: { retryable?: boolean, code?: string, message?: string } }}
 */
function isThrowReply(reply) {
  return Boolean(
    reply &&
      typeof reply === 'object' &&
      !Array.isArray(reply) &&
      'throw' in reply &&
      reply.throw != null &&
      typeof reply.throw === 'object',
  );
}

/**
 * @param {unknown} reply
 * @param {object} req
 */
function unwrap(reply, req) {
  let current = reply;
  for (let i = 0; i < 5 && typeof current === 'function'; i++) {
    current = current(req);
  }
  return current;
}

/**
 * @param {unknown} reply
 * @returns {{ text: string, data?: unknown, throw?: { retryable?: boolean, code?: string, message?: string } }}
 */
function materialize(reply) {
  if (typeof reply === 'string') return { text: reply };
  if (isThrowReply(reply)) return { text: '', throw: reply.throw };
  if (reply && typeof reply === 'object') {
    return { text: JSON.stringify(reply), data: reply };
  }
  return { text: String(reply) };
}

/**
 * Replay a scripted brain. Test-only. See Appendix C.5.
 *
 * @param {{ maker?: unknown[], checker?: unknown[], fast?: unknown[] }} [script]
 */
export function mockBrain(script = {}) {
  const queues = {
    maker: [...(script.maker ?? [])],
    checker: [...(script.checker ?? [])],
    fast: [...(script.fast ?? [])],
  };
  /** @type {Array<{ role: string, model: string, system: string, prompt: string, session: string | null, hands: string, schemaName: string | undefined }>} */
  const calls = [];

  return {
    name: 'claude-code',
    calls,
    /**
     * @param {object} req
     */
    async ask(req) {
      const role = req.role;
      const queue = queues[role];
      if (!queue || queue.length === 0) {
        throw new Error(`mockBrain: no more ${role} replies`);
      }
      const raw = unwrap(queue.shift(), req);
      calls.push({
        role: req.role,
        model: req.model,
        system: req.system,
        prompt: req.prompt,
        session: req.session,
        hands: req.hands,
        schemaName: req.schemaName,
      });

      const reply = materialize(raw);
      if (reply.throw) {
        const info = reply.throw;
        const code = typeof info.code === 'string' ? info.code : 'brain_unavailable';
        const message = typeof info.message === 'string' ? info.message : 'mock brain failed';
        req.onEvent?.({ kind: 'thinking', text: message });
        throw new BrainError(code, message, { retryable: info.retryable === true });
      }

      req.onEvent?.({ kind: 'thinking', text: reply.text });
      const result = {
        text: reply.text,
        session: role === 'maker' ? 'mock-session' : null,
        usage: { ...USAGE },
      };
      if (reply.data !== undefined) result.data = reply.data;
      return result;
    },
  };
}

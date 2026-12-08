/**
 * @typedef {object} CapsLimits
 * @property {number} maxIterations
 * @property {number} maxCostUsd
 * @property {number} maxTokens
 * @property {number} timeoutMs
 */

/**
 * @typedef {object} CapsSnapshot
 * @property {number} iterations
 * @property {number} tokens
 * @property {number} costUsd
 * @property {number} elapsedMs
 */

/**
 * @typedef {object} Caps
 * @property {CapsLimits} limits
 * @property {(usage: { inputTokens?: number, outputTokens?: number, costUsd?: number | null }) => void} charge
 * @property {() => void} tick
 * @property {() => null | { reason: string }} exceeded
 * @property {() => CapsSnapshot} snapshot
 */

/**
 * @param {CapsLimits} limits
 * @param {{ restore?: CapsSnapshot | null, now?: () => number }} [options]
 * @returns {Caps}
 */
export function createCaps(limits, { restore = null, now = Date.now } = {}) {
  const startedAt = now();
  let iterations = restore?.iterations ?? 0;
  let tokens = restore?.tokens ?? 0;
  let costUsd = restore?.costUsd ?? 0;
  const elapsedBase = restore?.elapsedMs ?? 0;

  /** @returns {number} */
  function elapsedMs() {
    return elapsedBase + (now() - startedAt);
  }

  return {
    limits,

    charge({ inputTokens = 0, outputTokens = 0, costUsd: cost = null } = {}) {
      tokens += inputTokens + outputTokens;
      if (cost !== null && cost !== undefined) {
        costUsd += cost;
      }
    },

    tick() {
      iterations += 1;
    },

    exceeded() {
      if (iterations >= limits.maxIterations) {
        return { reason: 'iterations' };
      }
      if (costUsd >= limits.maxCostUsd) {
        return { reason: 'cost' };
      }
      if (tokens >= limits.maxTokens) {
        return { reason: 'tokens' };
      }
      if (elapsedMs() >= limits.timeoutMs) {
        return { reason: 'time' };
      }
      return null;
    },

    snapshot() {
      return {
        iterations,
        tokens,
        costUsd,
        elapsedMs: elapsedMs(),
      };
    },
  };
}
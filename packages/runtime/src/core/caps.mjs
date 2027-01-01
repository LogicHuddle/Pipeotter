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
 * @property {() => void} pause Stop counting time, while a person is asked something.
 * @property {() => void} resume Count time again.
 */

/**
 * @param {CapsLimits} limits
 * @param {{ restore?: CapsSnapshot | null, now?: () => number }} [options]
 * @returns {Caps}
 */
export function createCaps(limits, { restore = null, now = Date.now } = {}) {
  let iterations = restore?.iterations ?? 0;
  let tokens = restore?.tokens ?? 0;
  let costUsd = restore?.costUsd ?? 0;
  /** Time counted until the clock was last stopped. */
  let elapsedBase = restore?.elapsedMs ?? 0;
  /** @type {number | null} Since when time counts; null while paused. */
  let countingSince = now();

  /** @returns {number} */
  function elapsedMs() {
    return elapsedBase + (countingSince === null ? 0 : now() - countingSince);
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

    // Not a count of open questions: a second one replaces the first, which is then never answered.
    pause() {
      elapsedBase = elapsedMs();
      countingSince = null;
    },

    resume() {
      countingSince ??= now();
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
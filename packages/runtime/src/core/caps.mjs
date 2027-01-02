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
 * @property {<T>(ask: () => Promise<T> | T) => Promise<T>} whileAsking Ask a person. Time does not
 *   count while a question is open, except during work.
 * @property {<T>(work: () => Promise<T> | T) => Promise<T>} whileWorking Call a tool or a brain. Time
 *   always counts meanwhile.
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
  /** Questions open and calls in progress right now. */
  const open = { questions: 0, calls: 0 };
  /** Time counted until either of them last changed. */
  let elapsedBase = restore?.elapsedMs ?? 0;
  /** @type {number | null} Since when time counts; null while paused. */
  let countingSince = now();

  /** @returns {number} */
  function elapsedMs() {
    return elapsedBase + (countingSince === null ? 0 : now() - countingSince);
  }

  /**
   * @param {'questions' | 'calls'} what
   * @param {1 | -1} by
   */
  function change(what, by) {
    elapsedBase = elapsedMs();
    open[what] += by;
    countingSince = open.questions > 0 && open.calls === 0 ? null : now();
  }

  /**
   * @template T
   * @param {'questions' | 'calls'} what
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  async function during(what, fn) {
    change(what, 1);
    try {
      return await fn();
    } finally {
      change(what, -1);
    }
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

    whileAsking: (ask) => during('questions', ask),

    whileWorking: (work) => during('calls', work),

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
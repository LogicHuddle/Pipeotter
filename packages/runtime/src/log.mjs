const LEVELS = /** @type {const} */ (['debug', 'info', 'warn', 'error']);
const LEVEL_RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));

const SENSITIVE_KEY = /(?:token|key|secret|password|authorization)/i;

/**
 * @param {{ level?: string }} [opts]
 */
export function createLogger({ level } = {}) {
  const resolved =
    level ?? process.env.PIPEOTTER_LOG ?? 'info';
  const minRank = LEVEL_RANK[resolved] ?? LEVEL_RANK.info;

  /**
   * @param {string} lvl
   * @param {string} msg
   * @param {Record<string, unknown>} [fields]
   */
  function log(lvl, msg, fields = {}) {
    const rank = LEVEL_RANK[lvl];
    if (rank === undefined || rank < minRank) return;

    const safe = { ...fields };
    for (const key of Object.keys(safe)) {
      if (SENSITIVE_KEY.test(key)) {
        delete safe[key];
      }
    }
    if (lvl !== 'debug' && 'args' in safe) {
      delete safe.args;
    }

    const line = JSON.stringify({
      at: new Date().toISOString(),
      level: lvl,
      msg,
      ...safe,
    });
    process.stderr.write(line + '\n');
  }

  return {
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}
/** @typedef {Record<string, unknown>} PlainObject */

const DEFAULTS = {
  runs: { concurrency: 2, maxQueue: 20 },
  caps: {
    maxIterations: 25,
    maxCostUsd: 5,
    maxTokens: 500000,
    timeoutMs: 600000,
  },
  cycle: {
    maxPlanRejects: 2,
    maxStepRejects: 2,
    maxReplans: 3,
    checkPolicy: 'irreversible',
  },
  compact: { maxResultChars: 4000 },
  brains: { retries: 3, backoffMs: 1000 },
  bench: { chatIdleMs: 3_600_000, keepJobs: false },
  host: '127.0.0.1',
  port: 3000,
  benchDir: './bench',
  schedules: [],
};

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {unknown}
 */
function deepMerge(a, b) {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) {
    return b;
  }
  if (a === null || typeof a !== 'object' || Array.isArray(a)) {
    return structuredClone(/** @type {PlainObject} */ (b));
  }
  /** @type {PlainObject} */
  const out = { .../** @type {PlainObject} */ (a) };
  for (const key of Object.keys(/** @type {PlainObject} */ (b))) {
    const bv = /** @type {PlainObject} */ (b)[key];
    const av = out[key];
    if (bv !== null && typeof bv === 'object' && !Array.isArray(bv)) {
      out[key] = deepMerge(av, bv);
    } else {
      out[key] = bv;
    }
  }
  return out;
}

/** @param {PlainObject} obj */
export function defineConfig(obj) {
  return obj;
}

/**
 * @param {PlainObject} [user]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveConfig(user = {}, env = process.env) {
  const merged = /** @type {PlainObject} */ (
    deepMerge(structuredClone(DEFAULTS), user)
  );

  if (env.DOOT_HOST) {
    merged.host = env.DOOT_HOST;
  }

  if (!Object.hasOwn(user, 'storePath')) {
    merged.storePath = `${merged.benchDir}/doot.db`;
  }

  return merged;
}
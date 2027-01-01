import os from 'node:os';
import path from 'node:path';
import { createSh } from './sh.mjs';

/**
 * @typedef {{ ok: true, value: unknown }} OkResult
 * @typedef {{ ok: false, error: 'gate_denied', reason: 'policy_denied' | 'signoff_denied' | 'lockdown' | 'rehearsal' | 'outside_bench' | 'invalid_input', message: string }} DeniedResult
 * @typedef {{ ok: false, error: 'tool_error', message: string }} ToolErrorResult
 * @typedef {OkResult | DeniedResult | ToolErrorResult} GateResult
 * @typedef {{ name: string, inputSchema: { safeParse: (args: unknown) => { success: true, data: unknown } | { success: false, error: { issues: Array<{ path: Array<string | number>, message: string }> } } }, reversible: boolean, run: (ctx: { args: unknown, sh: Function, bench: string, signal: AbortSignal | undefined }) => unknown }} GateTool
 */

/**
 * @param {'policy_denied' | 'signoff_denied' | 'lockdown' | 'rehearsal' | 'outside_bench' | 'invalid_input'} reason
 * @param {string} message
 * @returns {DeniedResult}
 */
function deny(reason, message) {
  return { ok: false, error: 'gate_denied', reason, message };
}

/**
 * @param {{ path?: Array<string | number>, message: string }} issue
 */
function issueLine(issue) {
  const segments = (issue.path ?? []).map((segment) => String(segment));
  return `${segments.join('.')}: ${issue.message}`;
}

/**
 * @param {string} value
 */
function isEscapingString(value) {
  if (path.isAbsolute(value)) return true;
  if (value.startsWith('~/')) return true;
  // Relative paths with a separator can leave the bench through a symlink
  // (`link/x` where `link` points outside). `bench.contains` decides.
  if (value.includes('/') || value.includes('\\')) return true;
  return value.split(/[/\\]/).includes('..');
}

/**
 * @param {unknown} value
 * @param {string[]} found
 */
function collectEscaping(value, found) {
  if (typeof value === 'string') {
    if (isEscapingString(value)) found.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEscaping(item, found);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(/** @type {Record<string, unknown>} */ (value))) {
      collectEscaping(/** @type {Record<string, unknown>} */ (value)[key], found);
    }
  }
}

/**
 * `~/…` is the home directory, which `bench.contains` would otherwise treat
 * as a relative path under the bench.
 * @param {string} value
 */
function pathForContainment(value) {
  if (value.startsWith('~/')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * @param {object} [options]
 * @param {'allow' | 'deny' | string} [options.defaultPolicy]
 * @param {Record<string, string>} [options.policies]
 * @param {boolean} [options.lockdown]
 * @param {boolean} [options.rehearsal]
 * @param {((info: { tool: string, args: unknown, context: unknown }) => Promise<unknown> | unknown) | null} [options.signoff]
 * @param {{ contains: (baseDir: string, target: string) => Promise<boolean> }} [options.bench]
 * @param {(run: () => unknown) => Promise<unknown>} [options.whileRunning] Called with the tool's own run,
 *   after every check and sign-off.
 */
export function createGates({
  defaultPolicy = 'allow',
  policies = {},
  lockdown = false,
  rehearsal = false,
  signoff = null,
  bench,
  whileRunning = async (run) => run(),
} = {}) {
  return {
    /**
     * @param {GateTool} tool
     * @param {{ args: unknown, benchDir: string, signal?: AbortSignal, context?: unknown }} call
     * @returns {Promise<GateResult>}
     */
    async execute(tool, { args, benchDir, signal, context = {} }) {
      const parsedResult = tool.inputSchema.safeParse(args);
      if (!parsedResult.success) {
        const message = parsedResult.error.issues
          .slice(0, 3)
          .map(issueLine)
          .join('; ');
        return deny('invalid_input', message);
      }
      const parsed = parsedResult.data;

      const escaping = [];
      collectEscaping(parsed, escaping);
      for (const candidate of escaping) {
        const inside = await bench.contains(benchDir, pathForContainment(candidate));
        if (!inside) {
          return deny('outside_bench', `path outside bench: ${candidate}`);
        }
      }

      if (lockdown && tool.reversible === false) {
        return deny('lockdown', `lockdown denies irreversible tool ${tool.name}`);
      }

      const policy = Object.hasOwn(policies, tool.name)
        ? policies[tool.name]
        : undefined;
      if (policy === 'deny') {
        return deny('policy_denied', `policy denies ${tool.name}`);
      }

      if (policy !== 'allow' && (tool.reversible === false || policy === 'signoff')) {
        if (signoff == null) {
          return deny('signoff_denied', 'no sign-off handler configured');
        }
        const decision = await signoff({
          tool: tool.name,
          args: parsed,
          context,
        });
        if (decision !== 'signed') {
          return deny('signoff_denied', 'sign-off denied');
        }
      }

      if (policy === undefined && defaultPolicy === 'deny') {
        return deny('policy_denied', `policy denies ${tool.name}`);
      }

      if (rehearsal) {
        return deny(
          'rehearsal',
          `would run ${tool.name} with ${JSON.stringify(parsed)}`,
        );
      }

      // Outside the `try`: a stopped run starts no tool, and that is not a result of the tool.
      signal?.throwIfAborted();
      try {
        const value = await whileRunning(() => tool.run({
          args: parsed,
          sh: createSh(benchDir),
          bench: benchDir,
          signal,
        }));
        return { ok: true, value };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: 'tool_error', message };
      }
    },
  };
}

/**
 * PreToolUse hook for Claude Code file tools.
 * Allow by printing nothing. Deny with outside_bench JSON. Fail closed.
 *
 * Claude Code invokes this as `node <this file>` with a JSON payload on stdin.
 */
import fs from 'node:fs';
import path from 'node:path';

const WRITE_TOOLS = new Set(['Write', 'Edit']);
const READ_TOOLS = new Set(['Read', 'Glob']);

const DENY = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: 'outside_bench',
  },
};

function deny() {
  process.stdout.write(`${JSON.stringify(DENY)}\n`);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asPath(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Directory prefix of a glob pattern, before the first meta character.
 * `src/**` → `src/`. A pattern that starts with a glob has no base.
 *
 * @param {unknown} pattern
 * @returns {string | null}
 */
function patternBase(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;
  const meta = pattern.search(/[*?[]/);
  const head = meta === -1 ? pattern : pattern.slice(0, meta);
  return head ? head : null;
}

/**
 * Nearest existing ancestor, realpath'd, with the missing tail reattached.
 * Symlinks are followed so a link inside the bench cannot point outside.
 *
 * @param {string} cwd
 * @param {string} target
 * @returns {string | null}
 */
function canonical(cwd, target) {
  const resolved = path.resolve(cwd, target);
  let probe = resolved;
  /** @type {string[]} */
  const suffix = [];
  while (true) {
    try {
      fs.lstatSync(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      suffix.push(path.basename(probe));
      probe = parent;
    }
  }
  let real;
  try {
    real = fs.realpathSync(probe);
  } catch {
    return null;
  }
  for (let i = suffix.length - 1; i >= 0; i -= 1) {
    real = path.join(real, suffix[i]);
  }
  return real;
}

/**
 * @param {string | null} rootReal
 * @param {string | null} candidate
 */
function within(rootReal, candidate) {
  if (!rootReal || !candidate) return false;
  const rel = path.relative(rootReal, candidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

/**
 * @param {string} root
 * @returns {string | null}
 */
function realOrNull(root) {
  try {
    return fs.realpathSync(root);
  } catch {
    return null;
  }
}

function readRoots() {
  const raw = process.env.PIPEOTTER_READ_DIRS;
  if (!raw) return [];
  /** @type {string[]} */
  const roots = [];
  for (const part of raw.split(path.delimiter)) {
    if (!part) continue;
    const real = realOrNull(part);
    if (real) roots.push(real);
  }
  return roots;
}

/**
 * @param {Record<string, unknown>} toolInput
 * @param {string} cwd
 * @returns {string[]}
 */
function collectTargets(toolInput, cwd) {
  const filePath = asPath(toolInput.file_path);
  const dirPath = asPath(toolInput.path);
  const base = patternBase(toolInput.pattern);
  /** @type {string[]} */
  const targets = [];
  if (filePath) targets.push(filePath);
  else if (dirPath) targets.push(dirPath);
  else if (base) targets.push(base);
  else targets.push(cwd);

  if (base && (base.includes('..') || path.isAbsolute(base))) {
    const from = dirPath || cwd;
    const resolved = path.resolve(from, base);
    if (!targets.includes(resolved)) targets.push(resolved);
  }
  return targets;
}

/**
 * @param {Record<string, unknown>} msg
 * @returns {boolean}
 */
function permit(msg) {
  const toolName = typeof msg.tool_name === 'string' ? msg.tool_name : '';
  const cwd = typeof msg.cwd === 'string' && msg.cwd.length > 0 ? msg.cwd : process.cwd();
  const toolInput = msg.tool_input && typeof msg.tool_input === 'object'
    ? /** @type {Record<string, unknown>} */ (msg.tool_input)
    : {};
  const bench = realOrNull(process.env.PIPEOTTER_BENCH ?? '');
  const roots = readRoots();
  const targets = collectTargets(toolInput, cwd);
  const hands = process.env.PIPEOTTER_HANDS;

  if (WRITE_TOOLS.has(toolName)) {
    if (hands === 'read') return false;
    return targets.every((target) => within(bench, canonical(cwd, target)));
  }
  if (READ_TOOLS.has(toolName)) {
    return targets.every((target) => {
      const canon = canonical(cwd, target);
      if (within(bench, canon)) return true;
      return roots.some((root) => within(root, canon));
    });
  }
  return false;
}

function main() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const msg = JSON.parse(raw);
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      deny();
      return;
    }
    if (permit(/** @type {Record<string, unknown>} */ (msg))) return;
    deny();
  } catch {
    deny();
  }
}

main();

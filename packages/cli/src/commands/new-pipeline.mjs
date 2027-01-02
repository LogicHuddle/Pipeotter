import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProject } from '@pipeotter/runtime/internal';
import { validateCommand } from './validate.mjs';

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const GUIDE = fileURLToPath(new URL('../guide/new-pipeline.md', import.meta.url));
const BLANK_HINT = 'For an example file to edit: pipeotter new pipeline <name> --blank';

/** @param {string} file A link counts, even one that points nowhere. */
export async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    return false;
  }
}

/**
 * @param {unknown} name
 * @returns {boolean} Whether the name is no good, which was then reported.
 */
export function refuseName(name) {
  if (typeof name === 'string' && NAME_RE.test(name)) return false;
  console.error(`name must match ${NAME_RE}`);
  return true;
}

/**
 * @param {string} dir
 * @param {string} name
 * @returns {Promise<boolean>} Whether a pipeline has the name, which was then reported.
 */
export async function refuseTakenPipeline(dir, name) {
  for (const file of [`${name}.yaml`, `${name}.yml`]) {
    if (await exists(path.join(dir, 'pipelines', file))) {
      console.error(`pipelines/${file} already exists`);
      return true;
    }
  }
  return false;
}

/**
 * Open Claude Code in the project to discuss and build a pipeline, then check what it left.
 * The project is not loaded before that, as Node would keep its code in memory.
 * @param {{ dir: string, name?: string }} opts
 * @returns {Promise<number>} The exit code.
 */
export async function newPipelineWithClaude({ dir, name }) {
  if (!(await isProject(dir))) {
    console.error('not a pipeline project');
    return 1;
  }
  if (name !== undefined && (refuseName(name) || (await refuseTakenPipeline(dir, name)))) return 1;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`creating a pipeline with Claude needs a terminal. ${BLANK_HINT}`);
    return 1;
  }

  const before = await pipelineNames(dir);
  const chosen = name === undefined ? '' : ` called "${name}"`;
  let code;
  try {
    code = await runClaude(dir, `Help me create a new pipeline${chosen}.`);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    console.error(
      'Claude Code is not installed. Install it with: npm install -g @anthropic-ai/claude-code. ' +
        BLANK_HINT,
    );
    return 1;
  }

  const valid = (await validateCommand(dir)) === 0;
  // Named also when the project is not valid, as the problem may be an older one.
  const made = (await pipelineNames(dir)).filter((pipeline) => !before.includes(pipeline));
  if (made.length > 0) console.log(`New pipeline${made.length > 1 ? 's' : ''}: ${made.join(', ')}`);
  if (!valid) return 1;
  console.log(made.length > 0 ? 'To run it, open the page with: pipeotter dev' : 'No new pipeline was made.');
  return code === 0 ? 0 : 1;
}

/**
 * @param {string} dir
 * @param {string} prompt
 * @returns {Promise<number | null>} Claude's exit code, or null if a signal ended it.
 */
async function runClaude(dir, prompt) {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let claude;
  // The terminal sends Ctrl+C to Claude too, which decides what it means.
  const ignore = () => {};
  const passOn = () => claude?.kill('SIGTERM');
  process.on('SIGINT', ignore);
  process.on('SIGTERM', passOn);
  try {
    claude = spawn('claude', ['--append-system-prompt-file', GUIDE, prompt], {
      cwd: dir,
      stdio: 'inherit',
    });
    const [code] = await once(claude, 'close');
    return code;
  } finally {
    process.off('SIGINT', ignore);
    process.off('SIGTERM', passOn);
  }
}

/** @param {string} dir The pipelines the project has, by their file names. */
async function pipelineNames(dir) {
  const files = await fs.readdir(path.join(dir, 'pipelines')).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
    return [];
  });
  return files
    .filter((file) => !file.startsWith('.') && /\.ya?ml$/.test(file))
    .map((file) => file.replace(/\.ya?ml$/, ''))
    .sort();
}

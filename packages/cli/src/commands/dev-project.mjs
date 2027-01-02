import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../../bin/pipeotter.mjs', import.meta.url));
const FOLDERS = ['agents', 'pipelines'];
const CONFIG = 'pipeotter.config.mjs';
/** How long the files must be quiet, as one change often comes in several pieces. */
const QUIET_MS = 150;
/** For a change that no event told about, such as on a network drive. */
const LOOK_MS = 2000;
/** The files a running project takes in by itself. */
const TEXT = /^(pipelines\/[^/]+\.ya?ml|agents\/[^/]+\/(AGENT\.md|skills\/[^/]+\/SKILL\.md))$/;

/**
 * Every file that matters, with a mark that changes when it does. Never the
 * project's data, which runs write.
 * @param {string} dir
 * @returns {Promise<Map<string, string>>}
 */
async function scan(dir) {
  /** @type {Map<string, string>} */
  const found = new Map();
  /** @param {string} file From the project folder, with `/`. */
  async function note(file) {
    try {
      const { mtimeMs, size } = await fs.stat(path.join(dir, file));
      found.set(file, `${mtimeMs} ${size}`);
    } catch {
      // Gone again, or a link to nowhere.
    }
  }
  /** @param {string} folder */
  async function walk(folder) {
    const entries = await fs.readdir(path.join(dir, folder), { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map((entry) => {
      if (entry.name.startsWith('.') || entry.name.endsWith('~') || entry.name === 'node_modules') return undefined;
      const file = `${folder}/${entry.name}`;
      return entry.isDirectory() ? walk(file) : note(file);
    }));
  }
  await Promise.all([...FOLDERS.map(walk), note(CONFIG)]);
  return found;
}

/**
 * @param {Map<string, string>} before
 * @param {Map<string, string>} after
 */
function changes(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file));
}

/**
 * Run `pipeotter start` for a project. Changed pipelines and texts are taken in
 * while it runs; anything else, which is code or settings, restarts it.
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function devProject(dir) {
  let known = await scan(dir);
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  let restarting = false;
  let stopping = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {(code: number) => void} */
  let finish = () => {};
  /** @type {Promise<number>} */
  const finished = new Promise((resolve) => { finish = resolve; });

  function run() {
    restarting = false;
    const started = spawn(process.execPath, [bin, 'start', '--dir', dir], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child = started;
    started.on('error', (err) => {
      console.error(err.message);
      finish(1);
    });
    started.on('exit', (code) => {
      child = null;
      if (stopping) finish(0);
      else if (restarting) run();
      else console.log(code ? 'Failed running. Waiting for a change to the files…' : 'Stopped. Waiting for a change to the files…');
    });
  }

  async function look() {
    const now = await scan(dir);
    const changed = changes(known, now);
    known = now;
    if (changed.length === 0 || stopping) return;
    if (!child) {
      run();
    } else if (changed.every((file) => TEXT.test(file))) {
      if (child.connected) child.send('reload', () => {});
    } else if (!restarting) {
      console.log(`Changed: ${changed.slice(0, 3).join(', ')}. Restarting…`);
      restarting = true;
      child.kill('SIGTERM');
    }
  }

  let looking = Promise.resolve();
  const lookSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { looking = looking.then(look); }, QUIET_MS);
  };
  /** @type {import('node:fs').FSWatcher[]} */
  const watchers = [];
  for (const [target, recursive] of /** @type {Array<[string, boolean]>} */ ([[dir, false], ...FOLDERS.map((name) => [path.join(dir, name), true])])) {
    try {
      watchers.push(watch(target, { recursive }, lookSoon).on('error', () => {}));
    } catch {
      // Not there yet, or not supported here: the regular look finds its changes.
    }
  }
  const regular = setInterval(() => { looking = looking.then(look); }, LOOK_MS);

  /** @param {NodeJS.Signals} signal */
  const stop = (signal) => {
    stopping = true;
    if (child) child.kill(signal);
    else finish(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  run();

  const code = await finished;
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  clearInterval(regular);
  clearTimeout(timer);
  for (const watcher of watchers) watcher.close();
  return code;
}

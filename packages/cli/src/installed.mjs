import fs from 'node:fs';
import path from 'node:path';

/**
 * The command and the folder, read before the real parser is loaded.
 * @param {string[]} args
 */
function commandAndDir(args) {
  let dir = '.';
  /** @type {string | undefined} */
  let command;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dir') {
      i += 1;
      dir = args[i] || dir;
    } else if (args[i].startsWith('--dir=')) {
      dir = args[i].slice('--dir='.length) || dir;
    } else if (command === undefined && !args[i].startsWith('-')) {
      command = args[i];
    }
  }
  return { command, dir: path.resolve(dir) };
}

/** @param {string} folder */
function dependsOnPipeotter(folder) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    return Boolean(pkg?.dependencies?.pipeotter ?? pkg?.devDependencies?.pipeotter);
  } catch {
    return false;
  }
}

/**
 * A project runs on the Pipeotter installed in it, whichever `pipeotter` was typed. So updating
 * the one for the whole computer changes no project.
 * @param {string[]} args
 * @param {string} ownBin
 * @returns {{ bin?: string, problem?: string }} `bin` when another one has to run.
 */
export function findInstalled(args, ownBin) {
  const { command, dir } = commandAndDir(args);
  if (command === 'create') return {};
  /** @type {string | undefined} */
  let notInstalled;
  for (let folder = dir; ; folder = path.dirname(folder)) {
    const bin = path.join(folder, 'node_modules', 'pipeotter', 'bin', 'pipeotter.mjs');
    if (fs.existsSync(bin)) {
      return fs.realpathSync(bin) === fs.realpathSync(ownBin) ? {} : { bin };
    }
    if (!notInstalled && dependsOnPipeotter(folder)) notInstalled = folder;
    if (folder === path.dirname(folder)) break;
  }
  return notInstalled
    ? { problem: `Pipeotter is not installed in ${notInstalled} yet. Run npm install there first.` }
    : {};
}

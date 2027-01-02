import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { listFiles } from '../bench/archive.mjs';
import { isSavedResult } from '../core/compact.mjs';

/**
 * @param {string} id
 * @param {string} dir
 */
async function listSource(id, dir) {
  try {
    return await listFiles(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    // Agents delete old job folders (`bench.keepDays`).
    throw new Error(`the files of step "${id}" are no longer there`);
  }
}

/** @param {string} file */
async function digest(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * @param {string} a
 * @param {string} b
 */
async function sameContent(a, b) {
  const [one, two] = await Promise.all([fs.stat(a), fs.stat(b)]);
  return one.size === two.size && (await digest(a)) === (await digest(b));
}

/**
 * Accept that a file could not be copied because the same one is already there,
 * or say what is in its way.
 * @param {{ id: string, dir: string }} source
 * @param {string} file Relative path.
 * @param {string} destDir
 * @param {Map<string, string>} copied Real path of each copied file to the step it came from.
 * @param {unknown} err The error of the copy, for when nothing is in the way.
 */
async function settle({ id, dir }, file, destDir, copied, err) {
  const parts = file.split('/');
  for (let n = 1; n <= parts.length; n += 1) {
    const name = parts.slice(0, n).join('/');
    /** @type {string} */
    let there;
    try {
      // As it is on the disk: some file systems ignore upper and lower case.
      there = await fs.realpath(path.join(destDir, name));
    } catch {
      break;
    }
    const owner = copied.get(there);
    if (n < parts.length) {
      if (owner) throw new Error(`"${name}" is a file in step "${owner}" and a folder in step "${id}"`);
    } else if (owner) {
      if (await sameContent(path.join(dir, file), there)) return;
      throw new Error(`steps "${owner}" and "${id}" have different files named "${file}"`);
    } else {
      const inside = [...copied].find(([other]) => other.startsWith(there + path.sep));
      if (inside) throw new Error(`"${name}" is a file in step "${id}" and a folder in step "${inside[1]}"`);
    }
  }
  throw err;
}

/**
 * Fill `destDir` with the files of earlier steps and nothing else, so that a
 * copy cut short by a restart can simply be made again. A step's folder holds
 * its own copies too, so the same file may come from several steps.
 * @param {Array<{ id: string, dir: string }>} sources
 * @param {string} destDir
 * @returns {Promise<void>}
 */
export async function copyStepFiles(sources, destDir) {
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });
  /** @type {Map<string, string>} */
  const copied = new Map();
  for (const source of sources) {
    for (const file of await listSource(source.id, source.dir)) {
      if (isSavedResult(file.path)) continue;
      const dest = path.join(destDir, file.path);
      try {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(path.join(source.dir, file.path), dest, constants.COPYFILE_EXCL);
      } catch (err) {
        await settle(source, file.path, destDir, copied, err);
        continue;
      }
      copied.set(await fs.realpath(dest), source.id);
    }
  }
}

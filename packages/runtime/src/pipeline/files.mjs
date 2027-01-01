import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from '../bench/archive.mjs';

/**
 * Fill `destDir` with the files of earlier steps and nothing else, so that a
 * copy cut short by a restart can simply be made again.
 * @param {Array<{ id: string, dir: string }>} sources
 * @param {string} destDir
 * @returns {Promise<void>}
 */
export async function copyStepFiles(sources, destDir) {
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });
  for (const { dir } of sources) {
    for (const file of await listFiles(dir)) {
      // Tool results the agent saved for itself, not files the step made.
      if (file.path.startsWith('results/')) continue;
      const dest = path.join(destDir, file.path);
      try {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        // The file system decides what is the same name: some ignore upper and lower case.
        await fs.copyFile(path.join(dir, file.path), dest, constants.COPYFILE_EXCL);
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
        throw new Error(`two steps have a file named "${file.path}"`);
      }
    }
  }
}

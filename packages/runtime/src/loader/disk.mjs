import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';

/**
 * How the loaders read text and folders, so that an edit can be checked before it is written.
 * @typedef {Object} Disk
 * @property {(file: string) => Promise<string>} read
 * @property {(dir: string) => Promise<Array<{ name: string, isDirectory: () => boolean }>>} list
 */

/** @type {Disk} */
export const disk = {
  read: (file) => fs.readFile(file, 'utf8'),
  list: (dir) => fs.readdir(dir, { withFileTypes: true }),
};

/**
 * Tells one state of a file from another.
 * @param {string} text
 */
export function versionOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

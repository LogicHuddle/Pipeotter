import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Directory under `os.tmpdir()`, removed when the current test (or test file) ends.
 * @returns {Promise<string>}
 */
export async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-'));
  const { after } = await import('node:test');
  after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Copy `src` into a fresh temp directory and return that directory.
 * @param {string} src
 * @returns {Promise<string>}
 */
export async function copyFixture(src) {
  const dest = await tempDir();
  await fs.cp(src, dest, { recursive: true });
  return dest;
}

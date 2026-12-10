import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @param {unknown} err
 */
function errorText(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} parent
 * @returns {Promise<string[]>}
 */
async function childDirs(parent) {
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name)
    .sort();
}

/**
 * @param {string} file
 */
async function importDefault(file) {
  const st = await fs.stat(file);
  const href = `${pathToFileURL(file).href}?v=${st.mtimeMs}`;
  const mod = await import(href);
  return mod.default;
}

/**
 * @param {string} dir
 */
export async function loadTools(dir) {
  /** @type {Map<string, *>} */
  const tools = new Map();
  /** @type {Map<string, string>} tool name to the absolute path of its source file */
  const files = new Map();
  /** @type {string[]} */
  const problems = [];
  const root = path.join(dir, 'tools');

  for (const folder of await childDirs(root)) {
    const file = path.join(root, folder, 'tool.mjs');
    try {
      await fs.stat(file);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') continue;
      throw err;
    }
    try {
      const tool = await importDefault(file);
      if (tool == null || typeof tool.name !== 'string') {
        problems.push(`tools/${folder}: missing default export`);
        continue;
      }
      tools.set(tool.name, tool);
      files.set(tool.name, file);
    } catch (err) {
      problems.push(`tools/${folder}: ${errorText(err)}`);
    }
  }

  return { tools, files, problems };
}

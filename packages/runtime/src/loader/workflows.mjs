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
export async function loadWorkflows(dir) {
  /** @type {Map<string, *>} */
  const workflows = new Map();
  /** @type {string[]} */
  const problems = [];
  const root = path.join(dir, 'workflows');

  for (const folder of await childDirs(root)) {
    const file = path.join(root, folder, 'workflow.mjs');
    try {
      await fs.stat(file);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') continue;
      throw err;
    }
    try {
      const workflow = await importDefault(file);
      const name = workflow?.meta?.name;
      if (typeof name !== 'string') {
        problems.push(`workflows/${folder}: missing default export`);
        continue;
      }
      workflows.set(name, workflow);
    } catch (err) {
      problems.push(`workflows/${folder}: ${errorText(err)}`);
    }
  }

  return { workflows, problems };
}

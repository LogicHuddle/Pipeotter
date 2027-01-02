import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION = '0.1.0';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} src
 * @param {string} dest
 * @param {{ name: string, version: string }} vars
 */
async function copyTemplate(src, dest, vars) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const ent of entries) {
    const from = path.join(src, ent.name);
    const outName = ent.name === 'gitignore' ? '.gitignore' : ent.name;
    const to = path.join(dest, outName);
    if (ent.isDirectory()) {
      await copyTemplate(from, to, vars);
    } else if (ent.isFile()) {
      const raw = await fs.readFile(from, 'utf8');
      const text = raw
        .replaceAll('{{name}}', vars.name)
        .replaceAll('{{version}}', vars.version);
      await fs.writeFile(to, text);
    }
  }
}

/**
 * @param {string} target
 * @param {string} name
 */
async function assertTarget(target, name) {
  /** @type {import('node:fs').Stats | undefined} */
  let st;
  try {
    st = await fs.stat(target);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory()) throw new Error(`refuses: ${name} is not an empty directory`);
  const entries = await fs.readdir(target);
  if (entries.length > 0) throw new Error(`refuses: ${name} is not empty`);
}

/**
 * Make the files of a new project, or of a single agent. Installs nothing.
 * @param {{ parent: string, name: string, agent?: boolean }} opts
 * @returns {Promise<string>} the new folder
 */
export async function createFiles({ parent, name, agent = false }) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`invalid name: ${name ?? ''}`);
  const target = path.resolve(parent, name);
  await assertTarget(target, name);
  const template = agent ? 'template' : 'template-project';
  await copyTemplate(path.join(packageDir, template), target, { name, version: VERSION });
  return target;
}

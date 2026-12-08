import fs from 'node:fs/promises';
import path from 'node:path';

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** @type {Record<string, { folder: string, file: string, template: string }>} */
const KINDS = {
  tool: { folder: 'tools', file: 'tool.mjs', template: 'tool.mjs.tpl' },
  skill: { folder: 'skills', file: 'SKILL.md', template: 'SKILL.md.tpl' },
  workflow: { folder: 'workflows', file: 'workflow.mjs', template: 'workflow.mjs.tpl' },
};

/**
 * @param {{ dir: string, kind: string, name: string }} opts
 * @returns {Promise<number>}
 */
export async function newCommand({ dir, kind, name }) {
  const spec = KINDS[kind];
  if (!spec) {
    console.error('expected tool, skill, or workflow');
    return 1;
  }
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    console.error('name must match /^[a-z][a-z0-9-]{0,63}$/');
    return 1;
  }

  const destDir = path.join(dir, spec.folder, name);
  try {
    await fs.access(destDir);
    console.error(`${spec.folder}/${name} already exists`);
    return 1;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
  }

  const templateUrl = new URL(`../templates/${spec.template}`, import.meta.url);
  const template = await fs.readFile(templateUrl, 'utf8');
  const body = template.replaceAll('{{name}}', name);
  await fs.mkdir(destDir, { recursive: true });
  const dest = path.join(destDir, spec.file);
  await fs.writeFile(dest, body);
  console.log(`Created ${path.relative(dir, dest)}`);
  return 0;
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { isProject, loadProject } from '@pipeotter/runtime/internal';
import { refuseProject } from './inside.mjs';

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** @type {Record<string, { folder: string, file: string, template: string }>} */
const KINDS = {
  tool: { folder: 'tools', file: 'tool.mjs', template: 'tool.mjs.tpl' },
  skill: { folder: 'skills', file: 'SKILL.md', template: 'SKILL.md.tpl' },
  workflow: { folder: 'workflows', file: 'workflow.mjs', template: 'workflow.mjs.tpl' },
};

/** What a project is made of; the others above are parts of one agent. */
const PROJECT_KINDS = {
  agent: { folder: 'agents', file: 'AGENT.md', template: 'AGENT.md.tpl' },
  pipeline: { folder: 'pipelines', template: 'pipeline.yaml.tpl' },
};

/** @param {string} file A link counts, even one that points nowhere. */
async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    return false;
  }
}

/**
 * @param {string} template
 * @param {Record<string, string>} values
 */
async function render(template, values) {
  let text = await fs.readFile(new URL(`../templates/${template}`, import.meta.url), 'utf8');
  for (const [key, value] of Object.entries(values)) text = text.replaceAll(`{{${key}}}`, value);
  return text;
}

/**
 * @param {{ dir: string, kind: string, name: string }} opts
 * @returns {Promise<number>}
 */
export async function newCommand({ dir, kind, name }) {
  const inProject = Object.hasOwn(PROJECT_KINDS, kind);
  if (!inProject && !Object.hasOwn(KINDS, kind)) {
    const kinds = (await isProject(dir))
      ? 'tool, skill, workflow, agent, or pipeline'
      : 'tool, skill, or workflow';
    console.error(`expected ${kinds}`);
    return 1;
  }
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    console.error('name must match /^[a-z][a-z0-9-]{0,63}$/');
    return 1;
  }

  if (inProject) {
    if (!(await isProject(dir))) {
      console.error('not a pipeline project');
      return 1;
    }
    if (kind === 'pipeline') return newPipeline(dir, name);
  } else if (await refuseProject(dir)) {
    return 1;
  }

  const spec = inProject ? PROJECT_KINDS.agent : KINDS[kind];
  const destDir = path.join(dir, spec.folder, name);
  if (await exists(destDir)) {
    console.error(`${spec.folder}/${name} already exists`);
    return 1;
  }
  return create(dir, path.join(destDir, spec.file), await render(spec.template, { name }));
}

/**
 * A pipeline needs an agent to be valid, so it starts with the first one there is.
 * @param {string} dir
 * @param {string} name
 * @returns {Promise<number>}
 */
async function newPipeline(dir, name) {
  const { folder, template } = PROJECT_KINDS.pipeline;
  for (const file of [`${name}.yaml`, `${name}.yml`]) {
    if (await exists(path.join(dir, folder, file))) {
      console.error(`${folder}/${file} already exists`);
      return 1;
    }
  }
  const [agent] = (await loadProject(dir)).agents.keys();
  if (!agent) {
    console.error('add an agent first: pipeotter new agent <name>');
    return 1;
  }
  const dest = path.join(dir, folder, `${name}.yaml`);
  return create(dir, dest, await render(template, { name, agent }));
}

/**
 * @param {string} dir
 * @param {string} dest
 * @param {string} body
 * @returns {Promise<number>}
 */
async function create(dir, dest, body) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    // Never through a link to somewhere else, and never over a file.
    await fs.writeFile(dest, body, { flag: 'wx' });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
    console.error(`${path.relative(dir, dest)} already exists`);
    return 1;
  }
  console.log(`Created ${path.relative(dir, dest)}`);
  return 0;
}

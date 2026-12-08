import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfig } from '../config.mjs';
import { loadAgentMd } from './agent-md.mjs';
import { loadSkills } from './skills.mjs';
import { loadTools } from './tools.mjs';
import { loadWorkflows } from './workflows.mjs';

/**
 * @typedef {Object} Agent
 * @property {string} dir
 * @property {{ format: unknown, name: unknown, brains: { maker: unknown, checker: unknown, fast: unknown } }} meta
 * @property {string} identity
 * @property {Record<string, unknown>} config
 * @property {Map<string, *>} tools
 * @property {Map<string, import('./skills.mjs').Skill>} skills
 * @property {Map<string, *>} workflows
 * @property {string[]} problems
 */

/**
 * @param {string} dir
 */
async function loadConfig(dir) {
  const file = path.join(dir, 'agent.config.mjs');
  /** @type {import('node:fs').Stats} */
  let st;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return resolveConfig();
    }
    throw err;
  }
  const href = `${pathToFileURL(file).href}?v=${st.mtimeMs}`;
  const mod = await import(href);
  return resolveConfig(mod.default ?? {});
}

/**
 * Load an agent folder. Content problems are recorded on `problems` and do not throw.
 * @param {string} dir
 * @returns {Promise<Agent>}
 */
export async function loadAgent(dir) {
  const resolved = path.resolve(dir);
  const md = await loadAgentMd(resolved);
  const config = await loadConfig(resolved);
  const tools = await loadTools(resolved);
  const skills = await loadSkills(resolved);
  const workflows = await loadWorkflows(resolved);

  return {
    dir: resolved,
    meta: md.meta,
    identity: md.identity,
    config,
    tools: tools.tools,
    skills: skills.skills,
    workflows: workflows.workflows,
    problems: [
      ...md.problems,
      ...tools.problems,
      ...skills.problems,
      ...workflows.problems,
    ],
  };
}

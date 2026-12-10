import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfig } from '../config.mjs';
import { loadAgentMd } from './agent-md.mjs';
import { loadSkills } from './skills.mjs';
import { loadTools } from './tools.mjs';
import { loadWorkflows } from './workflows.mjs';

/**
 * @param {unknown} err
 */
function errorText(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * @typedef {Object} Agent
 * @property {string} dir
 * @property {{ format: unknown, name: unknown, brains: { maker: unknown, checker: unknown, fast: unknown } }} meta
 * @property {string} identity
 * @property {Record<string, unknown>} config Resolved config (defaults merged).
 * @property {Record<string, unknown>} rawConfig Default export of agent.config.mjs exactly as the user wrote it, or {}.
 * @property {Map<string, *>} tools
 * @property {Map<string, string>} [toolFiles] Absolute source path of each tool, by tool name.
 * @property {Map<string, import('./skills.mjs').Skill>} skills
 * @property {Map<string, *>} workflows
 * @property {string[]} problems
 */

/**
 * @param {string} dir
 * @returns {Promise<{ config: Record<string, unknown>, rawConfig: Record<string, unknown>, problems: string[] }>}
 */
async function loadConfig(dir) {
  const file = path.join(dir, 'agent.config.mjs');
  /** @type {import('node:fs').Stats} */
  let st;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return { config: resolveConfig(), rawConfig: {}, problems: [] };
    }
    throw err;
  }
  try {
    const href = `${pathToFileURL(file).href}?v=${st.mtimeMs}`;
    const mod = await import(href);
    const rawConfig = mod.default ?? {};
    return { config: resolveConfig(rawConfig), rawConfig, problems: [] };
  } catch (err) {
    return {
      config: resolveConfig(),
      rawConfig: {},
      problems: [`agent.config.mjs: ${errorText(err)}`],
    };
  }
}

/**
 * Load an agent folder. Content problems are recorded on `problems` and do not throw.
 * @param {string} dir
 * @returns {Promise<Agent>}
 */
export async function loadAgent(dir) {
  const resolved = path.resolve(dir);
  const md = await loadAgentMd(resolved);
  const { config, rawConfig, problems: configProblems } = await loadConfig(resolved);
  const tools = await loadTools(resolved);
  const skills = await loadSkills(resolved);
  const workflows = await loadWorkflows(resolved);

  return {
    dir: resolved,
    meta: md.meta,
    identity: md.identity,
    config,
    rawConfig,
    tools: tools.tools,
    toolFiles: tools.files,
    skills: skills.skills,
    workflows: workflows.workflows,
    problems: [
      ...md.problems,
      ...configProblems,
      ...tools.problems,
      ...skills.problems,
      ...workflows.problems,
    ],
  };
}

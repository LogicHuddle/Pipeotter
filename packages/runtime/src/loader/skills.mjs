import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import { disk, versionOf } from './disk.mjs';

const HANDS = new Set(['none', 'files']);
const STRATEGIES = new Set(['plan-and-act', 'freeform']);

/**
 * @typedef {Object} Skill
 * @property {string} name
 * @property {string} description
 * @property {string} body
 * @property {string} dir
 * @property {string[]} tools
 * @property {'none' | 'files'} hands
 * @property {{ maker?: string, checker?: string }} brains
 * @property {'plan-and-act' | 'freeform'} strategy
 * @property {string[]} scripts
 * @property {string} version Changes with the text of SKILL.md.
 */

/**
 * @param {unknown} err
 */
function errorText(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function parseTools(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string');
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return [];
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
 * @param {string} skillDir
 * @returns {Promise<string[]>}
 */
async function listScripts(skillDir) {
  const scriptsRoot = path.join(skillDir, 'scripts');
  /** @type {string[]} */
  const found = [];

  /**
   * @param {string} abs
   * @param {string} rel
   */
  async function walk(abs, rel) {
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      const next = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        await walk(next, relPath);
      } else if (ent.isFile()) {
        found.push(`scripts/${relPath}`);
      }
    }
  }

  await walk(scriptsRoot, '');
  found.sort();
  return found;
}

/**
 * @param {string} dir
 * @param {import('./disk.mjs').Disk} [from]
 * @returns {Promise<{ skills: Map<string, Skill>, problems: string[] }>}
 */
export async function loadSkills(dir, from = disk) {
  /** @type {Map<string, Skill>} */
  const skills = new Map();
  /** @type {string[]} */
  const problems = [];
  const root = path.join(dir, 'skills');

  for (const folder of await childDirs(root)) {
    const skillDir = path.join(root, folder);
    const file = path.join(skillDir, 'SKILL.md');
    /** @type {string} */
    let raw;
    try {
      raw = await from.read(file);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') continue;
      throw err;
    }

    /** @type {import('gray-matter').GrayMatterFile<string>} */
    let parsed;
    try {
      parsed = matter(raw);
    } catch (err) {
      problems.push(`skills/${folder}: invalid frontmatter (${errorText(err)})`);
      continue;
    }

    const data =
      parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
    const name = data.name;
    const description = data.description;
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      typeof description !== 'string' ||
      description.length === 0
    ) {
      problems.push(`skills/${folder}: missing name/description`);
      continue;
    }

    /** @type {string[]} */
    const fieldProblems = [];
    if (name !== folder) {
      fieldProblems.push(
        `skills/${folder}: name "${name}" differs from folder name`,
      );
    }

    let hands = /** @type {'none' | 'files'} */ ('none');
    if (data.hands !== undefined && data.hands !== null) {
      if (typeof data.hands === 'string' && HANDS.has(data.hands)) {
        hands = /** @type {'none' | 'files'} */ (data.hands);
      } else {
        fieldProblems.push(
          `skills/${folder}: invalid hands "${String(data.hands)}"`,
        );
      }
    }

    let strategy = /** @type {'plan-and-act' | 'freeform'} */ ('plan-and-act');
    if (data.strategy !== undefined && data.strategy !== null) {
      if (typeof data.strategy === 'string' && STRATEGIES.has(data.strategy)) {
        strategy = /** @type {'plan-and-act' | 'freeform'} */ (data.strategy);
      } else {
        fieldProblems.push(
          `skills/${folder}: invalid strategy "${String(data.strategy)}"`,
        );
      }
    }

    if (fieldProblems.length > 0) {
      problems.push(...fieldProblems);
      continue;
    }

    /** @type {{ maker?: string, checker?: string }} */
    const brains = {};
    if (
      data.brains &&
      typeof data.brains === 'object' &&
      !Array.isArray(data.brains)
    ) {
      const brainsIn = /** @type {Record<string, unknown>} */ (data.brains);
      if (brainsIn.maker != null) brains.maker = String(brainsIn.maker);
      if (brainsIn.checker != null) brains.checker = String(brainsIn.checker);
    }

    skills.set(name, {
      name,
      description,
      body: String(parsed.content ?? '').trim(),
      dir: skillDir,
      tools: parseTools(data.tools),
      hands,
      brains,
      strategy,
      scripts: await listScripts(skillDir),
      version: versionOf(raw),
    });
  }

  return { skills, problems };
}

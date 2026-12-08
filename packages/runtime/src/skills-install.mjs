import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import matter from 'gray-matter';

const execFileAsync = promisify(execFile);

const NOT_A_SKILL =
  'not a skill: SKILL.md with name and description required';

/**
 * @param {string} source
 */
function isGitUrl(source) {
  return (
    /^https?:\/\//i.test(source) ||
    /^git@/.test(source) ||
    /^git:\/\//.test(source) ||
    /^ssh:\/\//.test(source)
  );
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
 * @returns {Promise<string>}
 */
async function resolveSkillSourceDir(dir) {
  const rootSkill = path.join(dir, 'SKILL.md');
  try {
    await fs.access(rootSkill);
    return dir;
  } catch {
    /** @type {import('node:fs').Dirent[]} */
    const entries = await fs.readdir(dir, { withFileTypes: true });
    /** @type {string[]} */
    const withSkill = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const nested = path.join(dir, ent.name, 'SKILL.md');
      try {
        await fs.access(nested);
        withSkill.push(path.join(dir, ent.name));
      } catch {
        // no SKILL.md in this child
      }
    }
    if (withSkill.length === 1) return withSkill[0];
    throw new Error(NOT_A_SKILL);
  }
}

/**
 * @param {string} skillDir
 * @returns {Promise<{ name: string }>}
 */
async function readSkillMeta(skillDir) {
  const raw = await fs.readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
  let parsed;
  try {
    parsed = matter(raw);
  } catch {
    throw new Error(NOT_A_SKILL);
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
    throw new Error(NOT_A_SKILL);
  }
  return { name };
}

/**
 * @param {string} src
 * @param {string} dest
 */
async function copyTreeNoSymlinks(src, dest) {
  const st = await fs.lstat(src);
  if (st.isSymbolicLink()) return;

  if (st.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    /** @type {import('node:fs').Dirent[]} */
    const entries = await fs.readdir(src, { withFileTypes: true });
    for (const ent of entries) {
      await copyTreeNoSymlinks(
        path.join(src, ent.name),
        path.join(dest, ent.name),
      );
    }
    return;
  }

  if (st.isFile()) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  }
}

/**
 * @param {string} url
 * @returns {Promise<string>}
 */
async function cloneToTemp(url) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-skill-clone-'));
  try {
    await execFileAsync('git', ['clone', '--depth', '1', url, tmp], {
      encoding: 'utf8',
    });
    return tmp;
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

/**
 * @param {string} skillName
 * @param {string} scriptRel
 */
function toolNameForScript(skillName, scriptRel) {
  const base = path.basename(scriptRel, path.extname(scriptRel));
  let name = `${skillName}-${base}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  name = name.replace(/^-+/, '').replace(/-+$/, '');
  if (name.length === 0) name = `${skillName}-script`;
  if (!/^[a-z]/.test(name)) name = `x-${name}`;
  if (name.length > 64) name = name.slice(0, 64).replace(/-+$/, '');
  return name;
}

/**
 * @param {string} fileName
 */
function interpreterFor(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.py') return 'python3';
  if (ext === '.sh') return 'bash';
  if (ext === '.js' || ext === '.mjs') return 'node';
  return 'bash';
}

/**
 * @param {{ agentDir: string, source: string }} opts
 * @returns {Promise<{ name: string, path: string, instructionOnly: boolean, scripts: string[] }>}
 */
export async function installSkill({ agentDir, source }) {
  /** @type {string | null} */
  let cloneDir = null;
  try {
    let sourceDir = source;
    if (isGitUrl(source)) {
      cloneDir = await cloneToTemp(source);
      sourceDir = cloneDir;
    } else {
      const st = await fs.stat(source).catch(() => null);
      if (!st?.isDirectory()) {
        throw new Error(NOT_A_SKILL);
      }
    }

    const skillSrc = await resolveSkillSourceDir(sourceDir);
    const { name } = await readSkillMeta(skillSrc);
    const dest = path.join(agentDir, 'skills', name);

    try {
      await fs.access(dest);
      throw new Error(`skill "${name}" is already installed`);
    } catch (err) {
      if (
        err instanceof Error &&
        err.message === `skill "${name}" is already installed`
      ) {
        throw err;
      }
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
        throw err;
      }
    }

    await copyTreeNoSymlinks(skillSrc, dest);
    const scripts = await listScripts(dest);
    return {
      name,
      path: dest,
      instructionOnly: scripts.length === 0,
      scripts,
    };
  } finally {
    if (cloneDir) {
      await fs.rm(cloneDir, { recursive: true, force: true });
    }
  }
}

/**
 * @param {{ agentDir: string, skillName: string, script: string }} opts
 * @returns {Promise<{ toolName: string, toolDir: string }>}
 */
export async function scaffoldToolFromScript({ agentDir, skillName, script }) {
  const skillDir = path.join(agentDir, 'skills', skillName);
  const scriptPath = path.join(skillDir, script);
  try {
    await fs.access(scriptPath);
  } catch {
    throw new Error(`script not found: ${script}`);
  }

  const toolName = toolNameForScript(skillName, script);
  const toolDir = path.join(agentDir, 'tools', toolName);
  const fileName = path.basename(script);

  await fs.mkdir(toolDir, { recursive: true });
  await fs.copyFile(scriptPath, path.join(toolDir, fileName));

  const interpreter = interpreterFor(fileName);
  const toolSource = `// REVIEW REQUIRED: generated from skill script ${script}. Check what it does,
// tighten the input schema, and confirm \`reversible\` before using.
import { fileURLToPath } from 'node:url';
import { defineTool, z } from '@logichuddle/doot-runtime';
export default defineTool({
  name: '${toolName}',
  description: 'Runs ${script} from skill ${skillName}. Review before use.',
  inputSchema: z.object({ args: z.array(z.string()).default([]) }),
  reversible: false,
  async run({ args, sh }) {
    const file = fileURLToPath(new URL('./${fileName}', import.meta.url));
    const r = await sh('${interpreter}', [file, ...args.args]);
    if (r.code !== 0) throw new Error(r.stderr || 'script failed');
    return { stdout: r.stdout };
  },
});
`;

  await fs.writeFile(path.join(toolDir, 'tool.mjs'), toolSource);
  return { toolName, toolDir };
}
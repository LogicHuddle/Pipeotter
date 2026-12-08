import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @param {string} baseDir
 * @param {string} target
 * @returns {Promise<string | null>}
 */
async function canonicalTarget(baseDir, target) {
  const resolved = path.resolve(baseDir, target);
  let probe = resolved;
  let suffix = '';

  while (true) {
    try {
      await fs.access(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return null;
      }
      suffix = suffix ? path.join(path.basename(probe), suffix) : path.basename(probe);
      probe = parent;
    }
  }

  const realProbe = await fs.realpath(probe);
  return suffix ? path.join(realProbe, suffix) : realProbe;
}

/**
 * @param {{ root: string }} options
 */
export function createBench({ root }) {
  const benchRoot = path.resolve(root);

  /**
   * @param {string} baseDir
   * @param {string} target
   * @returns {Promise<boolean>}
   */
  async function contains(baseDir, target) {
    const result = await canonicalTarget(baseDir, target);
    if (result === null) {
      return false;
    }
    const baseReal = await fs.realpath(baseDir);
    const rel = path.relative(baseReal, result);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  return {
    async forJob(runId) {
      const dir = path.join(benchRoot, 'jobs', runId);
      await fs.mkdir(dir, { recursive: true });
      return dir;
    },

    async forChat(chatId) {
      const dir = path.join(benchRoot, 'chats', chatId);
      await fs.mkdir(dir, { recursive: true });
      const active = path.join(dir, '.active');
      const now = new Date();
      await fs.writeFile(active, '');
      await fs.utimes(active, now, now);
      return dir;
    },

    async remove(dir) {
      if (!(await contains(benchRoot, dir))) {
        throw new Error('path outside bench');
      }
      await fs.rm(dir, { recursive: true, force: true });
    },

    async sweepChats({ idleMs, now = Date.now() }) {
      const chatsDir = path.join(benchRoot, 'chats');
      let entries;
      try {
        entries = await fs.readdir(chatsDir, { withFileTypes: true });
      } catch {
        return [];
      }

      const removed = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const chatDir = path.join(chatsDir, entry.name);
        const activePath = path.join(chatDir, '.active');
        let mtimeMs;
        try {
          const st = await fs.stat(activePath);
          mtimeMs = st.mtimeMs;
        } catch {
          continue;
        }
        if (now - mtimeMs >= idleMs) {
          await fs.rm(chatDir, { recursive: true, force: true });
          removed.push(chatDir);
        }
      }
      return removed;
    },

    contains,
  };
}
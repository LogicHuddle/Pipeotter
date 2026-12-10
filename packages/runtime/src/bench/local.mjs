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

  /**
   * Mark a folder as active now (its `.active` mtime is "last activity").
   * @param {string} dir
   */
  async function touch(dir) {
    const active = path.join(dir, '.active');
    const now = new Date();
    await fs.writeFile(active, '');
    await fs.utimes(active, now, now);
  }

  return {
    async forJob(runId) {
      const dir = path.join(benchRoot, 'jobs', runId);
      await fs.mkdir(dir, { recursive: true });
      await touch(dir);
      return dir;
    },

    async forChat(chatId) {
      if (typeof chatId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(chatId)) {
        throw new Error('invalid chat id');
      }
      const dir = path.join(benchRoot, 'chats', chatId);
      await fs.mkdir(dir, { recursive: true });
      await touch(dir);
      return dir;
    },

    touch,

    async remove(dir) {
      if (!(await contains(benchRoot, dir))) {
        throw new Error('path outside bench');
      }
      await fs.rm(dir, { recursive: true, force: true });
    },

    /**
     * Remove `jobs/*` and `chats/*` folders whose `.active` mtime (or the
     * folder's own mtime when `.active` is missing) is older than `keepDays`.
     * Only direct children of those two folders are touched. Does nothing
     * unless `keepDays` is a finite number above zero.
     * @param {{ keepDays: number, now?: number }} options
     * @returns {Promise<string[]>}
     */
    async sweep({ keepDays, now = Date.now() }) {
      if (typeof keepDays !== 'number' || !Number.isFinite(keepDays) || keepDays <= 0) return [];
      const maxAgeMs = keepDays * 86_400_000;
      const removed = [];
      for (const group of ['jobs', 'chats']) {
        const groupDir = path.join(benchRoot, group);
        let entries;
        try {
          entries = await fs.readdir(groupDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const dir = path.join(groupDir, entry.name);
          let mtimeMs;
          try {
            mtimeMs = (await fs.stat(path.join(dir, '.active'))).mtimeMs;
          } catch {
            try {
              mtimeMs = (await fs.stat(dir)).mtimeMs;
            } catch {
              continue;
            }
          }
          if (now - mtimeMs > maxAgeMs) {
            await fs.rm(dir, { recursive: true, force: true });
            removed.push(dir);
          }
        }
      }
      return removed;
    },

    contains,
  };
}
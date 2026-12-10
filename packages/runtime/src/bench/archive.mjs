import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const BLOCK = 512;

/**
 * Walk `dir` and return the relative POSIX paths of regular files, sorted.
 * Uses lstat semantics (`withFileTypes`), so symlinks are never followed or
 * listed; the top-level `.active` marker is skipped.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function walk(dir) {
  /** @type {string[]} */
  const out = [];
  /**
   * @param {string} rel
   */
  async function visit(rel) {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(child);
      } else if (entry.isFile() && child !== '.active') {
        out.push(child);
      }
    }
  }
  await visit('');
  return out.sort();
}

/**
 * List the regular files under a run folder.
 * @param {string} dir
 * @returns {Promise<Array<{ path: string, size: number }>>}
 */
export async function listFiles(dir) {
  const files = [];
  for (const rel of await walk(dir)) {
    try {
      const stat = await fs.lstat(path.join(dir, rel));
      if (stat.isFile()) files.push({ path: rel, size: stat.size });
    } catch {
      // vanished between readdir and lstat (e.g. swept): skip it
    }
  }
  return files;
}

/**
 * @param {Buffer} header
 * @param {number} offset
 * @param {number} length
 * @param {string} value
 */
function put(header, offset, length, value) {
  header.write(value, offset, length, 'latin1');
}

/**
 * @param {number} n
 * @param {number} width  field width including the trailing NUL
 */
function octal(n, width) {
  return n.toString(8).padStart(width - 1, '0');
}

/**
 * Split a path into ustar name/prefix, or null when it cannot fit.
 * @param {string} rel
 * @returns {{ name: string, prefix: string } | null}
 */
function splitPath(rel) {
  if (Buffer.byteLength(rel) <= 100) return { name: rel, prefix: '' };
  for (let i = 0; i < rel.length; i += 1) {
    if (rel[i] !== '/') continue;
    const prefix = rel.slice(0, i);
    const name = rel.slice(i + 1);
    if (Buffer.byteLength(prefix) > 155) break;
    if (name && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  return null;
}

/**
 * @param {{ name: string, prefix: string }} parts
 * @param {number} size
 * @param {number} mtime  seconds
 */
function header(parts, size, mtime) {
  const h = Buffer.alloc(BLOCK);
  put(h, 0, 100, parts.name);
  put(h, 100, 8, '0000644\0');
  put(h, 108, 8, '0000000\0');
  put(h, 116, 8, '0000000\0');
  put(h, 124, 12, `${octal(size, 12)}\0`);
  put(h, 136, 12, `${octal(mtime, 12)}\0`);
  put(h, 148, 8, '        ');
  put(h, 156, 1, '0');
  put(h, 257, 6, 'ustar\0');
  put(h, 263, 2, '00');
  put(h, 345, 155, parts.prefix);
  let sum = 0;
  for (const byte of h) sum += byte;
  put(h, 148, 8, `${octal(sum, 7)}\0 `);
  return h;
}

/**
 * @param {Buffer[]} chunks
 * @param {{ name: string, prefix: string }} parts
 * @param {Buffer} data
 * @param {number} mtime
 */
function addEntry(chunks, parts, data, mtime) {
  chunks.push(header(parts, data.length, mtime), data);
  const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
  if (pad) chunks.push(Buffer.alloc(pad));
}

/**
 * Pack the regular files under `dir` into a gzipped ustar archive. Paths that
 * cannot fit the name/prefix fields are skipped and listed in `SKIPPED.txt`.
 * @param {string} dir
 * @returns {Promise<Buffer>}
 */
export async function tarGz(dir) {
  /** @type {Buffer[]} */
  const chunks = [];
  /** @type {string[]} */
  const skipped = [];
  for (const rel of await walk(dir)) {
    const parts = splitPath(rel);
    if (!parts) {
      skipped.push(rel);
      continue;
    }
    let data;
    let mtime;
    try {
      const full = path.join(dir, rel);
      const stat = await fs.lstat(full);
      if (!stat.isFile()) continue;
      data = await fs.readFile(full);
      mtime = Math.floor(stat.mtimeMs / 1000);
    } catch {
      continue;
    }
    addEntry(chunks, parts, data, mtime);
  }
  if (skipped.length > 0) {
    addEntry(
      chunks,
      { name: 'SKIPPED.txt', prefix: '' },
      Buffer.from(`${skipped.join('\n')}\n`),
      Math.floor(Date.now() / 1000),
    );
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return zlib.gzipSync(Buffer.concat(chunks));
}

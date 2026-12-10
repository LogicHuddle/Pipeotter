#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_DIRS = ['runtime', 'testing', 'brain-claude-code', 'cli', 'create-agent'];
const TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * Check that a release tag matches the version of every published package.
 * @param {string} rootDir repository root
 * @param {string} tag git tag, e.g. v1.2.3
 * @returns {Promise<{ok: true, version: string} | {ok: false, message: string}>}
 */
export async function checkTag(rootDir, tag) {
  const m = TAG_RE.exec(tag ?? '');
  if (!m) return { ok: false, message: `tag "${tag}" must look like v<x.y.z>` };
  for (const d of PACKAGE_DIRS) {
    const pkg = JSON.parse(await readFile(path.join(rootDir, 'packages', d, 'package.json'), 'utf8'));
    if (pkg.version !== m[1]) {
      return { ok: false, message: `tag ${tag} does not match ${pkg.name} version ${pkg.version}` };
    }
  }
  return { ok: true, version: m[1] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = await checkTag(root, process.argv[2]);
  if (!r.ok) {
    console.error(r.message);
    process.exit(1);
  }
  console.log(r.version);
}

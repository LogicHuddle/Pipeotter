#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const PACKAGE_DIRS = ['brain-claude-code', 'cli', 'create-agent', 'runtime', 'testing'];

/**
 * Is this dependency one of the packages released from this repository?
 * @param {string} name
 */
export function isOwnPackage(name) {
  return name === 'pipeotter' || name === 'create-pipeotter' || name.startsWith('@pipeotter/');
}

/**
 * Set one version across every package, internal dependency pin, the
 * scaffolder's VERSION constant and the template Dockerfile base image tag.
 * This function only rewrites files. Run as a command (`node scripts/set-version.mjs <version>`)
 * the script also runs `npm install --package-lock-only` afterwards so package-lock.json follows.
 * @param {string} rootDir repository root
 * @param {string} version semver, e.g. 1.2.3 or 1.2.3-rc.1
 * @returns {Promise<string[]>} paths of files that changed
 */
export async function setVersion(rootDir, version) {
  if (!VERSION_RE.test(version)) throw new Error(`invalid version "${version}"`);
  const changed = [];

  const rewrite = async (file, fn) => {
    const full = path.join(rootDir, file);
    const before = await readFile(full, 'utf8');
    const after = fn(before);
    if (after !== before) {
      await writeFile(full, after);
      changed.push(full);
    }
  };

  const pinDeps = (pkg) => {
    for (const field of ['dependencies', 'devDependencies']) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        if (isOwnPackage(name) && !pkg[field][name].includes('{{')) pkg[field][name] = version;
      }
    }
  };
  const editJson = (setOwnVersion) => (text) => {
    const pkg = JSON.parse(text);
    if (setOwnVersion) pkg.version = version;
    pinDeps(pkg);
    return JSON.stringify(pkg, null, 2) + '\n';
  };

  for (const d of PACKAGE_DIRS) await rewrite(`packages/${d}/package.json`, editJson(true));
  await rewrite('packages/create-agent/template/package.json', editJson(false));
  await rewrite('examples/hello-agent/package.json', editJson(true));
  await rewrite('packages/create-agent/src/index.mjs', (t) =>
    t.replace(/^const VERSION = '[^']*';/m, `const VERSION = '${version}';`));
  await rewrite('packages/create-agent/template/Dockerfile', (t) =>
    t.replace(/^FROM ghcr\.io\/logichuddle\/pipeotter-base:\S+$/m, `FROM ghcr.io/logichuddle/pipeotter-base:${version}`));
  return changed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    for (const f of await setVersion(root, process.argv[2] ?? '')) console.log(f);
    const lock = spawnSync('npm', ['install', '--package-lock-only'], { cwd: root, stdio: 'inherit' });
    if (lock.status !== 0) throw new Error('npm install --package-lock-only failed');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

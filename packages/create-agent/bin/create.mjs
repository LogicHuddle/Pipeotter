#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeProblem } from '../src/node-version.mjs';

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION = '0.1.0';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} name
 * @returns {boolean}
 */
function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * @param {string} src
 * @param {string} dest
 * @param {{ name: string, version: string }} vars
 */
async function copyTemplate(src, dest, vars) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const ent of entries) {
    const from = path.join(src, ent.name);
    const outName = ent.name === 'gitignore' ? '.gitignore' : ent.name;
    const to = path.join(dest, outName);
    if (ent.isDirectory()) {
      await copyTemplate(from, to, vars);
    } else if (ent.isFile()) {
      const raw = await fs.readFile(from, 'utf8');
      const text = raw
        .replaceAll('{{name}}', vars.name)
        .replaceAll('{{version}}', vars.version);
      await fs.writeFile(to, text);
    }
  }
}

/**
 * @param {string} target
 * @param {string} name
 */
async function assertTarget(target, name) {
  /** @type {import('node:fs').Stats | undefined} */
  let st;
  try {
    st = await fs.stat(target);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory()) {
    fail(`refuses: ${name} is not an empty directory`);
  }
  const entries = await fs.readdir(target);
  if (entries.length > 0) {
    fail(`refuses: ${name} is not empty`);
  }
}

/**
 * @param {string} name
 */
function createdMessage(name) {
  return `Created ${name}.
Next:
  cd ${name}
  npm install
  npx pipeotter doctor
  npx pipeotter dev
`;
}

const problem = nodeProblem();
if (problem) fail(problem);

const args = process.argv.slice(2);
const unknown = args.find((arg) => arg.startsWith('-') && arg !== '--agent');
if (unknown) fail(`unknown option: ${unknown}`);
const [name, ...rest] = args.filter((arg) => arg !== '--agent');
if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
if (!validName(name)) {
  fail(`invalid name: ${name ?? ''}`);
}

const target = path.resolve(process.cwd(), name);
await assertTarget(target, name);
const template = args.includes('--agent') ? 'template' : 'template-project';
await copyTemplate(path.join(packageDir, template), target, { name, version: VERSION });
process.stdout.write(createdMessage(name));

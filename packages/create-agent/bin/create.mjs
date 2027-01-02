#!/usr/bin/env node
import { createFiles } from '../src/index.mjs';
import { nodeProblem } from '../src/node-version.mjs';

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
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
try {
  await createFiles({ parent: process.cwd(), name, agent: args.includes('--agent') });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
process.stdout.write(createdMessage(name));

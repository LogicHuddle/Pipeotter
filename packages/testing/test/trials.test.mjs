import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { start } from '@logichuddle/doot-runtime';
import { copyFixture, defineTrial, runTrials } from '../src/index.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtureDir = path.join(repoRoot, 'packages/runtime/test/fixtures/agent-basic');
const scriptPath = path.join(repoRoot, 'examples/hello-agent/test/mock-script.json');

/**
 * @param {import('node:test').TestContext} t
 */
async function prepareAgent(t) {
  const dir = await copyFixture(fixtureDir);
  await fs.symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
  await fs.writeFile(
    path.join(dir, 'agent.config.mjs'),
    `import { defineConfig } from '@logichuddle/doot-runtime';
export default defineConfig({ port: 0, bench: { keepJobs: false } });
`,
  );
  await fs.rm(path.join(dir, 'trials'), { recursive: true, force: true });
  return dir;
}

/**
 * @param {string} dir
 * @param {string} file
 * @param {string} body
 */
async function writeTrial(dir, file, body) {
  const trialsDir = path.join(dir, 'trials');
  await fs.mkdir(trialsDir, { recursive: true });
  await fs.writeFile(path.join(trialsDir, file), body);
}

test('passing and failing trials reported', async (t) => {
  const dir = await prepareAgent(t);
  await writeTrial(
    dir,
    'ok.trial.mjs',
    `import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'passes',
  request: 'Please greet Asha',
  expect: (output) => /asha/i.test(output.answer),
});`,
  );
  await writeTrial(
    dir,
    'bad.trial.mjs',
    `import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'fails expectation',
  request: 'Please greet Asha',
  expect: () => false,
});`,
  );

  const report = await runTrials({
    dir,
    start,
    env: { DOOT_MOCK_BRAIN: scriptPath, DOOT_LOG: 'error' },
  });

  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.results.length, 2);
  const pass = report.results.find((row) => row.name === 'passes');
  const fail = report.results.find((row) => row.name === 'fails expectation');
  assert.equal(pass?.ok, true);
  assert.equal(fail?.ok, false);
  assert.equal(fail?.message, 'expectation returned false');
  assert.equal(typeof pass?.runId, 'string');
  assert.equal(typeof pass?.costUsd, 'number');
});

test('string return becomes message', async (t) => {
  const dir = await prepareAgent(t);
  await writeTrial(
    dir,
    'msg.trial.mjs',
    `import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'string message',
  request: 'Please greet Asha',
  expect: () => 'custom failure text',
});`,
  );

  const report = await runTrials({
    dir,
    start,
    env: { DOOT_MOCK_BRAIN: scriptPath, DOOT_LOG: 'error' },
  });

  assert.equal(report.failed, 1);
  assert.deepEqual(report.results, [
    {
      name: 'string message',
      ok: false,
      message: 'custom failure text',
      runId: report.results[0].runId,
      costUsd: report.results[0].costUsd,
    },
  ]);
});

test('waiting run fails clearly', async (t) => {
  const dir = await prepareAgent(t);
  await writeTrial(
    dir,
    'wait.trial.mjs',
    `import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'needs signoff',
  workflow: 'note-day',
  input: { topic: 'tea' },
  expect: () => true,
});`,
  );

  const report = await runTrials({
    dir,
    start,
    env: { DOOT_MOCK_BRAIN: scriptPath, DOOT_LOG: 'error' },
  });

  assert.equal(report.failed, 1);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].ok, false);
  assert.equal(report.results[0].message, 'run is waiting for signoff');
});

test('defineTrial requires exactly one of request or workflow', () => {
  assert.throws(
    () => defineTrial({ name: 'x', expect: () => true }),
    /exactly one of request or workflow/,
  );
  assert.throws(
    () => defineTrial({ name: 'x', request: 'a', workflow: 'b', expect: () => true }),
    /exactly one of request or workflow/,
  );
});
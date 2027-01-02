import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadProject, STEP_KEYS } from '@pipeotter/runtime/internal';
import { tempDir } from '@pipeotter/testing';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GUIDE = path.join(repoRoot, 'packages', 'cli', 'src', 'guide', 'new-pipeline.md');
/** A fenced block that is a whole file: the language, then `file=` and its path in a project. */
const FILE_BLOCK = /^```\w+ file=(\S+)\n([\s\S]*?)^```$/gm;

const readGuide = () => fs.readFile(GUIDE, 'utf8');

/** The project that the example files of the guide make up. */
async function loadExamples() {
  const dir = await tempDir();
  await fs.symlink(path.join(repoRoot, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'guide-examples' }));
  for (const [, file, text] of (await readGuide()).matchAll(FILE_BLOCK)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text, { flag: 'wx' });
  }
  return loadProject(dir, { env: {} });
}

test('the examples in the guide are a valid project', async () => {
  const project = await loadExamples();
  assert.deepEqual(project.problems, []);
  assert.deepEqual(project.warnings, []);
});

test('the guide shows each kind of step and file', async () => {
  const project = await loadExamples();
  const kinds = new Set([...project.pipelines.values()].flatMap((pipeline) => pipeline.steps.map((step) => step.kind)));
  assert.deepEqual([...kinds].sort(), ['approve', 'ask', 'check', 'skill', 'workflow']);
  for (const part of /** @type {const} */ (['tools', 'skills', 'workflows'])) {
    assert.ok([...project.agents.values()].some((agent) => agent[part].size > 0), part);
  }
});

test('the agents in the guide work and review with Opus', async () => {
  const { agents } = await loadExamples();
  assert.ok(agents.size > 0);
  for (const [name, { meta }] of agents) {
    assert.deepEqual(meta.brains, { maker: 'claude-code/opus', checker: 'claude-code/opus', fast: 'claude-code/haiku' }, name);
  }
  // Without these lines an agent works with Sonnet, so they must really be there.
  assert.equal((await readGuide()).match(/^ {2}maker: claude-code\/opus$/gm)?.length, agents.size);
});

test('the guide stays short enough to read in one go', async () => {
  const lines = (await readGuide()).trimEnd().split('\n').length;
  assert.ok(lines < 250, `${lines} lines`);
});

test('the guide names every key of a step', async () => {
  const guide = await readGuide();
  for (const key of STEP_KEYS) assert.ok(guide.includes(`\`${key}\``), key);
});

test('the guide warns that runs of a pipeline can write at the same time', async () => {
  const guide = await readGuide();
  assert.match(guide, /can run several times at once/);
  assert.match(guide, /no other run uses/);
});

test('the guide shows a pipeline that runs by itself, with every key it can have', async () => {
  const { pipelines } = await loadExamples();
  const found = [...pipelines.values()].filter((pipeline) => pipeline.schedule.length > 0);
  assert.equal(found.length, 1);
  assert.ok(found[0].allow.length > 0);
  assert.ok(Object.keys(found[0].schedule[0].input).length > 0);
  assert.ok(found[0].schedule[0].timezone);
  const guide = await readGuide();
  assert.match(guide, /only while Pipeotter is open and the computer is awake/);
  assert.match(guide, /Add an `approve` step only when the person asks for one/);
  assert.match(guide, /Never add `allow` by yourself/);
});

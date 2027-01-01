import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyFixture, mockBrain } from '@pipeotter/testing';
import { resolveDrivers, start } from '../src/start.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/agent-basic', import.meta.url));
const NODE_MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));

test('start returns the event log and the absolute bench root', async (t) => {
  const dir = await copyFixture(FIXTURE);
  // The copy sits outside the workspace, so its imports need a way back in.
  await fs.symlink(NODE_MODULES, path.join(dir, 'node_modules'), 'junction');
  const app = await start({ dir, drivers: [mockBrain({})], listen: false, env: {} });
  t.after(() => app.stop());

  assert.equal(typeof app.events.list, 'function');
  assert.deepEqual(app.events.list('no-such-run'), []);
  assert.equal(path.isAbsolute(app.benchRoot), true);
  assert.equal(app.benchRoot, path.resolve(dir, 'bench'));
});

const SLOW_TOOL = `
import { defineTool, z } from '@pipeotter/runtime';
export default defineTool({
  name: 'slow',
  description: 'Waits until the test lets it go on.',
  inputSchema: z.object({}),
  reversible: true, idempotent: true,
  async run() { await globalThis.slowTool(); return {}; },
});
`;

const SLOW_TWICE = `
import { defineWorkflow, z } from '@pipeotter/runtime';
export default defineWorkflow({
  meta: {
    name: 'slow-twice', description: 'Test workflow.', tools: ['slow'],
    trigger: { onRequest: true, schedule: null }, inputSchema: z.object({}),
  },
  async run({ tool }) { await tool('slow', {}); await tool('slow', {}); return { finished: true }; },
});
`;

test('stop leaves a run in flight to the next start', async (t) => {
  const dir = await copyFixture(FIXTURE);
  await fs.symlink(NODE_MODULES, path.join(dir, 'node_modules'), 'junction');
  for (const [rel, text] of [['tools/slow/tool.mjs', SLOW_TOOL], ['workflows/slow-twice/workflow.mjs', SLOW_TWICE]]) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  const calls = [];
  globalThis.slowTool = () => new Promise((resolve) => calls.push(resolve));
  t.after(() => delete globalThis.slowTool);
  const boot = () => start({ dir, drivers: [mockBrain({})], listen: false, env: {} });
  const called = async (count) => {
    const deadline = Date.now() + 5000;
    while (calls.length < count) {
      assert.ok(Date.now() < deadline, `the tool was called ${calls.length} times`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };

  const first = await boot();
  const { id } = first.runs.submit({ kind: 'workflow', name: 'slow-twice', source: 'api' });
  await called(1);
  await first.stop();
  calls[0]();
  // Long enough for the old run to end; it must neither go on nor throw.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 1);

  const app = await boot();
  t.after(() => app.stop());
  await called(2);
  calls[1]();
  await called(3);
  calls[2]();
  const deadline = Date.now() + 5000;
  while (app.runs.get(id).status !== 'done' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.deepEqual(app.runs.get(id).output, { finished: true });
});

test('resolveDrivers is exported and keeps the drivers it is given', async () => {
  const drivers = [mockBrain({})];

  assert.equal(await resolveDrivers(drivers, {}), drivers);
});

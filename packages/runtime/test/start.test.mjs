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

test('resolveDrivers is exported and keeps the drivers it is given', async () => {
  const drivers = [mockBrain({})];

  assert.equal(await resolveDrivers(drivers, {}), drivers);
});

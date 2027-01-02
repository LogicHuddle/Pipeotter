import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.mjs';

test('resolveConfig deep-merges', () => {
  assert.deepEqual(resolveConfig({ runs: { concurrency: 5 } }).runs, {
    concurrency: 5,
    maxQueue: 20,
  });
});

test('resolveConfig default keepDays 30', () => {
  assert.deepEqual(resolveConfig().bench, { keepDays: 30 });
});

test('resolveConfig reads PIPEOTTER_HOST', () => {
  assert.equal(resolveConfig({}, { PIPEOTTER_HOST: '0.0.0.0' }).host, '0.0.0.0');
});

test('public API is exactly six exports', async () => {
  const api = await import('@pipeotter/runtime');
  assert.deepEqual(Object.keys(api).sort(), [
    'defineConfig',
    'defineTool',
    'defineWorkflow',
    'start',
    'startProject',
    'z',
  ]);
});
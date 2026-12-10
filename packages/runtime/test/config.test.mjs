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

test('resolveConfig reads DOOT_HOST', () => {
  assert.equal(resolveConfig({}, { DOOT_HOST: '0.0.0.0' }).host, '0.0.0.0');
});

test('public API is exactly five exports', async () => {
  const api = await import('@logichuddle/doot-runtime');
  assert.deepEqual(Object.keys(api).sort(), [
    'defineConfig',
    'defineTool',
    'defineWorkflow',
    'start',
    'z',
  ]);
});
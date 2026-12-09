import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineTool, defineWorkflow } from '../src/define.mjs';

test('defineTool requires reversible', () => {
  assert.throws(
    () =>
      defineTool({
        name: 'a',
        description: 'd',
        inputSchema: z.object({}),
        run() {},
      }),
    /reversible/,
  );
});

test('defineTool rejects bad name', () => {
  assert.throws(
    () =>
      defineTool({
        name: 'Bad Name',
        description: 'd',
        inputSchema: z.object({}),
        reversible: true,
        run() {},
      }),
    /name/,
  );
});

test('defineTool freezes and defaults idempotent', () => {
  const t = defineTool({
    name: 'echo',
    description: 'x',
    inputSchema: z.object({}),
    reversible: true,
    run() {},
  });
  assert.equal(t.idempotent, false);
  assert.ok(Object.isFrozen(t));
});

test('defineWorkflow defaults trigger and skills', () => {
  const w = defineWorkflow({
    meta: {
      name: 'wf',
      description: 'd',
      tools: ['a'],
      inputSchema: z.object({}),
    },
    run() {},
  });
  assert.deepEqual(w.meta.trigger, { onRequest: true, schedule: null });
  assert.deepEqual(w.meta.skills, []);
});
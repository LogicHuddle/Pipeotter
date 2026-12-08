import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { BrainError } from '../../runtime/src/errors.mjs';
import { mockBrain } from '../src/mock-brain.mjs';

/**
 * @param {object} [overrides]
 */
function req(overrides = {}) {
  return {
    role: 'maker',
    model: 'sonnet',
    system: 'system',
    prompt: 'prompt',
    session: null,
    cwd: '/tmp/bench',
    hands: 'none',
    ...overrides,
  };
}

test('replays per role in order', async () => {
  const events = [];
  const brain = mockBrain({
    maker: ['one', 'two'],
    checker: ['checked'],
    fast: ['fast-1'],
  });
  assert.equal(brain.name, 'claude-code');

  const onEvent = (evt) => events.push(evt);
  const a = await brain.ask(req({ onEvent }));
  const b = await brain.ask(req({ role: 'checker', model: 'opus', onEvent }));
  const c = await brain.ask(req({ onEvent }));
  const d = await brain.ask(req({ role: 'fast', model: 'haiku', onEvent }));

  assert.equal(a.text, 'one');
  assert.equal(a.data, undefined);
  assert.equal(a.session, 'mock-session');
  assert.deepEqual(a.usage, { inputTokens: 100, outputTokens: 10, costUsd: 0.001 });
  assert.equal(b.text, 'checked');
  assert.equal(b.session, null);
  assert.equal(c.text, 'two');
  assert.equal(c.session, 'mock-session');
  assert.equal(d.text, 'fast-1');
  assert.equal(d.session, null);
  assert.deepEqual(events, [
    { kind: 'thinking', text: 'one' },
    { kind: 'thinking', text: 'checked' },
    { kind: 'thinking', text: 'two' },
    { kind: 'thinking', text: 'fast-1' },
  ]);
});

test('object reply sets data', async () => {
  const events = [];
  const brain = mockBrain({ maker: [{ choice: 'B' }] });
  const result = await brain.ask(req({
    onEvent: (evt) => events.push(evt),
  }));
  assert.deepEqual(result.data, { choice: 'B' });
  assert.equal(result.text, '{"choice":"B"}');
  assert.equal(result.session, 'mock-session');
  assert.deepEqual(events, [{ kind: 'thinking', text: '{"choice":"B"}' }]);
});

test('throw reply rejects with code', async () => {
  const brain = mockBrain({
    checker: [{ throw: { code: 'brain_auth', message: 'login required', retryable: false } }],
  });

  await assert.rejects(
    () => brain.ask(req({ role: 'checker', model: 'opus' })),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_auth');
      assert.equal(err.message, 'login required');
      assert.equal(err.retryable, false);
      return true;
    },
  );
});

test('records calls', async () => {
  const brain = mockBrain({ fast: ['hi'] });
  await brain.ask(req({
    role: 'fast',
    model: 'haiku',
    system: 'sys',
    prompt: 'prompt',
    session: 'sess',
    hands: 'files',
    schema: z.object({ a: z.string() }),
    schemaName: 'Answer',
  }));

  assert.deepEqual(brain.calls, [
    {
      role: 'fast',
      model: 'haiku',
      system: 'sys',
      prompt: 'prompt',
      session: 'sess',
      hands: 'files',
      schemaName: 'Answer',
    },
  ]);
});

test('runs out → clear error', async () => {
  const brain = mockBrain({ maker: ['only'] });
  await brain.ask(req());
  await assert.rejects(
    () => brain.ask(req()),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof BrainError, false);
      assert.equal(err.message, 'mockBrain: no more maker replies');
      return true;
    },
  );
});

test('function reply receives the request', async () => {
  const brain = mockBrain({
    maker: [
      (call) => ({ echo: call.prompt }),
      (call) => call.prompt.toUpperCase(),
    ],
  });

  const first = await brain.ask(req({ prompt: 'hello' }));
  assert.deepEqual(first.data, { echo: 'hello' });
  assert.equal(first.text, '{"echo":"hello"}');

  const second = await brain.ask(req({ prompt: 'hello' }));
  assert.equal(second.text, 'HELLO');
  assert.equal(second.data, undefined);
});

test('package exports mockBrain, tempDir, and copyFixture', async () => {
  const api = await import('@logichuddle/doot-testing');
  assert.equal(typeof api.mockBrain, 'function');
  assert.equal(typeof api.tempDir, 'function');
  assert.equal(typeof api.copyFixture, 'function');
});

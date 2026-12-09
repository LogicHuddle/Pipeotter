import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createBrains } from '../src/brains/registry.mjs';
import { costFor } from '../src/brains/prices.mjs';
import { BrainError } from '../src/errors.mjs';

/**
 * @param {object} [overrides]
 */
function baseReq(overrides = {}) {
  return {
    role: 'maker',
    system: 'system',
    prompt: 'prompt',
    session: null,
    cwd: '/tmp/bench',
    hands: 'none',
    ...overrides,
  };
}

/**
 * @param {object} options
 * @param {string} options.name
 * @param {(req: object) => Promise<unknown>} options.ask
 */
function driver({ name, ask }) {
  return { name, ask };
}

test('retries retryable then succeeds', async () => {
  const sleeps = [];
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          if (calls < 3) {
            throw new BrainError('brain_unavailable', 'overloaded', { retryable: true });
          }
          return {
            text: 'ok',
            session: 's',
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  const result = await brains.ask('claude-code/sonnet', baseReq());
  assert.equal(result.text, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

test('gives up after retries with brain_unavailable', async () => {
  const sleeps = [];
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          throw new BrainError('brain_unavailable', 'still down', { retryable: true });
        },
      }),
    ],
    retries: 3,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  await assert.rejects(
    () => brains.ask('claude-code/haiku', baseReq()),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_unavailable');
      assert.equal(err.message, 'still down');
      return true;
    },
  );
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
});

test('brain_auth not retried', async () => {
  const sleeps = [];
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          throw new BrainError('brain_auth', 'login required');
        },
      }),
    ],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  await assert.rejects(
    () => brains.ask('claude-code/opus', baseReq()),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_auth');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('unknown driver named in error', async () => {
  const brains = createBrains({
    drivers: [driver({ name: 'claude-code', async ask() { throw new Error('should not run'); } })],
    sleep: async () => {
      throw new Error('should not sleep');
    },
  });

  await assert.rejects(
    () => brains.ask('missing/sonnet', baseReq()),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_unavailable');
      assert.equal(err.message, 'unknown brain driver "missing"');
      return true;
    },
  );
});

test('fills cost from price table', async () => {
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask(req) {
          assert.equal(req.model, 'sonnet');
          return {
            text: 'ok',
            session: null,
            usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: null },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  const result = await brains.ask('claude-code/sonnet', baseReq());
  assert.equal(result.usage.costUsd, 18);
});

test('costFor matches haiku, opus, and the default rate', () => {
  assert.equal(costFor('claude-haiku-4', { inputTokens: 1_000_000, outputTokens: 0 }), 1);
  assert.equal(costFor('claude-haiku-4', { inputTokens: 0, outputTokens: 1_000_000 }), 5);
  assert.equal(costFor('opus-latest', { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 90);
  assert.equal(costFor('other-model', { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 18);
  assert.equal(costFor('claude-sonnet-4', { inputTokens: 500_000, outputTokens: 0 }), 1.5);
});

test('leaves a reported costUsd unchanged', async () => {
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          return {
            text: 'ok',
            session: null,
            usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: 0.25 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  const result = await brains.ask('claude-code/opus', baseReq());
  assert.equal(result.usage.costUsd, 0.25);
});

test('validates schema from text fallback', async () => {
  const schema = z.object({ ok: z.boolean() });
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          return {
            text: 'Sure:\n```json\n{"ok": true}\n```',
            session: null,
            usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  const result = await brains.ask('claude-code/haiku', baseReq({ schema, schemaName: 'Flag' }));
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.text, 'Sure:\n```json\n{"ok": true}\n```');
  assert.equal(result.usage.costUsd, 0.001);
});

test('bad_output when text does not match schema', async () => {
  let calls = 0;
  const schema = z.object({ ok: z.boolean() });
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          return {
            text: '{"ok":"nope"}',
            session: null,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  await assert.rejects(
    () => brains.ask('claude-code/haiku', baseReq({ schema })),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'bad_output');
      assert.equal(err.retryable, false);
      assert.match(err.message, /ok/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('bad_output when text has no JSON object', async () => {
  let calls = 0;
  const schema = z.object({ ok: z.boolean() });
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          return {
            text: 'I cannot answer that.',
            session: null,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  await assert.rejects(
    () => brains.ask('claude-code/haiku', baseReq({ schema })),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'bad_output');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('validates schema on data', async () => {
  const schema = z.object({ ok: z.boolean() });
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          return {
            text: 'not json',
            data: { ok: true },
            session: 's',
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  const result = await brains.ask('claude-code/haiku', baseReq({ schema }));
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.text, 'not json');
});

test('bad_output when data does not match schema', async () => {
  let calls = 0;
  const schema = z.object({ ok: z.boolean() });
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          return {
            text: '{"ok":true}',
            data: { ok: 'nope' },
            session: null,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  await assert.rejects(
    () => brains.ask('claude-code/haiku', baseReq({ schema })),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'bad_output');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('wraps non-BrainError as brain_unavailable', async () => {
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          throw new Error('socket hang up');
        },
      }),
    ],
    sleep: async () => {},
  });

  await assert.rejects(
    () => brains.ask('claude-code/sonnet', baseReq()),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_unavailable');
      assert.equal(err.message, 'socket hang up');
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('abort signal stops retrying', async () => {
  const controller = new AbortController();
  const sleeps = [];
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask() {
          calls += 1;
          controller.abort();
          throw new BrainError('brain_unavailable', 'overloaded', { retryable: true });
        },
      }),
    ],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  await assert.rejects(
    () => brains.ask('claude-code/sonnet', baseReq({ signal: controller.signal })),
    (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_unavailable');
      assert.equal(err.message, 'overloaded');
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('model after the first slash is passed to the driver', async () => {
  let seen = '';
  const brains = createBrains({
    drivers: [
      driver({
        name: 'claude-code',
        async ask(req) {
          seen = req.model;
          return {
            text: 'ok',
            session: null,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          };
        },
      }),
    ],
    sleep: async () => {},
  });

  await brains.ask('claude-code/claude-sonnet-4-5', baseReq());
  assert.equal(seen, 'claude-sonnet-4-5');
});

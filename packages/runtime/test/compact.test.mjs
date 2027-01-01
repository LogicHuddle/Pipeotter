import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBrains } from '../src/brains/registry.mjs';
import { createCompactor, resultFileSeq } from '../src/core/compact.mjs';
import { summaryPrompt } from '../src/core/prompts/index.mjs';
import { SummaryReply } from '../src/core/schemas.mjs';
import { BrainError } from '../src/errors.mjs';

/**
 * @param {object} [overrides]
 */
function driver(ask, overrides = {}) {
  return {
    name: 'claude-code',
    async ask(req) {
      return ask(req, overrides);
    },
  };
}

/**
 * @param {(benchDir: string) => Promise<void>} fn
 */
async function withBenchDir(fn) {
  const benchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-compact-'));
  try {
    await fn(benchDir);
  } finally {
    await fs.rm(benchDir, { recursive: true, force: true });
  }
}

test('resultFileSeq rejects path traversal in seq', () => {
  const hostile = '../../../../tmp/pwned:0:echo';
  const safe = resultFileSeq(hostile);
  assert.equal(safe.includes('/') || safe.includes('\\'), false);
  assert.equal(safe, resultFileSeq(hostile));
  assert.equal(resultFileSeq('greet:0:echo'), 'greet:0:echo');
});

test('hostile seq writes only inside bench', async () => {
  const large = 'w'.repeat(50);
  const hostileSeq = 'results/../../../../tmp/pwned';
  const escapePath = path.join(os.tmpdir(), 'tmp', 'pwned.json');
  const brains = createBrains({
    drivers: [
      driver(() => ({
        text: '{"summary":"ok"}',
        session: null,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      })),
    ],
    sleep: async () => {},
  });

  await withBenchDir(async (benchDir) => {
    const compactor = createCompactor({
      brains,
      fastSpec: 'claude-code/haiku',
      maxResultChars: 10,
    });
    const out = await compactor.shrink({
      value: large,
      benchDir,
      seq: hostileSeq,
      stepGoal: 'g',
    });

    assert.equal(existsSync(escapePath), false);
    assert.equal(out.savedTo, `results/${resultFileSeq(hostileSeq)}.json`);
    const filePath = path.join(benchDir, out.savedTo);
    assert.equal(await fs.readFile(filePath, 'utf8'), large);
  });
});

test('small result passes through without brain call', async () => {
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver(() => {
        calls += 1;
        throw new Error('brain should not run');
      }),
    ],
    sleep: async () => {},
  });
  const compactor = createCompactor({
    brains,
    fastSpec: 'claude-code/haiku',
    maxResultChars: 4000,
  });

  const out = await compactor.shrink({
    value: 'short',
    benchDir: '/tmp/unused',
    seq: 1,
    stepGoal: 'test',
  });

  assert.equal(calls, 0);
  assert.deepEqual(out, { text: 'short', full: true });
});

test('large result saved and summarised by fast', async () => {
  const large = 'x'.repeat(50);
  let sawReq;
  const brains = createBrains({
    drivers: [
      driver((req) => {
        sawReq = req;
        return {
          text: '{"summary":"brief overview"}',
          session: null,
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
        };
      }),
    ],
    sleep: async () => {},
  });

  await withBenchDir(async (benchDir) => {
    const compactor = createCompactor({
      brains,
      fastSpec: 'claude-code/haiku',
      maxResultChars: 10,
    });
    const out = await compactor.shrink({
      value: large,
      benchDir,
      seq: '7',
      stepGoal: 'fetch data',
    });

    const saved = path.join(benchDir, 'results', '7.json');
    assert.equal(await fs.readFile(saved, 'utf8'), large);
    assert.equal(sawReq.role, 'fast');
    assert.equal(sawReq.hands, 'none');
    assert.equal(sawReq.session, null);
    assert.equal(sawReq.cwd, benchDir);
    assert.deepEqual(sawReq.schema, SummaryReply);
    assert.equal(sawReq.schemaName, 'SummaryReply');
    assert.equal(
      sawReq.prompt,
      summaryPrompt({ stepGoal: 'fetch data', value: large, max: 1500 }),
    );
    assert.deepEqual(out, {
      text: 'brief overview\n(full result saved: results/7.json)',
      full: false,
      savedTo: 'results/7.json',
    });
  });
});

test('compact event has sizes and savedTo', async () => {
  const large = 'y'.repeat(30);
  const events = [];
  const brains = createBrains({
    drivers: [
      driver(() => ({
        text: '{"summary":"sum"}',
        session: null,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      })),
    ],
    sleep: async () => {},
  });

  await withBenchDir(async (benchDir) => {
    const compactor = createCompactor({
      brains,
      fastSpec: 'claude-code/haiku',
      maxResultChars: 5,
      emit: (evt) => events.push(evt),
    });
    const out = await compactor.shrink({
      value: large,
      benchDir,
      seq: 2,
      stepGoal: 'g',
    });

    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      type: 'compact',
      from: large.length,
      to: out.text.length,
      savedTo: 'results/2.json',
    });
  });
});

test('short step summary verbatim', async () => {
  let calls = 0;
  const brains = createBrains({
    drivers: [
      driver(() => {
        calls += 1;
        throw new Error('brain should not run');
      }),
    ],
    sleep: async () => {},
  });
  const compactor = createCompactor({ brains, fastSpec: 'claude-code/haiku' });

  const text = await compactor.summarizeStep({
    stepGoal: 'write note',
    value: 'line one\nline two',
  });

  assert.equal(calls, 0);
  assert.equal(text, 'line one line two');
});

test('fast failure falls back to truncation', async () => {
  const large = 'z'.repeat(100);
  const events = [];
  const brains = createBrains({
    drivers: [
      driver(() => {
        throw new BrainError('brain_unavailable', 'down', { retryable: false });
      }),
    ],
    sleep: async () => {},
    retries: 0,
  });

  await withBenchDir(async (benchDir) => {
    const compactor = createCompactor({
      brains,
      fastSpec: 'claude-code/haiku',
      maxResultChars: 40,
      emit: (evt) => events.push(evt),
    });
    const out = await compactor.shrink({
      value: large,
      benchDir,
      seq: 9,
      stepGoal: 'g',
    });

    assert.equal(out.full, false);
    assert.equal(out.text, `${large.slice(0, 40)}\n(truncated)`);
    assert.equal(await fs.readFile(path.join(benchDir, 'results', '9.json'), 'utf8'), large);
    assert.equal(events.length, 0);

    const step = await compactor.summarizeStep({
      stepGoal: 'g',
      value: large,
    });
    assert.equal(step, large.slice(0, 200));
  });
});
test('compactor charges summary usage', async () => {
  const usage = { inputTokens: 5, outputTokens: 2, costUsd: 0.01 };
  const charged = [];
  const brains = createBrains({
    drivers: [driver(() => ({ data: { summary: 'short' }, text: '', session: null, usage }))],
    sleep: async () => {},
  });
  const compactor = createCompactor({
    brains,
    fastSpec: 'claude-code/haiku',
    charge: (u) => charged.push(u),
  });
  await compactor.summarizeStep({ stepGoal: 'g', value: 'x'.repeat(300) });
  assert.deepEqual(charged, [usage]);

  const failing = createBrains({
    drivers: [driver(() => { throw new BrainError('brain_unavailable', 'down', { retryable: false }); })],
    sleep: async () => {},
  });
  const none = [];
  const c2 = createCompactor({ brains: failing, fastSpec: 'claude-code/haiku', charge: (u) => none.push(u) });
  const text = await c2.summarizeStep({ stepGoal: 'g', value: 'x'.repeat(300) });
  assert.equal(text.length, 200);
  assert.deepEqual(none, []);
});

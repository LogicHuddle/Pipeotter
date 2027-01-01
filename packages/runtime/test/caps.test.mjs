import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCaps } from '../src/core/caps.mjs';

const baseLimits = {
  maxIterations: 3,
  maxCostUsd: 1,
  maxTokens: 100,
  timeoutMs: 5000,
};

test('iterations exceeded at limit', () => {
  const caps = createCaps(baseLimits);
  caps.tick();
  caps.tick();
  assert.equal(caps.exceeded(), null);
  caps.tick();
  assert.deepEqual(caps.exceeded(), { reason: 'iterations' });
});

test('cost exceeded at limit', () => {
  const caps = createCaps(baseLimits);
  caps.charge({ inputTokens: 0, outputTokens: 0, costUsd: 0.5 });
  assert.equal(caps.exceeded(), null);
  caps.charge({ inputTokens: 0, outputTokens: 0, costUsd: 0.5 });
  assert.deepEqual(caps.exceeded(), { reason: 'cost' });
});

test('tokens exceeded at limit', () => {
  const caps = createCaps(baseLimits);
  caps.charge({ inputTokens: 50, outputTokens: 49, costUsd: 0 });
  assert.equal(caps.exceeded(), null);
  caps.charge({ inputTokens: 1, outputTokens: 0, costUsd: 0 });
  assert.deepEqual(caps.exceeded(), { reason: 'tokens' });
});

test('time exceeded at limit', () => {
  let t = 1000;
  const caps = createCaps(
    { ...baseLimits, maxIterations: 99, maxCostUsd: 99, maxTokens: 999999 },
    { now: () => t },
  );
  assert.equal(caps.exceeded(), null);
  t += 5000;
  assert.deepEqual(caps.exceeded(), { reason: 'time' });
});

test('exceeded checks iterations before cost tokens time', () => {
  const caps = createCaps({
    maxIterations: 1,
    maxCostUsd: 0,
    maxTokens: 0,
    timeoutMs: 0,
  });
  caps.tick();
  caps.charge({ inputTokens: 1, outputTokens: 1, costUsd: 1 });
  assert.deepEqual(caps.exceeded(), { reason: 'iterations' });
});

test('null costUsd charges tokens only', () => {
  const caps = createCaps(baseLimits);
  caps.charge({ inputTokens: 10, outputTokens: 5, costUsd: null });
  assert.equal(caps.snapshot().costUsd, 0);
  assert.equal(caps.snapshot().tokens, 15);
});

test('snapshot and restore round-trip continues totals and elapsed time', () => {
  let t = 0;
  const caps1 = createCaps(baseLimits, { now: () => t });
  caps1.tick();
  caps1.charge({ inputTokens: 20, outputTokens: 10, costUsd: 0.25 });
  t += 2000;
  const snap = caps1.snapshot();

  assert.deepEqual(snap, {
    iterations: 1,
    tokens: 30,
    costUsd: 0.25,
    elapsedMs: 2000,
  });

  t += 500;
  const caps2 = createCaps(baseLimits, { restore: snap, now: () => t });
  assert.equal(caps2.snapshot().iterations, 1);
  assert.equal(caps2.snapshot().tokens, 30);
  assert.equal(caps2.snapshot().costUsd, 0.25);
  assert.equal(caps2.snapshot().elapsedMs, 2000);

  caps2.tick();
  caps2.charge({ inputTokens: 5, outputTokens: 5, costUsd: 0.1 });
  t += 500;
  assert.deepEqual(caps2.snapshot(), {
    iterations: 2,
    tokens: 40,
    costUsd: 0.35,
    elapsedMs: 2500,
  });
});

test('paused time is not counted, and time before and after it is', () => {
  let t = 0;
  const caps = createCaps(baseLimits, { now: () => t });
  t += 2000;
  caps.pause();
  t += 60_000;
  assert.equal(caps.snapshot().elapsedMs, 2000);
  caps.pause(); // A second question while the first is open.
  t += 60_000;
  caps.resume();
  caps.resume();
  t += 2000;
  assert.equal(caps.snapshot().elapsedMs, 4000);
  assert.equal(caps.exceeded(), null);
  caps.pause();
  t += 60_000;
  caps.resume();
  t += 1000;
  assert.deepEqual(caps.exceeded(), { reason: 'time' });
});

test('caps exposes limits', () => {
  const caps = createCaps(baseLimits);
  assert.deepEqual(caps.limits, baseLimits);
});
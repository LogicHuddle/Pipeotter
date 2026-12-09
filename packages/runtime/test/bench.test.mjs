import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBench } from '../src/bench/local.mjs';

test('forJob creates jobs/<id>', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-bench-'));
  try {
    const bench = createBench({ root });
    const dir = await bench.forJob('run-1');
    assert.equal(dir, path.join(root, 'jobs', 'run-1'));
    const st = await fs.stat(dir);
    assert.ok(st.isDirectory());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('forChat touches .active', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-bench-'));
  try {
    const bench = createBench({ root });
    const dir = await bench.forChat('chat-1');
    assert.equal(dir, path.join(root, 'chats', 'chat-1'));
    const active = path.join(dir, '.active');
    const st = await fs.stat(active);
    assert.ok(st.isFile());
    const m1 = st.mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await bench.forChat('chat-1');
    const st2 = await fs.stat(active);
    assert.ok(st2.mtimeMs >= m1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sweepChats removes only idle chats', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-bench-'));
  try {
    const bench = createBench({ root });
    await bench.forChat('fresh');
    await bench.forChat('stale');
    const staleActive = path.join(root, 'chats', 'stale', '.active');
    const old = new Date(0);
    await fs.utimes(staleActive, old, old);

    const now = Date.now();
    const removed = await bench.sweepChats({ idleMs: 60_000, now });
    assert.deepEqual(removed.sort(), [path.join(root, 'chats', 'stale')].sort());
    await assert.rejects(fs.stat(path.join(root, 'chats', 'stale')));
    await fs.stat(path.join(root, 'chats', 'fresh'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('remove refuses outside root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-bench-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-out-'));
  try {
    const bench = createBench({ root });
    const inside = await bench.forJob('j1');
    await bench.remove(inside);
    await assert.rejects(() => bench.remove(outside), /outside|bench|root/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('contains path containment', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doot-bench-'));
  try {
    const bench = createBench({ root });
    await fs.mkdir(path.join(root, 'a'), { recursive: true });
    await fs.writeFile(path.join(root, 'a', 'b.txt'), '');

    assert.equal(await bench.contains(root, 'a/b.txt'), true);
    assert.equal(await bench.contains(root, '../x'), false);
    const etc = path.join(path.sep, 'etc', 'passwd');
    assert.equal(await bench.contains(root, etc), false);

    await fs.symlink(os.tmpdir(), path.join(root, 'link'));
    assert.equal(await bench.contains(root, 'link/x'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
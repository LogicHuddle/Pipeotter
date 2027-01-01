import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBench } from '../src/bench/local.mjs';

test('forJob creates jobs/<id>', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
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

test('forJob touches .active', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  try {
    const bench = createBench({ root });
    const dir = await bench.forJob('run-1');
    const st = await fs.stat(path.join(dir, '.active'));
    assert.ok(st.isFile());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sweep removes job and chat folders older than keepDays only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  try {
    const bench = createBench({ root });
    await bench.forChat('fresh-chat');
    await bench.forChat('stale-chat');
    await bench.forJob('fresh-job');
    await bench.forJob('stale-job');
    const now = Date.now();
    const old = new Date(now - 31 * 86_400_000);
    for (const rel of ['chats/stale-chat', 'jobs/stale-job']) {
      await fs.utimes(path.join(root, rel, '.active'), old, old);
    }
    const mid = new Date(now - 29 * 86_400_000);
    await fs.utimes(path.join(root, 'jobs', 'fresh-job', '.active'), mid, mid);

    const removed = await bench.sweep({ keepDays: 30, now });
    assert.deepEqual(
      removed.sort(),
      [path.join(root, 'chats', 'stale-chat'), path.join(root, 'jobs', 'stale-job')].sort(),
    );
    await assert.rejects(fs.stat(path.join(root, 'jobs', 'stale-job')));
    await fs.stat(path.join(root, 'jobs', 'fresh-job'));
    await fs.stat(path.join(root, 'chats', 'fresh-chat'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('remove refuses outside root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-out-'));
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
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
test('sweep refuses unless keepDays is a finite number above zero', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  try {
    const bench = createBench({ root });
    const dir = await bench.forJob('j1');
    const old = new Date(Date.now() - 400 * 86_400_000);
    await fs.utimes(path.join(dir, '.active'), old, old);
    for (const keepDays of [0, -1, NaN, Infinity, '30', undefined, null]) {
      assert.deepEqual(await bench.sweep({ keepDays }), [], String(keepDays));
    }
    await fs.stat(dir);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sweep falls back to folder mtime when .active is missing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  try {
    const bench = createBench({ root });
    const stale = path.join(root, 'jobs', 'old-kept');
    const fresh = path.join(root, 'jobs', 'new-kept');
    await fs.mkdir(stale, { recursive: true });
    await fs.mkdir(fresh, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await fs.utimes(stale, old, old);
    assert.deepEqual(await bench.sweep({ keepDays: 30 }), [stale]);
    await fs.stat(fresh);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('forChat rejects ids that could leave the chats folder', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-bench-'));
  try {
    const bench = createBench({ root });
    for (const id of ['../jobs', 'a/b', '', '.', '..', 'x'.repeat(65), 'a b']) {
      await assert.rejects(() => bench.forChat(id), /chat id/i, JSON.stringify(id));
    }
    await bench.forChat('0b0f3f2e-1c1d-4a5b-9c9d-aaaaaaaaaaaa');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

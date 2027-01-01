import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSh } from '../src/core/sh.mjs';

test('sh runs in cwd', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-sh-'));
  try {
    await fs.writeFile(path.join(cwd, 'marker.txt'), 'ok');
    const sh = createSh(cwd);
    const { code, stdout } = await sh(process.execPath, [
      '-e',
      "const fs=require('fs');process.stdout.write(fs.readFileSync('marker.txt','utf8'))",
    ]);
    assert.equal(code, 0);
    assert.equal(stdout, 'ok');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('sh passes args literally', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-sh-'));
  try {
    const sh = createSh(cwd);
    const arg = 'a; rm x';
    const { code, stdout } = await sh(process.execPath, [
      '-e',
      'process.stdout.write(process.argv[1])',
      arg,
    ]);
    assert.equal(code, 0);
    assert.equal(stdout, arg);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('sh timeout rejects', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-sh-'));
  try {
    const sh = createSh(cwd);
    await assert.rejects(
      () =>
        sh(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
          timeoutMs: 50,
        }),
      (err) => err instanceof Error && err.message === 'sh timeout',
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
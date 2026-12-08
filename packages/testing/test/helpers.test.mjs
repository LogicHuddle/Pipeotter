import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { copyFixture, tempDir } from '../src/helpers.mjs';

test('tempDir is an empty directory under the system temp dir', async () => {
  const dir = await tempDir();
  assert.equal(path.dirname(dir), os.tmpdir());
  const stat = await fs.stat(dir);
  assert.equal(stat.isDirectory(), true);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('copyFixture copies a directory into a fresh temp dir', async () => {
  const src = await tempDir();
  await fs.writeFile(path.join(src, 'note.txt'), 'hello');
  await fs.mkdir(path.join(src, 'sub'));
  await fs.writeFile(path.join(src, 'sub', 'a.txt'), 'a');

  const dest = await copyFixture(src);
  assert.notEqual(dest, src);
  assert.equal(path.dirname(dest), os.tmpdir());
  assert.equal(await fs.readFile(path.join(dest, 'note.txt'), 'utf8'), 'hello');
  assert.equal(await fs.readFile(path.join(dest, 'sub', 'a.txt'), 'utf8'), 'a');
});

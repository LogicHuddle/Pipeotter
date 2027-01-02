import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { listFiles } from '../src/bench/archive.mjs';
import { createCompactor } from '../src/core/compact.mjs';
import { copyStepFiles } from '../src/pipeline/files.mjs';

/**
 * @param {string} id
 * @param {Record<string, string>} files
 */
async function source(id, files) {
  const dir = await tempDir();
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return { id, dir };
}

/** @param {string} dir */
async function contents(dir) {
  const files = await listFiles(dir);
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [file.path, await fs.readFile(path.join(dir, file.path), 'utf8')]),
    ),
  );
}

test('copies nested files from every source', async () => {
  const dest = path.join(await tempDir(), 'jobs', 'next');
  const one = await source('one', { 'a.txt': 'a', 'deep/er/b.txt': 'b' });
  const two = await source('two', { 'deep/c.txt': 'c' });

  await copyStepFiles([one, two], dest);

  assert.deepEqual(await contents(dest), { 'a.txt': 'a', 'deep/c.txt': 'c', 'deep/er/b.txt': 'b' });
});

test('skips symbolic links', async () => {
  const dest = await tempDir();
  const outside = await source('outside', { 'secret.txt': 'secret' });
  const one = await source('one', { 'a.txt': 'a' });
  await fs.symlink(path.join(outside.dir, 'secret.txt'), path.join(one.dir, 'link.txt'));
  await fs.symlink(outside.dir, path.join(one.dir, 'folder'));

  await copyStepFiles([one], dest);

  assert.deepEqual(await fs.readdir(dest), ['a.txt']);
});

test('leaves out results the runtime saved, and no other file in results/', async () => {
  const dest = await tempDir();
  const benchDir = await tempDir();
  const compactor = createCompactor({ brains: { ask: async () => ({}) }, fastSpec: 'x', maxResultChars: 1 });
  for (const seq of ['1:0:echo', 'find facts:12:web-search', 'w3:decide', 'a/b:0:echo']) {
    await compactor.shrink({ value: 'long', benchDir, seq, stepGoal: '' });
  }
  assert.equal((await listFiles(benchDir)).length, 4);
  const own = {
    'results/report.md': 'r',
    'results/1.json': '1',
    'results/10:30.json': 't',
    'results/deep/1:0:echo.json': 'd',
    'out/results/1:0:echo.json': 'o',
  };
  const two = await source('two', own);

  await copyStepFiles([{ id: 'one', dir: benchDir }, two], dest);

  assert.deepEqual(await contents(dest), own);
});

test('the same file from two sources is copied once', async () => {
  const dest = await tempDir();
  const one = await source('one', { 'out/a.txt': 'same', 'empty.txt': '' });
  const two = await source('two', { 'out/a.txt': 'same', 'empty.txt': '', 'b.txt': 'b' });

  await copyStepFiles([one, two], dest);

  assert.deepEqual(await contents(dest), { 'out/a.txt': 'same', 'empty.txt': '', 'b.txt': 'b' });
});

test('different files with one path throw and name the file and both steps', async () => {
  // The second has the same size, so only its content tells it apart.
  for (const text of ['longer', '2']) {
    const one = await source('one', { 'out/a.txt': '1' });
    const between = await source('between', { 'out/b.txt': 'b' });
    const two = await source('two', { 'out/a.txt': text });

    await assert.rejects(copyStepFiles([one, between, two], await tempDir()), {
      message: 'steps "one" and "two" have different files named "out/a.txt"',
    });
  }
});

test('a file and a folder with one name throw and name both steps', async () => {
  const other = await source('other', { 'x.txt': 'x' });
  const file = await source('file', { out: 'f' });
  for (const rel of ['out/a.txt', 'out/deep/er/a.txt']) {
    const folder = await source('folder', { [rel]: 'a' });
    const error = { message: '"out" is a file in step "file" and a folder in step "folder"' };

    await assert.rejects(copyStepFiles([other, file, folder], await tempDir()), error);
    await assert.rejects(copyStepFiles([other, folder, file], await tempDir()), error);
  }
});

test('running it twice gives the same result', async () => {
  const dest = await tempDir();
  await fs.writeFile(path.join(dest, 'left-over.txt'), 'old');
  const one = await source('one', { 'a.txt': 'a' });

  await copyStepFiles([one], dest);
  await copyStepFiles([one], dest);

  assert.deepEqual(await contents(dest), { 'a.txt': 'a' });
});

test('a source folder that was cleaned up is named by its step', async () => {
  const gone = { id: 'make', dir: path.join(await tempDir(), 'jobs', 'gone') };

  await assert.rejects(copyStepFiles([gone], await tempDir()), {
    message: 'the files of step "make" are no longer there',
  });
});

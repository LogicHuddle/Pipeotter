import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { listFiles } from '../src/bench/archive.mjs';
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

test('leaves out saved tool results, but not a deeper results folder', async () => {
  const dest = await tempDir();
  const one = await source('one', { 'results/1.txt': '1', 'out/results/x.txt': 'x', 'results.txt': 'r' });
  const two = await source('two', { 'results/1.txt': '2', 'b.txt': 'b' });

  await copyStepFiles([one, two], dest);

  assert.deepEqual(await contents(dest), { 'b.txt': 'b', 'out/results/x.txt': 'x', 'results.txt': 'r' });
});

test('the same path from two sources throws and names the file', async () => {
  const dest = await tempDir();
  const one = await source('one', { 'out/a.txt': '1' });
  const two = await source('two', { 'out/a.txt': '2' });

  await assert.rejects(copyStepFiles([one, two], dest), {
    message: 'two steps have a file named "out/a.txt"',
  });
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

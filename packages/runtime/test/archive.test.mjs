import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { listFiles, tarGz } from '../src/bench/archive.mjs';

const run = promisify(execFile);

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-archive-'));
}

test('listFiles skips symlinks and .active', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bb');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, '.active'), '');
  fs.symlinkSync(os.tmpdir(), path.join(dir, 'escape'));
  fs.symlinkSync(path.join(dir, 'b.txt'), path.join(dir, 'link.txt'));
  assert.deepEqual(await listFiles(dir), [
    { path: 'b.txt', size: 2 },
    { path: 'sub/a.txt', size: 1 },
  ]);
});

test('listFiles skips a folder that vanishes during the listing', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.mkdirSync(path.join(dir, 'gone'));
  const readdir = fsp.readdir;
  t.mock.method(fsp, 'readdir', (target, options) => {
    if (String(target).endsWith('gone')) fs.rmSync(target, { recursive: true, force: true });
    return readdir(target, options);
  });

  assert.deepEqual(await listFiles(dir), [{ path: 'a.txt', size: 1 }]);
  await assert.rejects(listFiles(path.join(dir, 'gone')), { code: 'ENOENT' });
});

test('tarGz round-trips', async (t) => {
  const dir = tempDir();
  const out = tempDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });
  const deep = path.join(dir, 'd'.repeat(60), 'e'.repeat(60));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(1500, 7));
  fs.writeFileSync(path.join(deep, 'long.txt'), 'long path');
  fs.writeFileSync(path.join(dir, '.active'), '');
  fs.symlinkSync(os.tmpdir(), path.join(dir, 'escape'));
  const file = path.join(out, 'x.tar.gz');
  fs.writeFileSync(file, await tarGz(dir));
  const dest = path.join(out, 'dest');
  fs.mkdirSync(dest);
  await run('tar', ['-xzf', file, '-C', dest]);
  assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'hello');
  assert.deepEqual(fs.readFileSync(path.join(dest, 'big.bin')), Buffer.alloc(1500, 7));
  assert.equal(fs.readFileSync(path.join(dest, 'd'.repeat(60), 'e'.repeat(60), 'long.txt'), 'utf8'), 'long path');
  assert.equal(fs.existsSync(path.join(dest, '.active')), false);
  assert.equal(fs.existsSync(path.join(dest, 'escape')), false);
  assert.equal(fs.existsSync(path.join(dest, 'SKIPPED.txt')), false);
});

test('tarGz lists paths that cannot fit in SKIPPED.txt', async (t) => {
  const dir = tempDir();
  const out = tempDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });
  const seg = 'x'.repeat(100);
  const longDir = path.join(dir, seg, seg);
  fs.mkdirSync(longDir, { recursive: true });
  fs.writeFileSync(path.join(longDir, 'f.txt'), 'nope');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');
  const file = path.join(out, 'x.tar.gz');
  fs.writeFileSync(file, await tarGz(dir));
  const dest = path.join(out, 'dest');
  fs.mkdirSync(dest);
  await run('tar', ['-xzf', file, '-C', dest]);
  assert.equal(fs.readFileSync(path.join(dest, 'ok.txt'), 'utf8'), 'ok');
  assert.equal(fs.readFileSync(path.join(dest, 'SKIPPED.txt'), 'utf8'), `${seg}/${seg}/f.txt\n`);
});

test('tarGz keeps UTF-8 names intact and never writes dot-dot entries', async (t) => {
  const dir = tempDir();
  const out = tempDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'café'));
  fs.writeFileSync(path.join(dir, 'café', '\u012E\u012E.txt'), 'u');
  fs.mkdirSync(path.join(dir, '\u012E\u012E'));
  fs.writeFileSync(path.join(dir, '\u012E\u012E', 'x'), 'x');
  const file = path.join(out, 'x.tar.gz');
  fs.writeFileSync(file, await tarGz(dir));
  const dest = path.join(out, 'dest');
  fs.mkdirSync(dest);
  await run('tar', ['-xzf', file, '-C', dest]);
  assert.equal(fs.readFileSync(path.join(dest, 'café', '\u012E\u012E.txt'), 'utf8'), 'u');
  assert.equal(fs.readFileSync(path.join(dest, '\u012E\u012E', 'x'), 'utf8'), 'x');
  assert.equal(fs.existsSync(path.join(out, 'x')), false);
});

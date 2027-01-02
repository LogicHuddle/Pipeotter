import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tempDir } from '@pipeotter/testing';
import { openPipelineStore } from '../src/pipeline/store.mjs';

/** @param {string} file @param {(db: DatabaseSync) => T} use @template T */
function withDb(file, use) {
  const db = new DatabaseSync(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const version = (file) => withDb(file, (db) => db.prepare('PRAGMA user_version').get().user_version);

test('the database gets a version, also one from before there was any', async () => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  openPipelineStore(file).close();
  assert.equal(version(file), 2);

  withDb(file, (db) => db.exec('PRAGMA user_version = 0'));
  openPipelineStore(file).close();
  assert.equal(version(file), 2);
});

test('a database of a newer version is refused and left alone', async () => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  withDb(file, (db) => db.exec('PRAGMA user_version = 3'));

  assert.throws(() => openPipelineStore(file), {
    message: `${file} was made by a newer Pipeotter (version 3, this one knows 2). Update Pipeotter to open it.`,
  });
  assert.equal(version(file), 3);
  assert.deepEqual(withDb(file, (db) => db.prepare('SELECT name FROM sqlite_master').all()), []);
});

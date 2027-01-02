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

/** @param {string} id @param {object} [over] */
const run = (id, over) => ({
  id, pipeline: 'reel', definition: {}, input: {}, status: 'done', steps: [], output: null, error: null,
  createdAt: '2027-01-02T09:00:00.000Z', updatedAt: '2027-01-02T09:00:00.000Z', startedBy: 'person', ...over,
});

test('a database from before schedules opens, and an older Pipeotter can still write to it', async () => {
  const file = path.join(await tempDir(), 'pipeotter.db');
  const columns = ['id', 'seq', 'pipeline', 'definition', 'input', 'status', 'steps', 'output', 'error', 'created_at', 'updated_at'];
  const insertOld = (db, id, seq) =>
    db.prepare(`INSERT INTO pipeline_runs (${columns.join(', ')}) VALUES (?, ?, 'reel', '{}', '{}', 'done', '[]', NULL, NULL, 'then', 'then')`).run(id, seq);
  withDb(file, (db) => {
    db.exec(`CREATE TABLE pipeline_runs (${columns.map((name) => `${name} ${name === 'seq' ? 'INTEGER' : 'TEXT'}`).join(', ')}); PRAGMA user_version = 2`);
    insertOld(db, 'old', 1);
  });
  const store = openPipelineStore(file);
  store.insert(run('new', { startedBy: 'schedule' }));
  store.close();
  withDb(file, (db) => insertOld(db, 'older', 3));

  const again = openPipelineStore(file);
  assert.deepEqual(again.list().map(({ id, startedBy }) => [id, startedBy]), [['older', 'person'], ['new', 'schedule'], ['old', 'person']]);
  again.close();
  assert.equal(version(file), 2);
});

test('the store knows whether a schedule started a run of a pipeline between two times', () => {
  const store = openPipelineStore(':memory:');
  const between = (from, to) => store.scheduledBetween('reel', Date.parse(from), Date.parse(to));
  store.insert(run('first', { startedBy: 'schedule', createdAt: '2027-01-04T09:00:00.000Z' }));
  store.insert(run('second', { startedBy: 'schedule', createdAt: '2027-01-04T10:00:00.000Z' }));
  store.insert(run('by hand', { createdAt: '2027-01-05T09:00:00.000Z' }));
  store.insert(run('other', { pipeline: 'post', startedBy: 'schedule', createdAt: '2027-01-05T09:00:00.000Z' }));
  assert.equal(between('2027-01-04T09:00:00.000Z', '2027-01-04T09:01:00.000Z'), true);
  assert.equal(between('2027-01-04T08:59:00.000Z', '2027-01-04T09:00:00.000Z'), false);
  assert.equal(between('2027-01-04T09:00:00.001Z', '2027-01-04T09:01:00.000Z'), false);
  assert.equal(between('2027-01-05T00:00:00.000Z', '2027-01-06T00:00:00.000Z'), false);
  store.close();
});

test('the store knows whether the last scheduled run of a pipeline is unfinished', () => {
  const store = openPipelineStore(':memory:');
  assert.equal(store.scheduledRunOpen('reel'), false);
  const first = run('first', { startedBy: 'schedule' });
  store.insert(first);
  for (const status of ['queued', 'running', 'waiting', 'done', 'failed', 'stopped']) {
    store.save({ ...first, status });
    assert.equal(store.scheduledRunOpen('reel'), ['queued', 'running', 'waiting'].includes(status), status);
  }
  store.insert(run('by hand', { status: 'running' }));
  store.insert(run('other', { pipeline: 'post', status: 'running', startedBy: 'schedule' }));
  assert.equal(store.scheduledRunOpen('reel'), false);
  // An older one that somebody continues does not count.
  store.insert(run('second', { startedBy: 'schedule' }));
  store.save({ ...first, status: 'running' });
  assert.equal(store.scheduledRunOpen('reel'), false);
  store.close();
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MIGRATION_1, openStore } from '../src/store/db.mjs';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-migrate-'));
  return path.join(dir, 'store.sqlite');
}

test('migrates a v1 database keeping runs', (t) => {
  const file = tempDb();
  const v1 = new DatabaseSync(file);
  v1.exec(MIGRATION_1);
  v1.exec('PRAGMA user_version = 1');
  const now = '2026-12-01T10:00:00.000Z';
  const insert = v1.prepare(`
    INSERT INTO runs (id, seq, kind, name, input, chat_id, status, created_at, updated_at)
    VALUES (?, ?, 'auto', NULL, '{}', ?, 'done', ?, ?)
  `);
  insert.run('r1', 1, 'chat-1', now, now);
  insert.run('r2', 2, null, now, now);
  v1.close();

  const store = openStore(file);
  t.after(() => store.close());
  const version = Number(store.db.prepare('PRAGMA user_version').get().user_version);
  assert.equal(version, 2);
  const rows = store.db.prepare('SELECT id, source, schedule FROM runs ORDER BY seq').all();
  assert.deepEqual(
    rows.map((row) => [row.id, row.source, row.schedule]),
    [
      ['r1', 'chat', null],
      ['r2', 'api', null],
    ],
  );
});

test('fresh database is at version 2 with source and schedule columns', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const version = Number(store.db.prepare('PRAGMA user_version').get().user_version);
  assert.equal(version, 2);
  const columns = store.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
  assert.ok(columns.includes('source'));
  assert.ok(columns.includes('schedule'));
});

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @typedef {object} Store
 * @property {DatabaseSync} db
 * @property {() => void} close
 */

/** Schema version 1. Exported so tests can build a v1 database. */
export const MIGRATION_1 = `
CREATE TABLE runs (
  id          TEXT PRIMARY KEY,            -- crypto.randomUUID()
  seq         INTEGER NOT NULL,            -- monotonic submit order
  kind        TEXT NOT NULL,               -- auto | skill | workflow | chat
  name        TEXT,
  input       TEXT NOT NULL,               -- JSON
  chat_id     TEXT,
  status      TEXT NOT NULL,               -- queued | running | waiting | done | failed | paused
  waiting     TEXT,                        -- JSON { question, kind, payload } or NULL
  output      TEXT,                        -- JSON or NULL
  error       TEXT,                        -- JSON { code, message } or NULL
  caps        TEXT,                        -- JSON caps snapshot or NULL
  session     TEXT,                        -- maker session id or NULL
  created_at  TEXT NOT NULL,               -- ISO 8601
  updated_at  TEXT NOT NULL
);
CREATE INDEX runs_status ON runs(status, seq);

CREATE TABLE journal (
  run_id   TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq      INTEGER NOT NULL,               -- 0-based order within the run
  kind     TEXT NOT NULL,                  -- ask | tool | decide | build | wait
  key      TEXT NOT NULL,
  value    TEXT NOT NULL,                  -- JSON
  at       TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);                                         -- last 500 pulse events per run, for replay on reconnect

CREATE VIRTUAL TABLE recall USING fts5(scope, text, created_at UNINDEXED);

CREATE TABLE chat_turns (
  chat_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (chat_id, seq)
);
`;

/** Schema version 2: runs know their source (and schedule name). */
export const MIGRATION_2 = `
ALTER TABLE runs ADD COLUMN source TEXT NOT NULL DEFAULT 'api';  -- chat | api | cli | mcp | schedule
ALTER TABLE runs ADD COLUMN schedule TEXT;                       -- schedule name or NULL
UPDATE runs SET source = 'chat' WHERE chat_id IS NOT NULL;
`;

/**
 * @param {DatabaseSync} db
 * @returns {number}
 */
function userVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row.user_version);
}

/**
 * @param {DatabaseSync} db
 */
function migrate(db) {
  if (userVersion(db) < 1) {
    db.exec(MIGRATION_1);
    db.exec('PRAGMA user_version = 1');
  }
  if (userVersion(db) < 2) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATION_2);
      db.exec('PRAGMA user_version = 2');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

/**
 * Open the SQLite store, creating the parent directory and applying migrations.
 * @param {string} dbPath
 * @returns {Store}
 */
export function openStore(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA foreign_keys=ON;');
  migrate(db);
  return {
    db,
    close() {
      db.close();
    },
  };
}

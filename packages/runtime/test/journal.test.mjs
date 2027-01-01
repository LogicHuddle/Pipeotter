import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { JournalDivergence } from '../src/errors.mjs';
import { openStore } from '../src/store/db.mjs';
import { createJournal } from '../src/store/journal.mjs';

/**
 * @param {string} [name]
 */
function tempDb(name = 'store.sqlite') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-journal-'));
  return path.join(dir, name);
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync }} store
 * @param {string} [id]
 */
function seedRun(store, id = 'run-1') {
  const now = '2026-12-08T10:00:00.000Z';
  store.db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, 1, 'skill', 'greeter', '{}', NULL, 'running', NULL, NULL, NULL, NULL, NULL, ?, ?)
  `).run(id, now, now);
  return id;
}

test('journal replays in order then records new entries', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runId = seedRun(store);

  const journal = createJournal(store, runId);
  assert.deepEqual(journal.replay('ask', 'plan:0'), { hit: false });
  journal.record('ask', 'plan:0', { steps: ['a'] });
  journal.record('tool', 's1:0:echo', { ok: true, value: 1 });

  const again = createJournal(store, runId);
  assert.deepEqual(again.replay('ask', 'plan:0'), { hit: true, value: { steps: ['a'] } });
  assert.deepEqual(again.replay('tool', 's1:0:echo'), {
    hit: true,
    value: { ok: true, value: 1 },
  });
  assert.deepEqual(again.replay('ask', 'final'), { hit: false });
  again.record('ask', 'final', { answer: 'hi' });

  const entries = again.entries();
  assert.deepEqual(
    entries.map((entry) => ({
      seq: entry.seq,
      kind: entry.kind,
      key: entry.key,
      value: entry.value,
    })),
    [
      { seq: 0, kind: 'ask', key: 'plan:0', value: { steps: ['a'] } },
      { seq: 1, kind: 'tool', key: 's1:0:echo', value: { ok: true, value: 1 } },
      { seq: 2, kind: 'ask', key: 'final', value: { answer: 'hi' } },
    ],
  );
  for (const entry of entries) {
    assert.equal(typeof entry.at, 'string');
  }

  const third = createJournal(store, runId);
  assert.equal(third.replay('ask', 'plan:0').hit, true);
  assert.equal(third.replay('tool', 's1:0:echo').hit, true);
  assert.equal(third.replay('ask', 'final').hit, true);
  assert.deepEqual(third.replay('ask', 'extra'), { hit: false });
});

test('journal divergence throws', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runId = seedRun(store);

  const journal = createJournal(store, runId);
  journal.record('ask', 'plan:0', { steps: ['a'] });
  journal.record('tool', 's1:0:echo', { ok: true });

  const replay = createJournal(store, runId);
  assert.equal(replay.replay('ask', 'plan:0').hit, true);

  assert.throws(
    () => replay.replay('ask', 'plan:1'),
    (err) => {
      assert.ok(err instanceof JournalDivergence);
      assert.equal(err.code, 'journal_divergence');
      assert.equal(err.message, 'journal divergence');
      assert.deepEqual(err.expected, { kind: 'ask', key: 'plan:1' });
      assert.deepEqual(err.actual, {
        kind: 'tool',
        key: 's1:0:echo',
        value: { ok: true },
      });
      return true;
    },
  );

  assert.throws(() => replay.replay('decide', 'nope'), JournalDivergence);
  assert.deepEqual(replay.replay('tool', 's1:0:echo'), {
    hit: true,
    value: { ok: true },
  });

  const fresh = createJournal(store, runId);
  assert.throws(
    () => fresh.replay('tool', 'plan:0'),
    (err) => {
      assert.ok(err instanceof JournalDivergence);
      assert.deepEqual(err.expected, { kind: 'tool', key: 'plan:0' });
      assert.equal(err.actual.kind, 'ask');
      assert.equal(err.actual.key, 'plan:0');
      return true;
    },
  );
  assert.equal(fresh.replay('ask', 'plan:0').hit, true);
});

test('store survives reopen', () => {
  const dbPath = tempDb(path.join('nested', 'missing', 'pipeotter.sqlite'));
  const store = openStore(dbPath);
  const runId = seedRun(store);
  const journal = createJournal(store, runId);
  journal.record('ask', 'plan:0', { steps: ['keep'] });
  assert.throws(() => createJournal(store, 'missing-run').record('ask', 'k', { a: 1 }));
  store.close();

  const reopened = openStore(dbPath);
  try {
    const journal2 = createJournal(reopened, runId);
    assert.deepEqual(journal2.replay('ask', 'plan:0'), {
      hit: true,
      value: { steps: ['keep'] },
    });
    const row = reopened.db.prepare('SELECT id, status FROM runs WHERE id = ?').get(runId);
    assert.equal(row.id, runId);
    assert.equal(row.status, 'running');
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(reopened.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(reopened.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.throws(() => createJournal(reopened, 'missing-run').record('tool', 'k', 1));
  } finally {
    reopened.close();
  }
});

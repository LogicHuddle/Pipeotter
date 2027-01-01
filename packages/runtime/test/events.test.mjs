import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createEventLog } from '../src/store/events.mjs';
import { openStore } from '../src/store/db.mjs';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-events-'));
  return path.join(dir, 'store.sqlite');
}

test('event log assigns seq and trims to 500', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const events = createEventLog(store);
  const runId = 'run-1';

  const first = events.append(runId, { type: 'thinking', text: 'hi', role: 'maker' });
  assert.equal(first.seq, 1);
  assert.equal(first.type, 'thinking');
  assert.equal(first.text, 'hi');
  assert.equal(first.role, 'maker');
  assert.equal(typeof first.at, 'string');
  assert.ok(!Number.isNaN(Date.parse(first.at)));

  const second = events.append(runId, { type: 'answer', text: 'ok' });
  assert.equal(second.seq, 2);
  assert.ok(second.at >= first.at);

  assert.deepEqual(
    events.list(runId).map((event) => event.seq),
    [1, 2],
  );

  for (let n = 0; n < 498; n += 1) {
    events.append(runId, { type: 'tick', n });
  }

  let list = events.list(runId);
  assert.equal(list.length, 500);
  assert.equal(list[0].seq, 1);
  assert.equal(list[0].type, 'thinking');
  assert.equal(list[499].seq, 500);
  assert.equal(list[499].type, 'tick');

  const overflow = events.append(runId, { type: 'tick', n: 'last' });
  assert.equal(overflow.seq, 501);
  assert.equal(overflow.n, 'last');
  assert.equal(typeof overflow.at, 'string');

  list = events.list(runId);
  assert.equal(list.length, 500);
  assert.equal(list[0].seq, 2);
  assert.equal(list[0].type, 'answer');
  assert.equal(list[0].text, 'ok');
  assert.equal(list[499].seq, 501);
  assert.equal(list[499].n, 'last');
  assert.equal(list.some((event) => event.seq === 1), false);

  const other = events.append('run-2', { type: 'answer', text: 'elsewhere' });
  assert.equal(other.seq, 1);
  assert.equal(events.list(runId).length, 500);
  assert.deepEqual(events.list('run-2'), [other]);
  assert.deepEqual(events.list('missing'), []);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRecall } from '../src/core/recall.mjs';
import { openStore } from '../src/store/db.mjs';

/**
 * @param {string} [name]
 */
function tempDb(name = 'store.sqlite') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-recall-'));
  return path.join(dir, name);
}

test('search finds remembered text', () => {
  const store = openStore(':memory:');
  const recall = createRecall(store);

  recall.remember({ scope: 'global', text: 'The quick brown fox jumps' });
  recall.remember({ scope: 'global', text: 'Something else entirely' });

  const hits = recall.search('brown fox', {});
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, 'The quick brown fox jumps');
  assert.equal(hits[0].scope, 'global');
  assert.match(hits[0].createdAt, /^\d{4}-\d{2}-\d{2}T/);

  store.close();
});

test('scope filter', () => {
  const store = openStore(':memory:');
  const recall = createRecall(store);

  recall.remember({ scope: 'chat:a', text: 'alpha beta gamma' });
  recall.remember({ scope: 'chat:b', text: 'alpha beta delta' });

  const scoped = recall.search('alpha beta', { scope: 'chat:a' });
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].scope, 'chat:a');

  const all = recall.search('alpha', {});
  assert.equal(all.length, 2);

  store.close();
});

test("special characters in query don't throw", () => {
  const store = openStore(':memory:');
  const recall = createRecall(store);

  recall.remember({ scope: 'global', text: 'needle haystack' });

  assert.doesNotThrow(() => recall.search('needle: "hay*" (stack)!', {}));
  assert.deepEqual(recall.search('', {}), []);
  assert.deepEqual(recall.search('!!!', {}), []);

  const hits = recall.search('needle haystack', {});
  assert.equal(hits.length, 1);

  store.close();
});

test('turns ordered and limited', () => {
  const store = openStore(':memory:');
  const recall = createRecall(store);
  const chatId = 'chat-1';

  recall.addTurn(chatId, 'user', 'first');
  recall.addTurn(chatId, 'assistant', 'second');
  recall.addTurn(chatId, 'user', 'third');
  recall.addTurn(chatId, 'assistant', 'fourth');

  const all = recall.turns(chatId, {});
  assert.deepEqual(
    all.map((t) => t.text),
    ['first', 'second', 'third', 'fourth'],
  );
  assert.equal(all[0].role, 'user');
  assert.match(all[0].at, /^\d{4}-\d{2}-\d{2}T/);

  const limited = recall.turns(chatId, { limit: 2 });
  assert.deepEqual(
    limited.map((t) => t.text),
    ['third', 'fourth'],
  );

  store.close();
});

test('store survives reopen', () => {
  const dbPath = tempDb();
  const store = openStore(dbPath);
  const recall = createRecall(store);
  recall.remember({ scope: 'persist', text: 'saved memory token' });
  recall.addTurn('c1', 'user', 'hello');
  store.close();

  const store2 = openStore(dbPath);
  const recall2 = createRecall(store2);
  assert.equal(recall2.search('memory token', {}).length, 1);
  assert.deepEqual(recall2.turns('c1', {}).map((t) => t.text), ['hello']);
  store2.close();
});
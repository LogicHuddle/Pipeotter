import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../src/pipeline/page.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);

test('the page has one element for each part', () => {
  for (const id of ['pipelines', 'runs', 'inputs', 'run', 'steps', 'step', 'result']) {
    assert.equal(html.split(` id="${id}"`).length - 1, 1, id);
  }
});

test('the script is inline and parses', () => {
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].trim().length > 0, 'the script is empty');
  assert.doesNotThrow(() => new vm.Script(scripts[0]));
});

test('the script never turns text into HTML and never opens a browser dialog', () => {
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(scripts[0], /innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcdoc/);
  assert.doesNotMatch(scripts[0], /\b(alert|confirm|prompt)\s*\(/);
});

test('the page tells how to make the first pipeline', () => {
  const text = html.replace(/<[^>]+>/g, '');
  assert.ok(text.includes('No pipelines yet. Create one with: pipeotter new pipeline my-pipeline'));
});

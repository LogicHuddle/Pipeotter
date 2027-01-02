import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fill, findRefs } from '../src/pipeline/template.mjs';

const scope = {
  input: { topic: 'tea' },
  steps: { a: { output: { n: 2, tags: ['x'] } }, b: { output: 'see {{input.topic}}' } },
};

test('fills references into text', () => {
  assert.equal(fill('About {{input.topic}}', scope), 'About tea');
  assert.equal(fill('{{ input.topic }}', scope), 'tea');
  assert.equal(fill('N: {{steps.a.output}}', scope), 'N: {"n":2,"tags":["x"]}');
});

test('a value that is only one reference keeps its type', () => {
  assert.deepEqual(fill('{{steps.a.output}}', scope), { n: 2, tags: ['x'] });
  assert.equal(fill('{{steps.a.output.n}}', scope), 2);
});

test('inserted text is not filled again', () => {
  assert.equal(fill('Say {{steps.b.output}}', scope), 'Say see {{input.topic}}');
  assert.equal(fill('{{steps.b.output}}', scope), 'see {{input.topic}}');
});

test('fills arrays and objects, leaving other values alone', () => {
  assert.deepEqual(fill({ q: ['{{input.topic}}', 5, null] }, scope), { q: ['tea', 5, null] });
});

test('a missing value throws, and only own properties count', () => {
  assert.throws(() => fill('{{steps.a.output.nope}}', scope), /steps\.a\.output\.nope has no value/);
  assert.throws(() => fill('{{input.constructor}}', scope), /input\.constructor has no value/);
  assert.throws(() => fill('x {{input.topic.length}}', scope), /input\.topic\.length has no value/);
});

test('finds references in order', () => {
  assert.deepEqual(findRefs({ a: '{{input.x}} {{steps.b.output}}' }), ['input.x', 'steps.b.output']);
  assert.deepEqual(findRefs(['{{ input.my-name }}', { b: 'none' }, 3]), ['input.my-name']);
});

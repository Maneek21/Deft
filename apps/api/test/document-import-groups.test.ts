import assert from 'node:assert/strict';
import test from 'node:test';
import { documentsAtOnce } from '../src/lib/document-import.js';
import { whereItFailed } from '../src/lib/document-import-worker.js';

const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `doc-${i}` }));
const sizes = (bytes: number[]) => new Map(bytes.map((size, i) => [`doc-${i}`, size]));

test('an import goes in groups of at most 25 documents, each once and in their order', () => {
  const groups = documentsAtOnce(docs(60), sizes(Array(60).fill(100)));
  assert.deepEqual(groups.map((group) => group.length), [25, 25, 10]);
  assert.deepEqual(groups.flat(), docs(60));
  assert.deepEqual(documentsAtOnce([], new Map()), []);
});

test('long documents go with fewer others, and one above the limit goes alone', () => {
  const kb = 1024;
  const groups = documentsAtOnce(docs(7), sizes([600 * kb, 424 * kb, 1, 3000 * kb, 10, 500 * kb, 600 * kb]));
  assert.deepEqual(groups.map((group) => group.map((doc) => doc.id)), [
    ['doc-0', 'doc-1'], ['doc-2'], ['doc-3'], ['doc-4', 'doc-5'], ['doc-6'],
  ]);
});

test('an unexpected fault is named by its kind and place, without words of the file', () => {
  const secret = 'the words of the file';
  const plain = whereItFailed(new TypeError(`${secret}\n    at ${secret}`));
  assert.match(plain, /^TypeError at .*document-import-groups\.test\.ts:\d+:\d+\)?$/);
  assert.ok(!plain.includes(secret));
  const system = whereItFailed(Object.assign(new Error(`open '${secret}'`), { code: 'EMFILE' }));
  assert.match(system, /^Error EMFILE at /);
  assert.ok(!system.includes(secret));
  const odd = Object.assign(new Error('x'), { stack: `Error: ${secret}\n    at ${secret}` });
  assert.equal(whereItFailed(odd), 'Error');
  assert.equal(whereItFailed(secret), 'string');
});

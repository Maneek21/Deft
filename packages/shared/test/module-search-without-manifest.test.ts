import assert from 'node:assert/strict';
import test from 'node:test';
import { MODULE_LIMITS, projectModuleRecordSearchWithoutManifest } from '../src/modules.js';

const name = (data: unknown) => projectModuleRecordSearchWithoutManifest(data)?.title ?? null;

test('a record whose app file cannot be read is named by its title or name text', () => {
  assert.deepEqual(projectModuleRecordSearchWithoutManifest({ code: 'K-1', title: '  Saltmarsh   Wren ' }),
    { title: 'Saltmarsh Wren', subtitle: null, text: 'Saltmarsh Wren' });
  assert.equal(name({ code: 'K-1', Name: 'Sandpiper Rose' }), 'Sandpiper Rose');
  assert.equal(name({ NAME: 'Sandpiper Rose', title: 'Saltmarsh Wren' }), 'Saltmarsh Wren');
});

test('without a title or name it falls back to the first text value', () => {
  assert.equal(name({ count: 4, hull: 'Larch clinker', notes: 'Second coat' }), 'Larch clinker');
  assert.equal(name({ title: '   ', name: 7, hull: 'Larch clinker' }), 'Larch clinker');
});

test('ids, numbers, lists and blanks never become a name', () => {
  assert.equal(name({ owner: '3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f', count: 4, tags: ['a', 'b'], flag: true, blank: ' ' }), null);
  assert.equal(name({}), null);
  for (const value of [null, undefined, 'text', 12, ['title'], { title: { nested: 'x' } }]) {
    assert.equal(projectModuleRecordSearchWithoutManifest(value), null);
  }
});

test('the name keeps to the search title limit without splitting a character', () => {
  const long = `${'a'.repeat(MODULE_LIMITS.search_title_chars - 1)}😀tail`;
  const title = name({ title: long })!;
  assert.equal(title.length, MODULE_LIMITS.search_title_chars - 1);
  assert.ok(!/[\uD800-\uDBFF]$/u.test(title));
});

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { apiTestParts } from './api-test-parts.mjs';

const json = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const onDisk = readdirSync(new URL('../apps/api/test', import.meta.url)).filter((name) => name.endsWith('.test.ts')).sort();
const isolated = json('./email-preview-api-isolation.json').isolated;
const ordinary = onDisk.filter((name) => !isolated.includes(name));

test('the parts together are the full list, each file once and in its own way', () => {
  assert.ok(onDisk.length > 1000, `found ${onDisk.length} files`);
  for (const count of [1, 8, 9, 16]) {
    const parts = apiTestParts({ isolated, ordinary }, count);
    assert.equal(parts.length, count);
    assert.deepEqual(parts.flatMap((part) => part.isolated).sort(), isolated);
    assert.deepEqual(parts.flatMap((part) => part.ordinary).sort(), ordinary);
    for (const part of parts) {
      assert.ok(part.ordinary.length > 0);
      assert.deepEqual(part.isolated, [...part.isolated].sort());
      assert.deepEqual(part.ordinary, [...part.ordinary].sort());
    }
  }
});

test('the longest files go first, each to the part with the least to do', () => {
  const times = { typical: { isolated: 3, ordinary: 1 }, seconds: { 'c.test.ts': 10, 'e.test.ts': 5 } };
  const lists = { isolated: ['a.test.ts'], ordinary: ['b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'] };
  assert.deepEqual(apiTestParts(lists, 2, times), [
    { seconds: 10, isolated: [], ordinary: ['c.test.ts'] },
    { seconds: 10, isolated: ['a.test.ts'], ordinary: ['b.test.ts', 'd.test.ts', 'e.test.ts'] },
  ]);
});

test('every file with a time of its own exists', () => {
  assert.deepEqual(Object.keys(json('./api-test-seconds.json').seconds).filter((name) => !onDisk.includes(name)), []);
});

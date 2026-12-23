import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loopbackUrl, random, testDatabaseUrl } from './common.mjs';
import { changePercent, flattenNumbers, median, percentile, rangesApart, spread, summarize } from './stats.mjs';

test('percentile takes the nearest rank and leaves its input alone', () => {
  const values = [5, 1, 4, 2, 3];
  assert.equal(percentile(values, 0), 1);
  assert.equal(percentile(values, 50), 3);
  assert.equal(percentile(values, 95), 5);
  assert.equal(percentile(values, 100), 5);
  assert.deepEqual(values, [5, 1, 4, 2, 3]);
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(percentile(hundred, 95), 95);
  assert.equal(percentile(hundred, 99), 99);
  assert.equal(percentile([], 50), null);
  assert.throws(() => percentile(values, 101), RangeError);
});

test('numbers are sorted as numbers', () => {
  assert.equal(percentile([10, 9, 100], 100), 100);
  assert.equal(median([10, 9, 100]), 10);
});

test('summarize counts and rounds', () => {
  assert.deepEqual(summarize([1.04, 2.06]), { count: 2, p50: 1, p95: 2.1, p99: 2.1, max: 2.1 });
  assert.deepEqual(summarize([]), { count: 0, p50: null, p95: null, p99: null, max: null });
});

test('median and spread of several runs', () => {
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.deepEqual(spread([90, 100, 120]), { median: 100, min: 90, max: 120, percent: 30 });
  assert.equal(spread([0, 0])?.percent, null);
  assert.equal(spread([]), null);
});

test('a difference counts only when the runs do not overlap', () => {
  assert.equal(rangesApart(spread([1, 2, 3])!, spread([4, 5])!), true);
  assert.equal(rangesApart(spread([4, 5])!, spread([1, 2, 3])!), true);
  assert.equal(rangesApart(spread([1, 2, 3])!, spread([3, 5])!), false);
  assert.equal(changePercent(100, 80), -20);
  assert.equal(changePercent(0, 80), null);
});

test('flattenNumbers names every number by its path', () => {
  assert.deepEqual([...flattenNumbers({ a: { b: 1, c: 'x', d: null }, e: 2, f: [3] })], [['a.b', 1], ['e', 2]]);
});

test('only this machine is accepted', () => {
  for (const url of ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001']) assert.ok(loopbackUrl(url));
  for (const url of ['http://example.com', 'http://localhost.example.com', 'http://localhost@example.com', 'http://10.0.0.1',
    'http://0.0.0.0', 'https://127.0.0.1.example.com', 'ftp://localhost']) assert.throws(() => loopbackUrl(url), /this machine|http/);
});

test('only a local database named for tests is accepted', () => {
  assert.ok(testDatabaseUrl('postgres://u:p@127.0.0.1:5432/deft_load_test'));
  for (const url of ['postgres://u:p@127.0.0.1/deft', 'postgres://u:p@db.example.com/deft_test',
    'postgres://u:p@127.0.0.1/deft_test?host=db.example.com']) assert.throws(() => testDatabaseUrl(url));
});

test('the same seed gives the same numbers', () => {
  const draw = (seed: number) => { const next = random(seed); return [next(), next(), next()]; };
  assert.deepEqual(draw(1), draw(1));
  assert.notDeepEqual(draw(1), draw(2));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { quantile, evaluate, inspect, growth } from '../../../../scripts/headless-bench/gates.mjs';

const run = ms => Array.from({ length: 200 }, () => ({ ms, ok: true }));
const group = (...times) => times.map(run);
const check = (runs, base) => evaluate(runs, 'point', 'small', base).failures;

test('nearest rank, median of runs and both CPU budgets', () => {
  const sample = Array.from({ length: 200 }, (_, i) => 200 - i);
  assert.equal(quantile(sample, 95), 190);
  assert.equal(quantile(sample, 99), 198);
  assert.deepEqual(check(group(90, 91, 90)), []);
  assert.deepEqual(check(group(91, 90, 91)), ['p50']);
  assert.deepEqual(evaluate(group(46, 46, 45), 'point', 'large').failures, ['p50']);
  const tail = group(1, 1, 1);
  for (const rows of tail) rows.slice(-11).forEach(row => row.ms = 301);
  assert.deepEqual(check(tail), ['p95']);
});

test('reject missing samples, dropped errors and repeatable regression', () => {
  assert.ok(check(group(1, 1)).length);
  const runs = group(1, 1, 1);
  runs[0].pop();
  runs[1][5].ok = false;
  runs[2][1].ms = NaN;
  assert.ok(check(runs).includes('incomplete'));
  assert.deepEqual(check(group(55, 55, 56), group(50, 50, 50)), []);
  assert.ok(check(group(56, 55, 56), group(50, 50, 50)).includes('regression-p95'));
  assert.ok(check(group(56, 55, 56), []).length);
  assert.equal(growth([2, 21, 51]), true);
  assert.equal(growth([2, 2, 2]), false);
  assert.equal(growth([2, 2]), true);
});

const tool = { name: 'task_get', inputSchema: { type: 'object' } };
const rpc = result => JSON.stringify({ jsonrpc: '2.0', id: 1, result });
const measure = (wire, kind, tokens = s => s.length) => inspect(wire, 200, kind, tokens);
test('wire bytes, duplicate representations, hard limits and malformed results', () => {
  const wire = rpc({ content: [{ type: 'text', text: 'é'.repeat(350) }], structuredContent: { value: 'é'.repeat(350) } });
  const row = measure(wire, 'point');
  assert.equal(row.bytes, Buffer.byteLength(wire));
  assert.ok(row.tokens > 700);
  assert.ok(row.failures.includes('tokens'));
  for (const bad of ['{', '{}', rpc({}), rpc({ isError: true }), wire.replace('"id":1', '"id":2')]) {
    assert.equal(measure(bad, 'point').ok, false);
  }
  assert.ok(measure(rpc({ isError: true }), 'point', () => 201).failures.includes('tokens'));
  assert.equal(inspect(wire, 429, 'point', () => 1).ok, false);
});

test('catalog checks schema, names, per-profile budgets and pagination', () => {
  const catalog = rpc({ tools: [tool] });
  assert.equal(measure(catalog, 'legacy').ok, true);
  assert.ok(measure(catalog, 'read', () => 7001).failures.includes('tokens'));
  assert.ok(measure(rpc({ tools: [{ ...tool, description: '界'.repeat(9000) }] }), 'starter', () => 1).failures.includes('bytes'));
  for (const tools of [[], [{}], [tool, tool], [{ ...tool, inputSchema: {} }],
    [{ ...tool, inputSchema: { type: 'object', required: ['missing'] } }],
    [{ ...tool, outputSchema: { type: 'string' } }]]) {
    assert.equal(measure(rpc({ tools }), 'legacy').ok, false);
  }
  assert.equal(measure(rpc({ tools: [tool], nextCursor: 'more' }), 'legacy').ok, false);
});

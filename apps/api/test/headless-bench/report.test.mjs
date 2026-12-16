import test from 'node:test';
import assert from 'node:assert/strict';
import { project, summarize } from '../../../../scripts/headless-bench/report.mjs';

test('only fixture data is retained, even in nested response text', () => {
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
    content: [{ type: 'text', text: JSON.stringify({ title: 'Parcel 42', email: 'omit', link: 'omit', cursor: 'omit' }) }],
    structuredContent: { title: 'omit' }, extra: 'omit',
  } });
  const result = JSON.stringify(project(wire));
  assert.match(result, /Parcel 42/);
  assert.doesNotMatch(result, /omit/);
  assert.equal(project('unparsed'), null);
});

test('missing observations fail even with a completion marker', () => {
  const report = summarize({ role: 'member', mode: 'small' }, [], { complete: true }, []);
  assert.ok(report.failures.length);
  assert.ok(summarize({ role: 'guest', mode: 'quick' }, [], null).failures.length);
});

test('a complete small check requires all profiles, page sizes and verified writes', () => {
  const info = { role: 'member', mode: 'quick' };
  const row = { ok: true, failures: [], statements: 4, reads: 3, taskReads: 2, oauthReads: 1, profile: 'legacy', round:1, concurrency:1 };
  const rows = [
    { ...row, stage: 'cold', name: 'tools/list' },
    ...['legacy', 'read', 'group', 'personal', 'employee'].map(profile => ({ ...row, stage: 'catalog', profile, name: 'tools/list' })),
    ...[1, 20, 50].map(limit => ({ ...row, name: 'list_my_tasks', stage: 'growth',
      request: { params: { arguments: { limit } } }, returned: limit })),
    ...['tools/list', 'task_get', 'list_my_tasks', 'search', 'task_create', 'attention_digest', 'document_get']
      .map(name => ({ ...row, name, stage: 'warmup' })),
    ...['unrelated','contributed'].map(profile => ({ ...row, stage:'catalog', profile, name:'tools/list' })),
  ];
  const checks = { hiddenTaskDenied:true, readOnlyWriteDenied:true, moduleParity:true, privateRead:true, unrelatedCredentialDenied:true };
  const check = writes => summarize(info, rows, { complete: true, writes, checks }).failures;
  assert.deepEqual(check(1), []);
  assert.ok(summarize(info, rows, { complete:true, writes:1 }).invalid.length);
  rows[0].stage = 'catalog';
  assert.ok(check(1).length);
  rows[0].stage = 'cold';
  assert.ok(check(0).length);
  rows[8].returned = 0;
  assert.ok(check(1).length);
  rows[8].returned = 50;
  rows[8].reads = 51;
  assert.ok(check(1).length);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { terminalModuleBulkCreateParams } from '../src/lib/agent-actions.js';

// A person's own MCP bulk import keeps who it ran as on its settled row, so a
// later reader never mistakes it for an agent's import. That holds whichever
// way the row settles: from live params, or from params an earlier failure
// already scrubbed down to their history fields.

const PRINCIPAL_KEY = '__deft_human_mcp_principal';
const RETRY_KEY = '__deft_bulk_retry_of_action_id';
const person = { kind: 'human_mcp_v1' as const, client_id: 'client-ines-laptop' };

const scrubbed = {
  module_id: 'com.example.site-inspections',
  module_name: 'Site inspections',
  collection_key: 'inspections',
  row_count: 2,
  changed_fields: ['site', 'inspector'],
  input_digest: `sha256:${'b'.repeat(64)}`,
};

const runnable = {
  module_id: 'com.example.site-inspections',
  collection_key: 'inspections',
  expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
  idempotency_key: 'bulk-terminal-principal-key',
  rows: [
    { data: { site: 'North yard', inspector: 'Ines Okafor' } },
    { data: { site: 'South yard', inspector: 'Tomas Reyes' } },
  ],
};

test('scrubbed bulk params keep the verified person who imported them', () => {
  const result = terminalModuleBulkCreateParams(scrubbed, 'org-1', 'user-1', undefined, person);
  assert.deepEqual(result[PRINCIPAL_KEY], person);
  assert.equal(result.module_id, scrubbed.module_id);
  assert.equal(result.input_digest, scrubbed.input_digest);
  assert.equal(result.row_count, 2);
});

test('scrubbed bulk params name no person unless the caller verified one', () => {
  const stored = { ...scrubbed, [PRINCIPAL_KEY]: person };
  assert.equal(PRINCIPAL_KEY in terminalModuleBulkCreateParams(stored, 'org-1', 'user-1'), false);
  assert.equal(PRINCIPAL_KEY in terminalModuleBulkCreateParams(stored, 'org-1', 'user-1', 'employee-1', null), false);
});

test('scrubbed bulk params keep the retry link alongside the person', () => {
  const result = terminalModuleBulkCreateParams({ ...scrubbed, [RETRY_KEY]: 'action-first-try' }, 'org-1', 'user-1', undefined, person);
  assert.equal(result[RETRY_KEY], 'action-first-try');
  assert.deepEqual(result[PRINCIPAL_KEY], person);
});

test('scrubbed bulk params keep a stored key digest, and nothing else under that name', () => {
  const digest = `sha256:${'c'.repeat(64)}`;
  const settle = (idempotency_digest: unknown) => terminalModuleBulkCreateParams({ ...scrubbed, idempotency_digest }, 'org-1', 'user-1');
  assert.deepEqual(settle(digest), { ...scrubbed, idempotency_digest: digest });
  for (const other of ['bulk-terminal-principal-key', `sha256:${'C'.repeat(64)}`, `${digest}0`, 7, undefined]) {
    assert.deepEqual(settle(other), scrubbed, String(other));
  }
});

test('live bulk params settle to history fields and keep the verified person', () => {
  const result = terminalModuleBulkCreateParams(runnable, 'org-1', 'user-1', undefined, person);
  assert.deepEqual(result[PRINCIPAL_KEY], person);
  assert.equal('rows' in result, false);
  assert.equal('idempotency_key' in result, false);
  assert.match(String(result.idempotency_digest), /^sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result), /North yard|Ines Okafor|bulk-terminal-principal-key/);
});

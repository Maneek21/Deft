import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  planStepsForHistory,
  sanitizeAgentBlocksForStorage,
  sanitizeAgentMetadataForStorage,
} from '../src/lib/module-agent-history.js';

test('module tool history preserves protocol shape without record values or idempotency keys', () => {
  const secret = 'history-secret@example.test';
  const rawKey = 'history-idempotency-secret';
  const toolNames = new Map<string, string>();
  const assistant = sanitizeAgentBlocksForStorage([{
    type: 'tool_use',
    id: 'toolu_module_create',
    name: 'module_record_create',
    input: {
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      data: { name: 'History Secret', email: secret },
      expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
      idempotency_key: rawKey,
    },
  }], toolNames) as Array<Record<string, unknown>>;

  assert.equal(assistant[0]?.type, 'tool_use');
  assert.equal(assistant[0]?.name, 'module_record_create');
  assert.deepEqual(assistant[0]?.input, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
    changed_fields: ['email', 'name'],
  });
  assert.doesNotMatch(JSON.stringify(assistant), new RegExp(`${secret}|${rawKey}`));

  const result = sanitizeAgentBlocksForStorage([{
    type: 'tool_result',
    tool_use_id: 'toolu_module_create',
    content: JSON.stringify({ record: { data: { email: secret } } }),
  }], toolNames) as Array<Record<string, unknown>>;
  assert.equal(result[0]?.type, 'tool_result');
  assert.match(String(result[0]?.content), /module_result_redacted/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

test('successful module writes retain validated resource identities for a later turn', () => {
  const toolNames = new Map<string, string>();
  sanitizeAgentBlocksForStorage([{
    type: 'tool_use',
    id: 'toolu_module_create_identity',
    name: 'module_record_create',
    input: {
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      data: { email: 'must-not-survive@example.test' },
    },
  }], toolNames);

  const [result] = sanitizeAgentBlocksForStorage([{
    type: 'tool_result',
    tool_use_id: 'toolu_module_create_identity',
    content: JSON.stringify({
      resource_id: 'module_record:record_123',
      record_id: 'record_123',
      installation_id: 'installation_123',
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      manifest_digest: `sha256:${'a'.repeat(64)}`,
      revision: 1,
      archived: false,
      changed_fields: ['email'],
      replayed: false,
    }),
  }], toolNames) as Array<Record<string, unknown>>;

  const durableResult = JSON.parse(String(result?.content));
  assert.deepEqual(durableResult, {
    status: 'completed',
    operation: 'module_record_create',
    resource_id: 'module_record:record_123',
    record_id: 'record_123',
    installation_id: 'installation_123',
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    revision: 1,
    archived: false,
    changed_fields: ['email'],
    replayed: false,
  });
  assert.doesNotMatch(JSON.stringify(durableResult), /must-not-survive/);
  const [untrustedRehydration] = sanitizeAgentBlocksForStorage([result], toolNames) as Array<Record<string, unknown>>;
  assert.match(String(untrustedRehydration?.content), /module_result_redacted/);
  const [rehydratedResult] = sanitizeAgentBlocksForStorage(
    [result],
    toolNames,
    durableResult,
  ) as Array<Record<string, unknown>>;
  assert.deepEqual(
    JSON.parse(String(rehydratedResult?.content)),
    durableResult,
    'rehydrating already-sanitized history must not erase the durable identifiers',
  );

  const [invalidResult] = sanitizeAgentBlocksForStorage([{
    type: 'tool_result',
    tool_use_id: 'toolu_module_create_identity',
    content: JSON.stringify({
      resource_id: 'module_record:record_123',
      record_id: 'record_123',
      installation_id: 'installation_123',
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      manifest_digest: `sha256:${'a'.repeat(64)}`,
      revision: 1,
      archived: false,
      changed_fields: ['email'],
      replayed: false,
      record: { data: { email: 'extra-secret@example.test' } },
    }),
  }], toolNames) as Array<Record<string, unknown>>;
  assert.match(String(invalidResult?.content), /module_result_redacted/);
  assert.doesNotMatch(String(invalidResult?.content), /extra-secret/);
});

test('legacy module reads are redacted while unrelated tool history remains intact', () => {
  const secret = 'legacy-module-secret';
  const names = new Map<string, string>();
  const assistant = sanitizeAgentBlocksForStorage([{
    type: 'tool_use',
    id: 'toolu_module_get',
    name: 'module_record_get',
    input: { record_id: 'record_123', query: secret },
  }, {
    type: 'tool_use',
    id: 'toolu_task',
    name: 'read_task',
    input: { task_id: 'task_123' },
  }], names) as Array<Record<string, unknown>>;
  assert.deepEqual(assistant[0]?.input, { record_id: 'record_123' });
  assert.deepEqual(assistant[1]?.input, { task_id: 'task_123' });

  const results = sanitizeAgentBlocksForStorage([{
    type: 'tool_result',
    tool_use_id: 'toolu_module_get',
    content: JSON.stringify({ data: { notes: secret } }),
  }, {
    type: 'tool_result',
    tool_use_id: 'toolu_task',
    content: JSON.stringify({ title: 'Keep this task result' }),
  }], names) as Array<Record<string, unknown>>;
  assert.doesNotMatch(String(results[0]?.content), new RegExp(secret));
  assert.match(String(results[1]?.content), /Keep this task result/);
});

test('module tool badges keep safe identities but omit sensitive params', () => {
  const metadata = sanitizeAgentMetadataForStorage({
    tool_calls: [{
      tool: 'module_record_search',
      params: {
        module_id: 'com.deft.contacts',
        query: 'private-search-term',
        limit: 10,
      },
    }],
  });
  assert.deepEqual(metadata.tool_calls, [{
    tool: 'module_record_search',
    params: { module_id: 'com.deft.contacts', limit: 10 },
  }]);
  assert.doesNotMatch(JSON.stringify(metadata), /private-search-term/);
});

test('module task-link history redacts results and raw retry keys', () => {
  const privateTitle = 'Private linked contact sentinel';
  const rawKey = 'module-task-link-history-key';
  const names = new Map<string, string>();
  const assistant = sanitizeAgentBlocksForStorage([{
    type: 'tool_use',
    id: 'toolu_module_task_link',
    name: 'module_record_task_link',
    input: {
      resource_id: 'module_record:record_123',
      task_identifier: 'DEFT-42',
      idempotency_key: rawKey,
    },
  }], names) as Array<Record<string, unknown>>;
  assert.deepEqual(assistant[0]?.input, {
    resource_id: 'module_record:record_123',
    task_identifier: 'DEFT-42',
  });
  assert.doesNotMatch(JSON.stringify(assistant), new RegExp(rawKey));

  const result = sanitizeAgentBlocksForStorage([{
    type: 'tool_result',
    tool_use_id: 'toolu_module_task_link',
    content: JSON.stringify({ title: privateTitle, module_name: 'Contacts' }),
  }], names) as Array<Record<string, unknown>>;
  assert.match(String(result[0]?.content), /module_result_redacted/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateTitle));

  const metadata = sanitizeAgentMetadataForStorage({
    tool_calls: [{
      tool: 'module_record_task_unlink',
      params: {
        resource_id: 'module_record:record_123',
        task_identifier: 'DEFT-42',
        idempotency_key: rawKey,
      },
    }],
  });
  assert.doesNotMatch(JSON.stringify(metadata), new RegExp(rawKey));
});

test('a stored create_plan call keeps no values of app records, and a stored create_task result no title of the linked record', () => {
  const steps = [{ id: 'a', tool: 'module_record_create', params: { module_id: 'test.boats', collection_key: 'boats', data: { name: 'Private name' } } }, { id: 'b', tool: 'create_task', params: { title: 'Call them' } }];
  const kept = [{ ...steps[0], params: { module_id: 'test.boats', collection_key: 'boats', changed_fields: ['name'] } }, steps[1]];
  const names = new Map([['toolu_task', 'create_task']]);
  const result = (content: unknown) => ({ type: 'tool_result', tool_use_id: 'toolu_task', content });
  const linked = { resource_id: 'module_record:one', title: 'Private name', edge_id: 'e' };
  const input = [{ type: 'tool_use', id: 'toolu_plan', name: 'create_plan', input: { title: 'Plan', steps } }, result(JSON.stringify({ task_id: 't', linked_record: linked })), result('no JSON'), result('{ "task_id": "t" }')];
  const before = structuredClone(input);
  assert.deepEqual(sanitizeAgentBlocksForStorage(input, names), [{ ...input[0], input: { title: 'Plan', steps: kept } },
    result(JSON.stringify({ task_id: 't', linked_record: { resource_id: 'module_record:one', edge_id: 'e' } })), result('no JSON'), result('{ "task_id": "t" }')]);
  assert.deepEqual(input, before, 'the running turn keeps its values');
  assert.deepEqual(sanitizeAgentMetadataForStorage({ tool_calls: [{ tool: 'create_plan', params: { title: 'Plan', steps } }] }), { tool_calls: [{ tool: 'create_plan', params: { title: 'Plan', steps: kept } }] });
});

test('the steps of a plan as history keeps them hold no value of an app record, and all else word for word', () => {
  const changed = { status: 'completed', operation: 'module_record_create', resource_id: 'module_record:one', record_id: 'one', installation_id: 'i', module_id: 'test.boats', collection_key: 'boats', revision: 1, archived: false, changed_fields: ['name'], replayed: false };
  const steps = [
    { id: 'a', tool: 'module_record_create', params: { module_id: 'test.boats', data: { name: 'Private name' } }, result: changed, condition: { field: '$step.b.result', operator: 'eq', value: 'Private name' } },
    { id: 'b', tool: 'other_tool', params: { words: 'kept' }, result: { hits: [{ id: 'module_record:one', title: 'Private name' }] } },
    { id: 'c', tool: 'other_tool', params: { words: 'kept' }, result: { hits: ['kept'] }, condition: { field: '$step.b.result.hits', operator: 'empty' } },
    { id: 'd', tool: 'create_task', params: { title: 'Kept' }, result: null },
  ];
  const once = planStepsForHistory(steps) as any[];
  assert.doesNotMatch(JSON.stringify(once), /Private name/);
  assert.deepEqual(once[0].result, changed, 'the ids of what it changed');
  assert.deepEqual(once[0].condition, { field: '$step.b.result', operator: 'eq' });
  assert.equal(once[1].result.status, 'module_result_redacted');
  assert.deepEqual(once.slice(2), steps.slice(2));
  assert.deepEqual(planStepsForHistory(once), once, 'nothing is lost a second time');
  // A plan without apps keeps what it compares with, but not when a plan that reads an app makes it.
  const withoutApps = [{ ...steps[3], condition: { field: 'x', operator: 'eq', value: 'kept' } }];
  const later = { id: 'e', tool: 'create_plan', params: { title: 'Later', steps: withoutApps } };
  assert.deepEqual(planStepsForHistory([later]), [later]);
  const [, made] = planStepsForHistory([{ id: 'r', tool: 'module_record_search', params: { query: 'x' } }, later]) as any[];
  assert.deepEqual(made.params.steps, [{ ...steps[3], condition: { operator: 'eq' } }]);
});

/**
 * Run: pnpm --filter @deft/api test -- receipt-params
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeActionParamsForReceipt,
  sanitizeModuleActionParamsForReceipt,
} from '../src/lib/receipt-params.js';
import { documentTextParamsForViewer, receiptForViewer } from '../src/lib/document-draft-params.js';

test('module receipts retain field names and concurrency metadata but no record values', () => {
  const create = sanitizeModuleActionParamsForReceipt('module_record_create', {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: 'Alice Example', notes: 'Private CRM note' },
    expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
    idempotency_key: 'alice@example.com',
  });
  assert.deepEqual(create, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
    changed_fields: ['name', 'notes'],
  });
  assert.equal(JSON.stringify(create).includes('Alice Example'), false);
  assert.equal(JSON.stringify(create).includes('Private CRM note'), false);
  assert.equal(JSON.stringify(create).includes('alice@example.com'), false);

  const update = sanitizeModuleActionParamsForReceipt('module_record_update', {
    record_id: 'record_1',
    patch: { email: 'private@example.com', company: 'Acme' },
    unset_fields: ['notes', 'company'],
    relations: { company_id: ['private-company-record'] },
    expected_revision: 4,
    expected_manifest_digest: `sha256:${'b'.repeat(64)}`,
    idempotency_key: 'private@example.com',
  });
  assert.deepEqual(update, {
    record_id: 'record_1',
    expected_manifest_digest: `sha256:${'b'.repeat(64)}`,
    expected_revision: 4,
    changed_fields: ['company', 'company_id', 'email', 'notes'],
  });
  assert.equal(JSON.stringify(update).includes('private@example.com'), false);
  assert.equal(JSON.stringify(update).includes('Acme'), false);
  assert.equal(JSON.stringify(update).includes('private-company-record'), false);
});

test('receipt sanitization redacts exact secret keys and keeps audit fields', () => {
  const original = {
    title: 'Rotate connector',
    token_count: 12,
    secretary: 'Ada',
    password: 'hunter2',
    new_password: 'hunter3',
    current_password: 'hunter1',
    token: 'tok_live',
    access_token: 'at_live',
    refresh_token: 'rt_live',
    api_key: 'k_live',
    apiKey: 'camelKey',
    authorization: 'Bearer abc',
    cookie: 'sid=1',
    client_secret: 'cs_live',
    secret: 'shh',
    credentials: { user: 'a', pass: 'b' },
    nested: { Authorization: 'Bearer nested' },
  };
  const sanitized = sanitizeActionParamsForReceipt('task_create', original);

  assert.equal(original.password, 'hunter2');
  assert.equal(sanitized.title, 'Rotate connector');
  assert.equal(sanitized.token_count, 12);
  assert.equal(sanitized.secretary, 'Ada');
  assert.equal(sanitized.password, '[redacted]');
  assert.equal(sanitized.new_password, '[redacted]');
  assert.equal(sanitized.current_password, '[redacted]');
  assert.equal(sanitized.token, '[redacted]');
  assert.equal(sanitized.access_token, '[redacted]');
  assert.equal(sanitized.refresh_token, '[redacted]');
  assert.equal(sanitized.api_key, '[redacted]');
  assert.equal(sanitized.apiKey, '[redacted]');
  assert.equal(sanitized.authorization, '[redacted]');
  assert.equal(sanitized.cookie, '[redacted]');
  assert.equal(sanitized.client_secret, '[redacted]');
  assert.equal(sanitized.secret, '[redacted]');
  assert.equal(sanitized.credentials, '[redacted]');
  assert.deepEqual(sanitized.nested, { Authorization: '[redacted]' });
});

// Lane SECFIX, blind tester round 2. The server only ever writes the title at
// the top of the params, but a rule that hides it does not depend on that.
test('a note_to_wiki title is left out of a receipt, and of another reader\'s card, wherever it sits in the params', () => {
  const title = 'Private title';
  const shapes: Array<[params: unknown, shown: unknown]> = [
    [{ note_id: 'n1', type: 'fact', resolved_note_title: title }, { note_id: 'n1', type: 'fact' }],
    [[{ resolved_note_title: title }], [{}]],
    [{ note_id: 'n1', nested: { resolved_note_title: title, kept: 1 } }, { note_id: 'n1', nested: { kept: 1 } }],
    [{ note_id: 'n1', list: [{ resolved_note_title: title }, 'kept', [{ resolved_note_title: title }]] }, { note_id: 'n1', list: [{}, 'kept', [{}]] }],
  ];
  for (const [params, shown] of shapes) {
    // A receipt stored with the title, as it is shown.
    assert.deepEqual(receiptForViewer({ action_name: 'note_to_wiki', action_params_json: params, result_json: null }).action_params_json, shown);
    // A card, as anyone but its requester reads it.
    assert.deepEqual(documentTextParamsForViewer({ action: 'note_to_wiki', params, user_id: 'requester' }, 'reviewer').params, shown);
    // What a receipt signs and stores.
    assert.equal(JSON.stringify(sanitizeActionParamsForReceipt('note_to_wiki', params)).includes(title), false, JSON.stringify(params));
  }

  // The requester's own card keeps the title.
  const own = { action: 'note_to_wiki', params: shapes[0]![0], user_id: 'requester' };
  assert.equal(documentTextParamsForViewer(own, 'requester'), own);
  // Params that hold no title are returned as they are, and another action's params are not this rule's.
  const plain = { note_id: 'n1', list: [{ a: 1 }] };
  assert.equal(receiptForViewer({ action_name: 'note_to_wiki', action_params_json: plain }).action_params_json, plain);
  assert.deepEqual(sanitizeActionParamsForReceipt('create_reminder', { nested: [{ resolved_note_title: 'kept' }] }), { nested: [{ resolved_note_title: 'kept' }] });

  // A key named __proto__ stays an ordinary key.
  const odd = JSON.parse('{"__proto__": {"resolved_note_title": "Private title", "x": 1}, "note_id": "n1"}');
  const shownOdd = receiptForViewer({ action_name: 'note_to_wiki', action_params_json: odd }).action_params_json;
  assert.equal(JSON.stringify(shownOdd), '{"__proto__":{"x":1},"note_id":"n1"}');
  assert.equal(Object.getPrototypeOf(shownOdd), Object.prototype);

  // Params nested too deep to read through are not shown.
  let deep: unknown = { resolved_note_title: title };
  for (let level = 0; level < 500; level++) deep = [deep];
  assert.equal(JSON.stringify(receiptForViewer({ action_name: 'note_to_wiki', action_params_json: deep }).action_params_json).includes(title), false);
});

test('a task receipt signed with the title of the linked record is shown without it', () => {
  const linked = { resource_id: 'module_record:r1', edge_id: 'e1' };
  const receipt = { id: 'x', action_name: 'create_task', action_params_json: { title: 'Call them', link_record: 'module_record:r1' }, result_json: { task_id: 't1', linked_record: linked } };
  const old = { ...receipt, action_params_json: { ...receipt.action_params_json, link_record_title: 'Private name' }, result_json: { task_id: 't1', linked_record: { ...linked, title: 'Private name' } } };
  assert.deepEqual(receiptForViewer(old), receipt);
  assert.equal(old.result_json.linked_record.title, 'Private name', 'what was signed stays');
  for (const other of [receipt, { ...receipt, result_json: { task_id: 't1' } }, { ...receipt, action_params_json: null, result_json: null }]) assert.deepEqual(receiptForViewer(other), other);
});

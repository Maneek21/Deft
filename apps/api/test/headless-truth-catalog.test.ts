import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHumanToolSchemas, humanToolHasRequiredScope, humanWorkspaceCapabilities } from '../src/lib/mcp-tools/human.js';
import { toolSchemas } from '../src/lib/mcp-tools/index.js';
import { REMOTE_MCP_DEFAULT_READ_SCOPES, REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES } from '../src/lib/oauth-mcp.js';

const full = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const employee = JSON.stringify(toolSchemas);
const writes = ['task_create', 'task_update', 'task_bulk_update', 'send_message', 'message_post', 'comment_on_task',
  'note_create', 'note_update', 'note_archive', 'document_create', 'document_edit', 'calendar_event_cancel'];
function catalog(scopes: readonly string[]) {
  const tools = buildHumanToolSchemas(toolSchemas as unknown as Record<string, unknown>[])
    .filter(tool => humanToolHasRequiredScope(scopes, String(tool.name)));
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } });
  return Object.fromEntries(JSON.parse(wire).result.tools.map((tool: { name: string }) => [tool.name, tool]));
}

test('personal discovery describes the work that still needs Deft, even for admins', async () => {
  for (const scopes of [[...REMOTE_MCP_DEFAULT_READ_SCOPES], full]) {
    const tools = catalog(scopes);
    const result = await humanWorkspaceCapabilities({}, { org_id: 'org', user_id: 'user', principal_kind: 'oauth', role: 'admin', scopes });
    const capabilities = JSON.parse(result.content[0]!.text);
    assert.equal(capabilities.operationally_headless, false);
    assert.deepEqual(capabilities.granted_scopes, scopes);
    assert.equal(capabilities.role, 'admin');
    assert.match(capabilities.guidance, /ask.*updates/i);
    assert.doesNotMatch(capabilities.ui_only.join(' '), /uploads/i);
    for (const gap of [/chat/i, /who can open an existing document/i, /invitations/i, /membership/i]) {
      assert.match(capabilities.ui_only.join(' '), gap);
    }
    for (const name of references(capabilities.guidance)) {
      assert.ok(tools[name] && capabilities.available_tools.includes(name));
    }
    for (const name of writes) {
      assert.equal(Boolean(tools[name]), scopes === full, name);
      assert.equal(capabilities.available_tools.includes(name), scopes === full, name);
    }
    for (const [name, tool] of Object.entries(tools)) assert.doesNotMatch(JSON.stringify(tool), /native_mentions_resolve/, name);
    for (const name of ['task_create', 'task_update', 'send_message', 'message_post']) {
      if (tools[name]) assert.doesNotMatch(JSON.stringify(tools[name]), /shadow user|queued_for_approval|reviews the proposal/);
    }
    assert.match(tools.native_mentions_search.description, /exact returned token.*verify.*saved/i);
    assert.match(tools.native_mentions_search.description, /tasks require read:tasks.*wiki pages require read:wiki/i);
    assert.match(tools.native_mentions_search.inputSchema.properties.query.description, /document title/i);
  }
});

// Walk nested descriptions too. These names are fields in the guidance, not calls.
function references(copy: string) {
  const fields = new Set(['ui_only', 'idempotency_key', 'due_date', 'task_ids', 'task_id', 'project_id', 'user_id', 'person_name']);
  return (copy.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []).filter(word => !fields.has(word));
}

test('personal guidance points to published tools under the relevant grants', () => {
  for (const [scopes, names] of [
    [['read:workspace'], ['note_list', 'note_get', 'native_mentions_search']],
    [['write:workspace'], ['note_create', 'note_update', 'note_archive']],
    [['write:tasks'], ['task_update']],
    [['write:tasks', 'read:workspace'], ['task_create']],
    [['write:messages', 'read:workspace', 'read:messages'], ['message_post', 'send_message']],
  ] as const) {
    const tools = catalog(scopes);
    for (const name of names) {
      assert.ok(tools[name], name);
      JSON.stringify(tools[name], (key, value) => {
        if (key === 'description' && typeof value === 'string') {
          for (const ref of references(value)) assert.ok(tools[ref], name + ' recommends ' + ref);
        }
        return value;
      });
    }
    if (tools.note_list) {
      assert.match(tools.note_list.description, /^Deprecated: use document_search\./);
      assert.match(tools.note_get.description, /^Deprecated: use document_get\./);
    }
  }
});

for (const [scope, name, lookups, fields] of [
  ['write:tasks', 'task_create', ['resolve_project', 'resolve_member', 'resolve_targets'], ['project_name', 'assignee_name']],
  ['write:messages', 'send_message', ['resolve_space', 'resolve_member'], ['space_id', 'space_name', 'person_name']],
] as const) {
  test(scope + ' alone offers an exact target without requiring a lookup', () => {
    const tools = catalog([scope]);
    const tool = tools[name];
    assert.match(tool.description, /exact IDs.*never guess/i);
    for (const lookup of lookups) {
      assert.equal(tools[lookup], undefined);
      assert.ok(catalog(full)[lookup]);
      const required = lookup === 'resolve_space' ? 'read:messages' : 'read:workspace';
      const sentence = tool.description.split('. ').find((part: string) => part.includes(lookup));
      assert.ok(sentence?.startsWith('With ' + required + ','), lookup);
    }
    for (const field of fields) {
      assert.match(tool.inputSchema.properties[field].description, /exact|confirm/i);
    }
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /resolve_(targets|member|project|space)/);
    for (const entry of Object.values(tools)) {
      assert.doesNotMatch(JSON.stringify(entry), /retry-safe|returns the first successful result|applied once/i);
    }
  });
}

test('personal assignments and messages distinguish attempts from results', () => {
  const tools = catalog(full);
  for (const name of ['task_create', 'task_update']) {
    assert.match(tools[name].description, /attempts.*dispatch.*completion/i);
  }
  const update = tools.task_update;
  assert.doesNotMatch(tools.task_create.description, /same assignee/i);
  assert.match(update.description, /same assignee/i);
  assert.match(update.description, /ignores.*due_date.*comment.*comment_on_task/i);
  assert.match(update.description, /rejects.*only.*due_date.*comment/i);
  assert.match(update.description, /task_bulk_update.*task_ids.*updates\.due_date/);
  assert.match(update.description, /clear.*null/i);
  assert.equal(tools.task_bulk_update.inputSchema.properties.task_ids.minItems, 1);
  assert.ok(tools.task_bulk_update.inputSchema.properties.updates.properties.due_date);
  const patch = update.inputSchema.properties.patch.properties;
  assert.match(patch.due_date.description, /ignored.*task_bulk_update.*task_ids.*updates\.due_date/i);
  assert.match(patch.comment.description, /ignored.*comment_on_task/i);
  for (const field of [patch.comment, patch.due_date]) {
    assert.match(field.description, /rejected.*supported field/i);
  }
  assert.match(tools.message_post.description, /connected (person|user|human).*prefer send_message/i);
  for (const name of ['send_message', 'comment_on_task', 'resolve_targets', 'resolve_member', 'resolve_project', 'resolve_space']) {
    assert.ok(tools[name], name);
  }
  for (const name of ['task_update', 'message_post', 'send_message']) {
    assert.match(tools[name].inputSchema.properties.source_message_id.description, /ignored/i);
  }
  assert.equal(JSON.stringify(toolSchemas), employee);
  const original = JSON.parse(employee);
  const description = (name: string) => original.find((tool: { name: string }) => tool.name === name).description;
  assert.match(description('native_mentions_search'), /native_mentions_resolve/);
  assert.match(description('message_post'), /shadow user/);
  assert.match(description('task_update'), /queued_for_approval/);
});

test('Drive note placement is creation only and trash and cancellation are destructive', () => {
  const tools = catalog(full);
  const create = tools.note_create;
  assert.match(create.description, /^Deprecated: use document_create\. .*Drive document.*private.*org.*space/i);
  assert.match(create.inputSchema.properties.visibility.description, /private/i);
  assert.match(create.inputSchema.properties.visibility_space_id.description, /required.*space/i);
  const update = tools.note_update;
  assert.match(update.description, /^Deprecated: use document_edit\. .*Drive document.*suggestion.*unsupported/i);
  for (const field of ['visibility', 'visibility_space_id']) {
    assert.match(update.inputSchema.properties[field].description, /unsupported/i);
  }
  assert.match(tools.note_archive.description, /^Deprecated: use the Deft app \(move the document to the trash\)\. .*Drive document.*trash/i);
  for (const name of ['note_archive', 'calendar_event_cancel']) {
    assert.deepEqual(tools[name].annotations, { readOnlyHint: false, destructiveHint: true });
  }
});

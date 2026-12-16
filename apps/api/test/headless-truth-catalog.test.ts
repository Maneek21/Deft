import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHumanToolSchemas, humanToolHasRequiredScope, humanWorkspaceCapabilities } from '../src/lib/mcp-tools/human.js';
import { toolSchemas } from '../src/lib/mcp-tools/index.js';
import { REMOTE_MCP_DEFAULT_READ_SCOPES, REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES } from '../src/lib/oauth-mcp.js';

const full = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const employee = JSON.stringify(toolSchemas);
const writes = ['task_create', 'task_update', 'send_message', 'message_post', 'comment_on_task',
  'note_create', 'note_update', 'note_archive', 'document_create', 'document_edit', 'calendar_event_cancel'];
function catalog(scopes: readonly string[]) {
  const tools = buildHumanToolSchemas(toolSchemas as unknown as Record<string, unknown>[])
    .filter(tool => humanToolHasRequiredScope(scopes, String(tool.name)));
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } });
  console.info('Native personal tools', tools.length, 'bytes', Buffer.byteLength(wire));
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
    for (const gap of [/chat/i, /sharing/i, /uploads/i, /invitations/i, /membership/i]) {
      assert.match(capabilities.ui_only.join(' '), gap);
    }
    for (const name of ['attention_digest', 'resolve_targets']) {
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
  }
});

test('personal assignments and messages distinguish attempts from results', () => {
  const tools = catalog(full);
  for (const name of ['task_create', 'task_update']) {
    assert.match(tools[name].description, /attempts.*dispatch.*same assignee.*completion/i);
  }
  const update = tools.task_update;
  assert.match(update.description, /ignores.*due_date.*comment.*comment_on_task/i);
  const patch = update.inputSchema.properties.patch.properties;
  assert.match(patch.due_date.description, /ignored/i);
  assert.match(patch.comment.description, /ignored.*comment_on_task/i);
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

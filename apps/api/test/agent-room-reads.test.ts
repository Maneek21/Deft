/** Every read tool has a place in the room rule (lib/mcp-tools/room-reads.ts). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PRIVATE_MCP_TOOL_NAMES } from '../src/lib/app-private-mcp-contract.js';
import { audienceIsWider, type DeftyAudience } from '../src/lib/defty-audience.js';
import { READ_ONLY_TOOLS, WRITE_TOOLS } from '../src/lib/mcp-tools/index.js';
import { READ_TOOL_PLACES, REQUEST_HEADER, ROOM_LOOKUP_REFUSAL, roomLookupRefusal } from '../src/lib/mcp-tools/room-reads.js';
import type { RoomReads } from '../src/lib/mcp-tools/types.js';

const room = (lookups: RoomReads['lookups']): RoomReads => ({
  lookups, audience: { orgId: 'o', conversationId: 'r', askerId: 'a', shared: true, readerIds: ['a', 'b'], narrowReaderIds: [], agentProjectScopes: [] },
});

test('a read tool nobody placed fails here: decide what it shows in a room, then add it to READ_TOOL_PLACES', () => {
  assert.deepEqual(Object.keys(READ_TOOL_PLACES).sort(), [...Object.keys(READ_ONLY_TOOLS), ...PRIVATE_MCP_TOOL_NAMES].sort());
  for (const tool of PRIVATE_MCP_TOOL_NAMES) assert.equal(READ_TOOL_PLACES[tool], 'direct');
});

test('every write tool has a place before it may return details to a room', async () => {
  const rules = await import('../src/lib/mcp-tools/room-reads.js');
  assert.deepEqual(Object.keys(rules.WRITE_TOOL_PLACES ?? {}).sort(), Object.keys(WRITE_TOOLS).sort());
  // Only housekeeping and append-only telemetry may skip reader checks.
  const work = Object.entries({ ...READ_TOOL_PLACES, ...rules.WRITE_TOOL_PLACES })
    .filter(([, place]) => place === 'work').map(([name]) => name);
  assert.deepEqual(work.sort(), ['renew_work_lease', 'cancel_work_lease', 'ping_alive', 'delegation_self_report',
    'record_conversation_turn', 'record_decision', 'record_outcome', 'record_reasoning_step', 'record_action_attempt'].sort());
});

test('a lookup that can\'t be held is refused while others read', () => {
  const answers = (tool: string) => (['all', 'members', 'none'] as const).map((lookups) => roomLookupRefusal(tool, room(lookups)) === null);
  assert.deepEqual(answers('task_query'), [true, true, true]);
  assert.deepEqual(answers('ping_alive'), [true, true, true]);
  assert.deepEqual(answers('module_record_get'), [true, true, false]);
  for (const tool of ['capability_list', 'capability_get', 'module_record_task_links']) {
    assert.deepEqual(answers(tool), [true, true, false], tool);
  }
  for (const tool of ['app_action_batch_propose', 'app_action_batch_get', 'app_action_batch_cancel', 'app_binding_invoke', 'app_run_get']) {
    assert.deepEqual(answers(tool), [true, false, false], tool);
  }
  assert.deepEqual(answers('team_workload'), [true, false, false]);
  assert.deepEqual(answers('a_tool_added_later'), [true, false, false], 'one without a place is refused');
  assert.equal(roomLookupRefusal('team_workload', undefined), null, 'outside any request nothing is refused');
  assert.equal(ROOM_LOOKUP_REFUSAL, 'Only available in a direct message with your owner.');
  for (const tool of ['team_list', 'module_record_create', 'capability_list']) {
    assert.equal(roomLookupRefusal(tool, room('none')), 'Not available in a conversation with a guest.');
  }
});

test('the header the bridge sends is the one the server reads', () => {
  const bridge = readFileSync(new URL('../../../packages/agent-bridge/src/runners.ts', import.meta.url), 'utf8');
  assert.ok(bridge.includes("'X-Deft-Channel-Event'") && REQUEST_HEADER === 'x-deft-channel-event');
});

test('approval parameters leave server-resolved fields to the server', async () => {
  const { normalizeMcpApprovalAction } = await import('../src/lib/mcp-approval-actions.js');
  const supplied = { resolved_space_id: 'private', resolved_project_id: 'project', resolved_task_id: 'task', resolved_task_title: 'Title' };
  const target = { space_id: 'shared' };
  const message = normalizeMcpApprovalAction('send_message', { ...supplied, target, content: 'Hello' }, 'agent');
  assert.deepEqual(message, { ok: true, action: 'send_message', params: { target, content: 'Hello', caller_employee_slug: 'agent' } });
  const stored = normalizeMcpApprovalAction('send_message', { resolved_space_id: 'dm', target: { user_id: 'sam' } }, 'agent', 'stored');
  assert.ok(stored.ok && stored.params.resolved_space_id === 'dm');
  const legacy = normalizeMcpApprovalAction('send_message', { ...supplied, target, requested_by_agent: 'agent' }, 'agent', 'stored');
  assert.ok(legacy.ok && !('resolved_space_id' in legacy.params));
  const comment = normalizeMcpApprovalAction('add_task_comment', { ...supplied, task_id: 'visible', comment: 'Update' }, 'agent');
  assert.deepEqual(comment, { ok: true, action: 'task_update', params: {
    task_id: 'visible', patch: { comment: 'Update' }, caller_employee_slug: 'agent',
  } });
});

test('an audience is wider with a new reader, or with one who sees less of the workspace than before', () => {
  const read = (readerIds: string[], agentProjectScopes: string[][], narrowReaderIds: string[] = []): DeftyAudience =>
    ({ orgId: 'o', conversationId: 'r', askerId: 'a', shared: true, readerIds, narrowReaderIds, agentProjectScopes });
  const before = read(['a', 'b', 'bot'], [['garden']], ['bot']);
  const wider = (now: DeftyAudience) => audienceIsWider(before, now);
  assert.equal(wider(before), false);
  assert.equal(wider(read(['a', 'bot'], [['garden']], ['bot'])), false, 'somebody left');
  assert.equal(wider(read(['a', 'b', 'c', 'bot'], [['garden']], ['bot'])), true, 'somebody came');
  assert.equal(wider(read(['a', 'b', 'bot'], [['garden']], ['b', 'bot'])), true, 'a member became a guest');
  assert.equal(wider(read(['a', 'b', 'bot'], [['garden', 'pier']], ['bot'])), false, 'the agent was given one project more');
  assert.equal(wider(read(['a', 'b', 'bot'], [], ['bot'])), false, 'and all of them');
  assert.equal(wider(read(['a', 'b', 'bot'], [['pier']], ['bot'])), true, 'it was given another one instead');
  assert.equal(wider(read(['a', 'b', 'bot'], [['garden'], ['pier']], ['bot'])), true, 'a second agent works elsewhere');
  assert.equal(audienceIsWider(read(['a', 'bot'], [], ['bot']), read(['a', 'bot'], [['garden']], ['bot'])), true, 'it was limited to one');
});

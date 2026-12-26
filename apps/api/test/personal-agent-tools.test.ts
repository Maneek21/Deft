/** What a member's own Claude or Codex gets of every tool, and how the workspace switch is read. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRIVATE_MCP_TOOL_NAMES } from '../src/lib/app-private-mcp-contract.js';
import { ALL_TOOLS, READ_ONLY_TOOLS, WRITE_TOOLS } from '../src/lib/mcp-tools/index.js';
import { PERSONAL_TOOLS, personalToolAllowed } from '../src/lib/mcp-tools/personal-access.js';
import { READ_TOOL_PLACES, WRITE_TOOL_PLACES } from '../src/lib/mcp-tools/room-reads.js';
import { isPersonalAgent, personalAgentProgram, PERSONAL_AGENTS_ON_BY_DEFAULT, personalAgentsOn, withCurrentSwitch } from '../src/lib/personal-agent-rule.js';

const named = (outcome: string) => Object.keys(PERSONAL_TOOLS).filter((tool) => PERSONAL_TOOLS[tool] === outcome).sort();

test('a tool nobody decided on fails here: say what a personal agent gets of it in PERSONAL_TOOLS', () => {
  assert.deepEqual(Object.keys(PERSONAL_TOOLS).sort(), [...new Set([
    ...Object.keys(ALL_TOOLS), ...Object.keys(READ_ONLY_TOOLS), ...Object.keys(WRITE_TOOLS), ...PRIVATE_MCP_TOOL_NAMES,
  ])].sort());
  assert.equal(personalToolAllowed('a_tool_added_later'), false);
  assert.equal(personalToolAllowed('constructor'), false);
});

test('the outcome of every tool', () => {
  assert.deepEqual(named('limited'), [
    'attachment_list', 'attachment_read', 'document_comment', 'document_create', 'document_edit', 'document_get', 'document_search', 'document_send',
    'drive_list', 'fetch_unread', 'member_list', 'memory_list', 'memory_recall', 'memory_update', 'memory_write', 'message_post', 'messages_search',
    'native_mentions_resolve', 'native_mentions_search', 'platform_context', 'poll_pending_work', 'project_progress', 'record_progress',
    'request_human_approval', 'send_message', 'sheet_read_range', 'sheet_write_cells', 'space_memory_get', 'space_memory_set', 'task_create',
    'task_detail', 'task_query', 'task_update', 'team_list', 'thread_fetch', 'wiki_create', 'wiki_update', 'work_item_close',
  ]);
  assert.deepEqual(named('own'), [
    'cancel_work_lease', 'delegation_self_report', 'ping_alive', 'record_action_attempt', 'record_conversation_turn', 'record_decision',
    'record_outcome', 'record_reasoning_step', 'renew_work_lease',
  ]);
});

test('a limited tool is one whose rows the readers limit, and an own tool looks nothing up', () => {
  const places = { ...READ_TOOL_PLACES, ...WRITE_TOOL_PLACES };
  for (const tool of named('limited')) assert.ok(places[tool] === 'held' || tool === 'team_list', `${tool} is ${places[tool]}`);
  for (const tool of named('own')) assert.equal(places[tool], 'work', tool);
});

test('the switch: missing is the default, unreadable is off', () => {
  assert.equal(PERSONAL_AGENTS_ON_BY_DEFAULT, true);
  assert.equal(personalAgentsOn({}), PERSONAL_AGENTS_ON_BY_DEFAULT);
  assert.equal(personalAgentsOn({ personal_agents: true }), true);
  for (const config of [{ personal_agents: false }, { personal_agents: 'true' }, { personal_agents: null }, { personal_agents: 1 }, [], 'x', null, undefined]) {
    assert.equal(personalAgentsOn(config), false, JSON.stringify(config));
  }
});

test('another setting written back whole keeps the switch of the row', () => {
  assert.deepEqual(withCurrentSwitch({ embed: 1, personal_agents: true }, { personal_agents: false }), { embed: 1, personal_agents: false });
  assert.deepEqual(withCurrentSwitch({ embed: 1, personal_agents: false }, {}), { embed: 1 });
  assert.deepEqual(withCurrentSwitch({ embed: 1 }, []), { embed: 1, personal_agents: false });
});

test('an unknown mark still counts as a personal agent', () => {
  assert.equal(isPersonalAgent({ personal_agent: 'other' }), true);
  assert.equal(personalAgentProgram({ personal_agent: 'other' }), null);
  assert.equal(isPersonalAgent({ access_policy: {} }), false);
});

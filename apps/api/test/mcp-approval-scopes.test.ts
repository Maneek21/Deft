import assert from 'node:assert/strict';
import test from 'node:test';

import { TOOL_APPROVAL_TIERS } from '../src/lib/agent-approval.js';
import { ACTION_TOOLS } from '../src/lib/agent-tools.js';
import { MCP_ACTION_KINDS } from '../src/lib/mcp-approval-actions.js';
import { MCP_APPROVAL_WRITE_SCOPES, mcpApprovableActionNames } from '../src/lib/mcp-approval-scopes.js';

const WRITE_SCOPES = ['write:tasks', 'write:messages', 'write:wiki', 'write:calendar', 'write:modules', 'write:workspace', 'invoke:apps'];

/** Kinds that nobody approves over MCP, whatever their key may do: an owner or admin presses the button on the web. */
const WEB_ONLY = ['app_reminder_propose'];

test('every action kind that can wait for approval says which scopes approving it over MCP needs', () => {
  const kinds = new Set<string>([
    ...Object.keys(TOOL_APPROVAL_TIERS),
    ...ACTION_TOOLS,
    ...MCP_ACTION_KINDS,
    'app_run_invoke',
    'app_record_mirror_nominate',
  ]);
  const missing = [...kinds].filter((kind) => !Object.hasOwn(MCP_APPROVAL_WRITE_SCOPES, kind));
  assert.deepEqual(missing, WEB_ONLY, 'add these kinds to MCP_APPROVAL_WRITE_SCOPES');
  for (const [kind, scopes] of Object.entries(MCP_APPROVAL_WRITE_SCOPES)) {
    for (const scope of scopes) assert.ok(WRITE_SCOPES.includes(scope), `${kind} needs ${scope}, which is not a write scope`);
  }
});

test('a token approves only what it could do directly', () => {
  const workspaceOnly = mcpApprovableActionNames(['read:workspace', 'write:workspace']);
  for (const kind of ['create_task', 'task_create', 'post_message', 'send_message', 'document_send', 'wiki_write', 'workspace_plan_import', 'module_record_bulk_create']) {
    assert.ok(!workspaceOnly.includes(kind), `${kind} must need more than write:workspace`);
  }
  for (const kind of ['create_note', 'create_reminder', 'list_agent_employees']) assert.ok(workspaceOnly.includes(kind), kind);

  const tasks = mcpApprovableActionNames(['write:workspace', 'write:tasks']);
  assert.ok(tasks.includes('create_task') && tasks.includes('workspace_plan_import'));
  assert.ok(!tasks.includes('post_message') && !tasks.includes('module_record_task_link'));

  const links = mcpApprovableActionNames(['write:workspace', 'write:modules']);
  assert.ok(links.includes('module_record_bulk_create'));
  assert.ok(!links.includes('module_record_task_link'), 'a task link also needs write:tasks');
  assert.ok(mcpApprovableActionNames(['write:workspace', 'write:modules', 'write:tasks']).includes('module_record_task_link'));

  const everything = mcpApprovableActionNames(WRITE_SCOPES);
  for (const kind of WEB_ONLY) assert.ok(!everything.includes(kind), kind);
  assert.deepEqual([...everything].sort(), Object.keys(MCP_APPROVAL_WRITE_SCOPES).sort());
});

test('approval-only connections cannot release App Runs or nominate record mirrors', () => {
  for (const [kind, permission] of [['app_run_invoke', 'invoke:apps'], ['app_record_mirror_nominate', 'write:modules']] as const) {
    const decision = ['read:workspace', 'approve:actions'];
    for (const extra of [[], [permission], ['write:workspace']]) {
      assert.ok(!mcpApprovableActionNames([...decision, ...extra]).includes(kind), kind);
    }
    assert.ok(mcpApprovableActionNames(['write:workspace', permission]).includes(kind), kind);
  }
});

test('approval permission alone cannot authorize a workspace write', () => {
  const approvals = mcpApprovableActionNames(['approve:actions']);
  for (const action of ['create_note', 'create_reminder', 'create_plan', 'create_document', 'edit_document',
    'comment_on_document', 'write_sheet_cells', 'manage_agent_employee', 'manage_mcp_connection', 'manage_triggers']) {
    assert.ok(!approvals.includes(action), action);
    assert.ok(mcpApprovableActionNames(['write:workspace']).includes(action), action);
  }
  const taskReviewer = mcpApprovableActionNames(['approve:actions', 'write:tasks']);
  assert.ok(taskReviewer.includes('create_task'));
  assert.ok(!taskReviewer.includes('workspace_plan_import'), 'plan imports can also create projects');
});

// What every approval says about itself: how carefully it must be read, whether
// it runs in a connected tool, where it will land and who proposed it
// (lib/approval-review-facts.ts). The rules on their own; every route carrying
// them is in approval-review-facts-db.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { EXTERNAL_DECISION_SOURCE } from '../src/lib/external-decisions.js';
import { HELD_AS_DESTRUCTIVE, TOOL_APPROVAL_TIERS } from '../src/lib/agent-approval.js';
import {
  DEFTY_ACTION_SOURCES,
  approvalContentWithheld,
  approvalProposer,
  proposerWithoutEmployee,
  approvalReviewLevel,
  approvalTargetRef,
  cachedToolAnnotations,
  firstWords,
  isConnectedToolAction,
  type ApprovalTargetRef,
} from '../src/lib/approval-review-facts.js';

const row = (action: string, extra: Record<string, unknown> = {}) => ({
  action, params: {} as unknown, approval_tier: TOOL_APPROVAL_TIERS[action] ?? 'full',
  mcp_connection_id: null as string | null, source: 'native' as string | null,
  agent_employee_id: null as string | null, user_id: 'asker', conversation_id: null as string | null,
  ...extra,
});
const HARMLESS = { readOnlyHint: false, destructiveHint: false };

// ── How carefully it must be read ──

test('a destructive or workspace-wide action asks to be confirmed', () => {
  for (const action of ['remove_member', 'delete_task', 'delete_anything', 'module_record_bulk_create', 'note_to_wiki', 'remove_dependency']) {
    assert.equal(approvalReviewLevel(row(action), undefined), 'confirm', action);
  }
  assert.equal(approvalReviewLevel(row('manage_triggers', { params: { action: 'delete' }, approval_tier: 'quick' }), undefined), 'confirm');
  assert.equal(approvalReviewLevel(row('manage_triggers', { params: { action: 'create' }, approval_tier: 'quick' }), undefined), 'card');
});

test('a connected tool is always opened first, and a harmful or unknown one is confirmed', () => {
  for (const approval_tier of ['quick', 'full']) {
    const invoice = row('mcp__x__send_invoice', { approval_tier, mcp_connection_id: 'conn' });
    assert.equal(approvalReviewLevel(invoice, HARMLESS), 'open', `${approval_tier}, described as harmless`);
    assert.equal(approvalReviewLevel(invoice, null), 'open', `${approval_tier}, in the cache with no hints`);
    assert.equal(approvalReviewLevel(invoice, { destructiveHint: true }), 'confirm', `${approval_tier}, says it destroys`);
    assert.equal(approvalReviewLevel(invoice, undefined), 'confirm', `${approval_tier}, no description kept`);
  }
  assert.equal(approvalReviewLevel(row('mcp__x__delete_contact', { mcp_connection_id: 'conn' }), HARMLESS), 'confirm');
});

test('an action held above its own tier is opened; one at its own tier is decided on the card', () => {
  assert.equal(approvalReviewLevel(row('create_task', { approval_tier: 'full' }), undefined), 'open');
  assert.equal(approvalReviewLevel(row('something_new', { approval_tier: 'full' }), undefined), 'open', 'no entry of its own');
  assert.equal(approvalReviewLevel(row('constructor', { approval_tier: 'full' }), undefined), 'open', 'never an inherited name');
  for (const action of ['create_task', 'post_message', 'message_post', 'document_send', 'create_document']) {
    assert.equal(approvalReviewLevel(row(action), undefined), 'card', action);
  }
});

test('an action Deft has no entry for is never decided on the card', () => {
  for (const action of ['something_new', 'add_task_comment', 'constructor']) for (const approval_tier of ['quick', 'auto', 'anything']) {
    assert.equal(approvalReviewLevel(row(action, { approval_tier }), undefined), 'confirm', `${action}, ${approval_tier}`);
  }
});

test('only a tool of a connection is a connected tool', () => {
  assert.equal(isConnectedToolAction(row('mcp__x__send_invoice')), true);
  assert.equal(isConnectedToolAction(row('send_invoice', { mcp_connection_id: 'conn' })), true);
  for (const action of ['task_create', 'message_post', 'create_task']) {
    assert.equal(isConnectedToolAction(row(action, { source: 'mcp', agent_employee_id: 'emp' })), false, action);
  }
});

test("a tool's hints come from its own entry in the kept tool list", () => {
  const cache = [
    { name: 'mcp__x__send_invoice', originalName: 'send_invoice', annotations: { destructiveHint: true } },
    { name: 'mcp__x__list_invoices', originalName: 'list_invoices' },
  ];
  assert.deepEqual(cachedToolAnnotations(cache, 'mcp__x__send_invoice'), { destructiveHint: true });
  assert.deepEqual(cachedToolAnnotations(cache, 'send_invoice'), { destructiveHint: true }, 'the bare name of a row that holds its connection');
  assert.equal(cachedToolAnnotations(cache, 'mcp__x__list_invoices'), null, 'kept, with no hints');
  assert.equal(cachedToolAnnotations(cache, 'mcp__x__gone'), undefined);
  for (const none of [null, undefined, {}, [], [null, 'x']]) assert.equal(cachedToolAnnotations(none, 'mcp__x__send_invoice'), undefined);

  const colliding = [
    { name: 'mcp__odd__mcp__odd__tool', originalName: 'mcp__odd__tool', annotations: { readOnlyHint: true } },
    { name: 'mcp__odd__tool', originalName: 'tool', annotations: { destructiveHint: true } },
  ];
  assert.deepEqual(cachedToolAnnotations(colliding, 'mcp__odd__tool'), { destructiveHint: true }, 'full name wins over originalName');
  assert.deepEqual(cachedToolAnnotations(colliding, 'mcp__odd__mcp__odd__tool'), { readOnlyHint: true });
  assert.deepEqual(cachedToolAnnotations(colliding, 'tool'), { destructiveHint: true });
});

// ── Who proposed it ──

const DEFTY_ROW = { slug: 'defty-system', runtime_kind: 'defty_system', is_byoa: false };

test('who proposed an action is Defty only where Defty is known to have', () => {
  for (const source of DEFTY_ACTION_SOURCES) {
    assert.equal(approvalProposer(row('create_task', { source })), 'defty', source);
    assert.equal(approvalProposer({ ...row('create_task', { source, agent_employee_id: 'emp' }), employee: { slug: 'hermes', runtime_kind: 'codex', is_byoa: true } }), 'employee', source);
  }
  for (const source of ['mcp_api', 'mcp', 'app_run', 'app_record_mirror', 'made_up', '', null, 'toString']) {
    assert.equal(approvalProposer(row('create_task', { source })), 'unknown', String(source));
  }
  assert.equal(approvalProposer({ ...row('edit_document', { source: 'mcp', agent_employee_id: 'defty' }), employee: DEFTY_ROW }), 'defty', "Defty's own row");
  assert.equal(approvalProposer({ ...row('edit_document', { agent_employee_id: 'fake' }), employee: { ...DEFTY_ROW, is_byoa: true } }), 'employee', 'only a row that is all three');
  assert.equal(approvalProposer(row('create_task', { agent_employee_id: 'emp' })), 'employee', 'no employee row read');
  const human = { __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: 'client' } };
  assert.equal(approvalProposer(row('module_record_bulk_create', { source: 'mcp', params: human })), 'user');
  assert.equal(approvalProposer(row('create_task', { source: 'mcp_api', params: human })), 'unknown', 'a marker nobody checked');
});

/** The answer for each `source` an action row is written with. A new source needs one here. */
const PINNED_SOURCES: Record<string, 'defty' | 'unknown' | 'always an employee'> = {
  native: 'defty',
  plan: 'defty',
  mention: 'defty',
  defty_capture: 'defty',
  action_compiler: 'defty',
  document_edit_exception: 'defty',
  deterministic_create_task_fallback: 'defty',
  deterministic_status_update_fallback: 'defty',
  deterministic_referential_status_update_fallback: 'defty',
  deterministic_post_message_fallback: 'defty',
  // Defty's reading of a file attached to a message to it.
  deterministic_csv_import: 'defty',
  deterministic_workspace_plan_import: 'defty',
  // Defty trying a failed step of its approved plan again (agent-plans.ts).
  background: 'defty',
  mcp: 'unknown',
  mcp_api: 'unknown',
  app_run: 'unknown',
  app_record_mirror: 'unknown',
  [EXTERNAL_DECISION_SOURCE]: 'always an employee',
  heartbeat: 'always an employee',
  trigger: 'always an employee',
  task_assignment: 'always an employee',
  user: 'always an employee',
  'pilot-living': 'always an employee',
};
/** A source passed on from a caller, whose own literal is found where it is written. */
const PASSED_ON = new Set(['options.source', 'path.source', 'p.source', 'params.source']);

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? sourceFiles(join(dir, entry.name))
    : entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [join(dir, entry.name)] : []);
}

/** Every literal `source` an agent action is written with, and every expression that is neither a literal nor passed on. */
function writtenActionSources(): { literals: Map<string, string>; unread: string[] } {
  const literals = new Map<string, string>();
  const unread: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    if (!/agentActions|agent_actions|executeActionDirect|approval_tier/.test(text)) continue;
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const where = (node: ts.Node) => `${relative(SRC, file).replaceAll('\\', '/')}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const read = (value: ts.Expression, stored: boolean): void => {
      const bare = ts.isAsExpression(value) || ts.isParenthesizedExpression(value) ? value.expression : value;
      if (bare !== value) return read(bare, stored);
      if (ts.isStringLiteralLike(value)) literals.set(value.text, where(value));
      else if (ts.isIdentifier(value) && value.text === 'EXTERNAL_DECISION_SOURCE' && file === join(SRC, 'lib', 'external-decisions.ts')) {
        literals.set(EXTERNAL_DECISION_SOURCE, where(value));
      } else if (ts.isConditionalExpression(value)) { read(value.whenTrue, stored); read(value.whenFalse, stored); }
      else if (ts.isBinaryExpression(value)) { read(value.left, stored); read(value.right, stored); }
      else if (stored && !PASSED_ON.has(value.getText().replace(/[?!]/g, ''))) unread.push(`${where(value)} ${value.getText()}`);
    };
    const ownSources = (node: ts.Node, stored: boolean): void => {
      const visit = (inner: ts.Node): void => {
        // Only the row's own column: not a `source` inside its params or result.
        if (ts.isPropertyAssignment(inner)) {
          if (inner.name.getText() === 'source') read(inner.initializer, stored);
          return;
        }
        inner.forEachChild(visit);
      };
      visit(node);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const call = node.expression.getText().replace(/\s/g, '');
        if (/\.insert\(agentActions\)\.values$/.test(call) || /\.update\(agentActions\)\.set$/.test(call) || /executeActionDirect(Locked)?$/.test(call)) {
          node.arguments.forEach((argument) => ownSources(argument, true));
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        // A proposal, written by the one function that stores proposals. (A
        // select or a copy of a row looks the same, and has no literal.)
        const names = new Set(node.properties.map((property) => property.name?.getText()));
        if (names.has('action') && names.has('approval_tier') && names.has('source')) ownSources(node, false);
      } else if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const insert = /INSERT INTO agent_actions\s*\(([^)]*)\)\s*VALUES\s*\(/i.exec(node.getText());
        if (insert) {
          const at = insert[1]!.split(',').map((name) => name.trim()).indexOf('source');
          const value = node.getText().slice(insert.index + insert[0].length).split(',')[at]?.trim() ?? '';
          const literal = /^'([^']+)'$/.exec(value);
          if (literal) literals.set(literal[1]!, where(node));
          else if (at >= 0) unread.push(`${where(node)} ${value}`);
        }
      }
      node.forEachChild(visit);
    };
    visit(tree);
  }
  return { literals, unread };
}

test('every source an action is written with has an answer here', () => {
  const { literals, unread } = writtenActionSources();
  assert.deepEqual([...literals].filter(([source]) => !Object.hasOwn(PINNED_SOURCES, source)), [],
    'a new source needs an answer in PINNED_SOURCES, and in DEFTY_ACTION_SOURCES when Defty writes it');
  assert.deepEqual(unread, [], 'a source this test cannot read');
  for (const source of ['mcp', 'mcp_api', 'app_run', 'app_record_mirror', 'defty_capture', 'background', 'action_compiler', 'heartbeat', EXTERNAL_DECISION_SOURCE]) {
    assert.ok(literals.has(source), `the scan still finds ${source}`);
  }
  for (const [source, answer] of Object.entries(PINNED_SOURCES)) {
    assert.equal(approvalProposer(row('create_task', { source })), answer === 'defty' ? 'defty' : 'unknown', source);
  }
});

// ── Where it will land ──

test('a post goes to the room its executor posts to', () => {
  assert.deepEqual(approvalTargetRef(row('post_message', { params: { space_id: 'first', resolved_space_id: 'second', space_name: 'third' } })), { kind: 'space', id: 'first' });
  assert.deepEqual(approvalTargetRef(row('post_message', { params: { resolved_space_id: 'second', space_name: 'third' } })), { kind: 'space', id: 'second' });
  assert.deepEqual(approvalTargetRef(row('post_message', { params: { space_name: '#General' } })), { kind: 'space_name', name: '#General' });
  assert.deepEqual(approvalTargetRef(row('send_message', { params: { target: { space_id: 'asked' }, resolved_space_id: 'resolved' } })), { kind: 'space', id: 'resolved' });
  assert.deepEqual(approvalTargetRef(row('send_message', { params: { target: { space_id: 'asked' } } })), { kind: 'space', id: 'asked' });
  assert.deepEqual(approvalTargetRef(row('send_message', { params: { target: { thread_id: 'm1' }, resolved_space_id: 'r', parent_id: 'm1' } })), { kind: 'thread', message_id: 'm1', space_id: 'r' });
  // Until it is sent, a message to a person goes to the person. Afterwards whom the agent meant is only a claim about the room.
  for (const named of [{ target: { user_id: 'u' } }, { user_id: 'u' }]) for (const executed_at of [null, new Date()]) {
    assert.deepEqual(approvalTargetRef(row('send_message', { params: { ...named, resolved_space_id: 'dm' }, executed_at })), { kind: 'person', id: 'u' }, executed_at ? 'it failed' : 'it waits');
  }
  assert.deepEqual(approvalTargetRef(row('send_message', { params: { target: { user_id: 'u' }, resolved_space_id: 'dm' }, executed_at: new Date(), result: { space_id: 'then' } })), { kind: 'space', id: 'then', person: 'u' });
  assert.deepEqual(approvalTargetRef(row('send_message', { params: { target: { thread_id: 'm1' }, resolved_space_id: 'r' } })), { kind: 'space', id: 'r' }, 'without parent_id it is posted in the room');
  for (const target of [{ user_id: 'u' }, { thread_id: 'm1' }]) {
    assert.deepEqual(approvalTargetRef(row('send_message', { params: { target } })), { kind: 'unknown', of: 'space' }, 'no room: it cannot be sent');
  }
  assert.deepEqual(approvalTargetRef(row('message_post', { params: { space_id: 'room', resolved_space_id: 'other' } })), { kind: 'space', id: 'room' });
  assert.deepEqual(approvalTargetRef(row('post_thread_reply', { params: { parent_message_id: 'm1', space_id: 'claimed' } })), { kind: 'thread', message_id: 'm1', space_id: null });
  assert.deepEqual(approvalTargetRef(row('document_send', { params: { resolved_space_id: 'room', space_id: 'room' } })), { kind: 'space', id: 'room' });
  assert.deepEqual(approvalTargetRef(row('document_send', { params: { resolved_space_id: 'room', thread_id: 'm1' } })), { kind: 'thread', message_id: 'm1', space_id: 'room' });
  assert.deepEqual(approvalTargetRef(row('document_send', { params: { resolved_space_id: 'room', parent_id: 'm1' } })), { kind: 'thread', message_id: 'm1', space_id: 'room' }, 'the thread it was asked for in');
  assert.deepEqual(approvalTargetRef(row('document_send', { params: { resolved_space_id: 'room', thread_id: 'm2', parent_id: 'm1' } })), { kind: 'thread', message_id: 'm1', space_id: 'room' }, 'the first message of the thread');
  assert.deepEqual(approvalTargetRef(row('document_send', { params: { resolved_space_id: null, target_user_id: 'u', user_id: 'u' } })), { kind: 'person', id: 'u' });
});

test('a finished action names the room it wrote in, whatever the name means today', () => {
  const finished = (action: string, params: unknown, extra: Record<string, unknown>) =>
    approvalTargetRef(row(action, { params, executed_at: new Date(), ...extra }));
  assert.deepEqual(finished('post_message', { space_name: 'general' }, { result: { message_id: 'm', space_id: 'then' } }), { kind: 'space', id: 'then' });
  assert.deepEqual(finished('add_knowledge', { space_name: 'general' }, { after_state: { space_id: 'then' }, result: { space: 'general' } }), { kind: 'space', id: 'then' });
  assert.deepEqual(finished('send_message', { space_id: 'x', content: 'Hi' }, { result: { space_id: 'then' } }), { kind: 'space', id: 'then' }, 'one that ran on its own');
  assert.deepEqual(approvalTargetRef(row('post_message', { params: { space_name: 'general' }, result: { space_id: 'then' } })), { kind: 'space_name', name: 'general' }, 'it has not run');
});

test('a message an agent sent by itself names its room, also when its result was not kept', () => {
  const params = { space_id: 'room', content: 'Hi', parent_id: null };
  assert.deepEqual(approvalTargetRef({ ...row('send_message', { params }), executed_at: new Date() }), { kind: 'space', id: 'room' });
  assert.deepEqual(approvalTargetRef({ ...row('send_message', { params }), executed_at: new Date(), result: { space_id: 'kept' } }), { kind: 'space', id: 'kept' });
  assert.deepEqual(approvalTargetRef(row('send_message', { params })), { kind: 'unknown', of: 'space' }, 'one that waits is sent by its target alone');
});

test('a new task goes to its project, and a place nobody named is said to be unknown', () => {
  assert.deepEqual(approvalTargetRef(row('create_task', { params: { resolved_project_id: 'p1', project_name: 'Other' } })), { kind: 'project', id: 'p1' });
  assert.deepEqual(approvalTargetRef(row('task_create', { params: { project_id: 'p2' } })), { kind: 'project', id: 'p2' });
  for (const [action, kind] of [['create_task', 'project'], ['task_create', 'project'], ['post_message', 'space'], ['message_post', 'space'],
    ['send_message', 'space'], ['post_thread_reply', 'thread'], ['document_send', 'space']] as const) {
    assert.deepEqual(approvalTargetRef(row(action)), { kind: 'unknown', of: kind }, action);
    assert.deepEqual(approvalTargetRef(row(action, { params: null })), { kind: 'unknown', of: kind }, `${action}, no params`);
  }
});

/** What each action in the tier table makes, posts or sends: 'nothing', or the kind of place it lands in. */
const LANDS_IN: Record<string, { params?: Record<string, unknown>; ref: ApprovalTargetRef['kind'] | 'nothing' }> = {
  update_task_status: { ref: 'nothing' }, bulk_update_tasks: { ref: 'nothing' }, assign_task: { ref: 'nothing' },
  set_due_date: { ref: 'nothing' }, set_priority: { ref: 'nothing' }, add_label: { ref: 'nothing' },
  close_task: { ref: 'nothing' }, reopen_task: { ref: 'nothing' }, add_dependency: { ref: 'nothing' }, remove_dependency: { ref: 'nothing' },
  edit_document: { ref: 'nothing' }, write_sheet_cells: { ref: 'nothing' }, memory_update: { ref: 'nothing' }, wiki_update: { ref: 'nothing' },
  link_decision_to_tasks: { ref: 'nothing' }, mark_decision_implemented: { ref: 'nothing' },
  module_record_task_links: { ref: 'nothing' }, module_record_task_link: { ref: 'nothing' }, module_record_task_unlink: { ref: 'nothing' },
  module_record_update: { ref: 'nothing' }, module_record_archive: { ref: 'nothing' },
  module_list: { ref: 'nothing' }, module_schema_get: { ref: 'nothing' }, module_record_search: { ref: 'nothing' }, module_record_query: { ref: 'nothing' },
  module_record_get: { ref: 'nothing' }, module_record_incoming: { ref: 'nothing' }, module_record_latest_related: { ref: 'nothing' },
  list_agent_employees: { ref: 'nothing' }, get_agent_activity: { ref: 'nothing' }, get_agent_economics: { ref: 'nothing' },
  space_memory_set: { ref: 'nothing' }, space_memory_get: { ref: 'nothing' }, delegation_self_report: { ref: 'nothing' },
  create_plan: { params: { title: 'Launch' }, ref: 'place' },
  task_update: { params: { task_id: 't1', patch: { comment: 'Ship it' } }, ref: 'task' },
  comment_on_task: { params: { task_identifier: 'WEB-1', content: 'Ship it' }, ref: 'task' },
  create_task: { params: { resolved_project_id: 'p' }, ref: 'project' }, task_create: { params: { project_id: 'p' }, ref: 'project' },
  workspace_plan_import: { params: { projects: [{ id: 'p', name: 'Website' }] }, ref: 'project' },
  document_send: { params: { resolved_space_id: 's' }, ref: 'space' }, post_message: { params: { space_id: 's' }, ref: 'space' },
  message_post: { params: { space_id: 's' }, ref: 'space' }, send_message: { params: { target: { space_id: 's' } }, ref: 'space' },
  post_thread_reply: { params: { parent_message_id: 'm' }, ref: 'thread' },
  add_knowledge: { params: { space_name: 'general' }, ref: 'space_name' }, write_canvas: { params: { space_name: 'general' }, ref: 'space_name' },
  wiki_write: { params: { title: 'Refunds' }, ref: 'place' }, wiki_create: { params: { title: 'Refunds' }, ref: 'place' },
  note_to_wiki: { params: { note_id: 'n' }, ref: 'place' },
  create_github_issue: { params: { repo: 'acme/site' }, ref: 'place' },
  manage_agent_employee: { params: { action: 'create' }, ref: 'place' }, manage_mcp_connection: { params: { action: 'create' }, ref: 'place' },
  manage_triggers: { params: { action: 'create' }, ref: 'place' },
  create_reminder: { params: { content: 'Call' }, ref: 'person' },
  create_note: { params: { title: 'Plan' }, ref: 'drive' }, create_document: { params: { title: 'Plan' }, ref: 'drive' },
  comment_on_document: { params: { document_id: 'd' }, ref: 'document' },
  app_reminder_propose: { params: { module_id: 'crm', module_name: 'CRM' }, ref: 'app' },
  module_record_create: { params: { module_id: 'crm' }, ref: 'app' }, module_record_bulk_create: { params: { module_id: 'crm', module_name: 'CRM' }, ref: 'app' },
};

test('every action in the tier table says where it lands, or makes nothing', () => {
  assert.deepEqual(Object.keys(LANDS_IN).sort(), Object.keys(TOOL_APPROVAL_TIERS).sort());
  for (const [action, { params, ref }] of Object.entries(LANDS_IN)) {
    assert.equal(approvalTargetRef(row(action, { params: params ?? {} }))?.kind ?? 'nothing', ref, action);
  }
  assert.equal(approvalTargetRef(row('mcp__x__send_invoice', { params: { space_id: 's' } })), null, 'a connected tool sends outside Deft');
  assert.equal(approvalTargetRef(row('task_update', { params: { task_id: 't1', patch: { status: 'done' } } })), null);
  assert.deepEqual(approvalTargetRef(row('add_task_comment', { params: { task_id: 't1', comment: 'Ship it' } })), { kind: 'task', identifier: 't1' }, 'its older name');
});

// ── A draft kept for the person who asked ──

test('a draft is withheld from everyone but the person who asked', () => {
  const draft = row('create_document', { params: { title: 'Pay review', markdown: 'Private' } });
  assert.equal(approvalContentWithheld(draft, 'asker'), false);
  assert.equal(approvalContentWithheld(draft, 'admin'), true);
  assert.equal(approvalContentWithheld(row('create_task', { params: { title: 'Open' } }), 'admin'), false);
  const toWiki = row('note_to_wiki', { params: { note_id: 'n', resolved_note_title: 'Pay review' } });
  assert.equal(approvalContentWithheld(toWiki, 'asker'), false);
  assert.equal(approvalContentWithheld(toWiki, 'admin'), true, 'its title is removed');
  assert.equal(approvalContentWithheld(row('note_to_wiki', { params: { note_id: 'n' } }), 'admin'), false, 'nothing was removed');
});

test('a receipt names Defty only for what Defty writes', () => {
  const named = proposerWithoutEmployee;
  assert.equal(named('native'), 'defty');
  assert.equal(named('mention'), 'defty');
  for (const source of [null, 'mcp_api', 'mcp', 'heartbeat', 'trigger', 'something new']) assert.equal(named(source), 'unknown', String(source));
});

test('without proof, no action is ever told as a person’s, whatever its source', () => {
  for (const action of [...Object.keys(TOOL_APPROVAL_TIERS), 'something_new']) for (const source of [...Object.keys(PINNED_SOURCES), null, '']) {
    assert.notEqual(approvalProposer(row(action, { source })), 'user', `${action}, ${source}`);
  }
});

test('every place that signs an action as a person’s is one that knows it is', () => {
  const named: string[] = [];
  for (const file of sourceFiles(SRC)) {
    if (/[\\/]scripts[\\/]/.test(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/\bproposer(?::| = ).*'user'/.test(line)) named.push(`${relative(SRC, file).replaceAll('\\', '/')} ${line.trim()}`);
    }
  }
  assert.deepEqual(named.sort(), [
    "lib/agent-action-execution-lease.ts proposer: proposedByPerson ? 'user' : proposer,",
    "lib/agent-approval-resolver.ts return { proposer: 'user', proposerId: row.user_id };",
    "lib/direct-action-receipt.ts const proposer = personCalled ? 'user' : input.agentEmployeeId ? 'employee' : proposerWithoutEmployee(row.source);",
    "lib/module-service.ts proposer: expired.proposedByPerson ? 'user' : expired.employeeId ? 'employee' : 'defty',",
    "routes/agent-employees.ts proposer: 'user',",
    "routes/agent.ts proposer: hasHumanMcpBulkProvenance(action) ? 'user' : action.agent_employee_id ? 'employee' : proposerWithoutEmployee(action.source),",
  ], 'a new place needs the proof of hasHumanMcpBulkProvenance, or a person acting as it is signed');
});

test('a thread is told by how it begins: whole when short, else cut after a word', () => {
  assert.equal(firstWords('<p>When do we launch?</p>'), 'When do we launch?');
  assert.equal(firstWords('<p><@u-1|Bo> when do we launch the new site, and who tells the printer about it?</p>'), '@Bo when do we launch the new site, and who tells the…');
  assert.equal(firstWords('&lt;@u-1|Bo&gt; hello'), '@Bo hello');
  assert.equal(firstWords('a'.repeat(80)), `${'a'.repeat(60)}…`);
  for (const nothing of [null, '', '<p></p>', '  ']) assert.equal(firstWords(nothing), null);
});

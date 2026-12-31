// Everything an action will do is in what its full card draws
// (lib/approval-content.ts): nobody approves what they have not been shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { approvalContent, namedIn, compactBlocks, type ReviewBlock } from '../lib/approval-content';
import { agentActionDismissed, agentActionDone, approvalRequest } from '../lib/agent-action-presentation';
import type { AgentAction } from '../components/agent-action-card';
import { blocksText, contentText } from './approval-content-text';

const rowsOf = (blocks: ReviewBlock[], name: string) => {
  const block = blocks.find((item) => item.kind === 'rows' && item.name === name);
  assert.ok(block?.kind === 'rows', `${name} is a list`);
  return block.rows;
};

test('a message with blank lines and a code block is unchanged', () => {
  const content = 'Morning all.\n\n\nRun this first:\n\n```sh\n  pnpm install   --frozen-lockfile\n\tmake & test < in.txt\n```\n\n  Thanks.\n';
  for (const action of ['post_message', 'send_message', 'message_post', 'post_thread_reply']) {
    const { blocks } = approvalContent({ id: 'a', action, params: { content, space_id: 'room' } });
    assert.deepEqual(blocks, [{ kind: 'text', name: 'content', text: content }], action);
  }
  const markup = 'See <a href="https://bad.example">this</a> <script>alert(1)</script>';
  assert.equal(contentText('post_message', { content: markup }), markup, 'a link keeps its address');
  assert.equal(contentText('create_task', { title: 'T', description: '<p>One</p><ul><li>Two &amp; three</li></ul>' }), 'T\n\nOne\nTwo & three');
});

test('an import of 240 rows lists all 240', () => {
  const rows = Array.from({ length: 240 }, (_, index) => ({ data: { name: `Person ${index + 1}`, email: `p${index + 1}@example.test`, notes: 'n'.repeat(300) } }));
  const { blocks, withheld, part } = approvalContent({ id: 'a', action: 'module_record_bulk_create', params: { module_id: 'contacts', module_name: 'Contacts', rows } });
  const shown = rowsOf(blocks, 'rows');
  assert.equal(shown.length, 240);
  assert.equal(shown[239]!.title, 'Person 240');
  assert.deepEqual(shown[239]!.cells, [{ label: 'Email', value: 'p240@example.test' }, { label: 'Notes', value: 'n'.repeat(300) }]);
  assert.deepEqual([withheld, part], [false, null]);
});

test('a first part is not a draft kept for someone else, and says how much of it is here', () => {
  const part = (action: string, params: Record<string, unknown>) => {
    const { withheld, part: said } = approvalContent({ id: 'a', action, params });
    assert.equal(withheld, false, action);
    return said;
  };
  const rows = ['Ada', 'Bo', 'Cy'].map((name) => ({ data: { name } }));
  const some = { module_name: 'Contacts', rows, row_count: 240 };
  assert.equal(part('module_record_bulk_create', some), 'You see 3 of 240 rows.');
  assert.match(approvalRequest({ action: 'module_record_bulk_create', params: some, proposer: 'defty' }).headline, /import 240 records/, 'the line says the true count');
  assert.equal(part('module_record_bulk_create', { module_name: 'Contacts', row_count: 240 }), 'You see 0 of 240 rows.');
  assert.equal(part('workspace_plan_import', { projects: [{ name: 'Site', task_count: 12, tasks: [{ title: 'One' }] }] }), 'You see 1 of 12 tasks.');
  assert.equal(part('document_send', { filename: 'a.md', content_preview: 'Start' }), 'You see only the start of the text.');
  assert.equal(part('document_send', { filename: 'a.md', content: 'All of it', content_preview: 'All' }), null);
});

test('what a change clears says cleared, and old values stand beside new ones', () => {
  assert.match(contentText('task_update', { task_id: 'ENG-7', patch: { due_date: null, assignee_id: '' } }), /Due date: cleared[\s\S]*Assignee: cleared/);
  assert.match(contentText('set_due_date', { task_identifier: 'ENG-2', due_date: null }), /Due date: cleared/);
  assert.match(contentText('assign_task', { task_identifier: 'ENG-2', assignee_name: '' }), /Assignee: cleared/);
  assert.match(contentText('bulk_update_tasks', { task_identifiers: ['ENG-1', 'ENG-2'], updates: { due_date: null } }), /Tasks: ENG-1, ENG-2[\s\S]*Due date: cleared/);
  assert.doesNotMatch(contentText('create_task', { title: 'New', due_date: null }), /Due/, 'a new thing has nothing to clear');
  // An emptied list, text or owner is a change like any other.
  const page = contentText('wiki_update', { slug: 'lease', expected_version: 3, patch: { tags: [], content: '', metadata: {} } });
  assert.match(page, /Tags: cleared/);
  assert.match(page, /Content: cleared/);
  assert.match(page, /Metadata: cleared/);
  assert.match(contentText('module_record_update', { record_id: 'r', patch: { tags: [], owner: null }, relations: { company: [] } }), /tags: cleared[\s\S]*owner: cleared[\s\S]*company: cleared/);
  assert.match(contentText('task_update', { task_id: 'ENG-7', patch: { description: '<p></p>' } }), /Description: cleared/);
  assert.match(contentText('wiki_write', { slug: 'lease', content: 'Text', related_slugs: [] }), /Related slugs: cleared/);
  assert.match(contentText('edit_document', { document_id: 'd', ops: [{ op: 'replace', block_id: 'b', markdown: '' }] }), /Text: cleared/);
  assert.doesNotMatch(contentText('bulk_update_tasks', { task_identifiers: ['ENG-1'], updates: { add_label_names: [] } }), /cleared/, 'nothing to add changes nothing');
  assert.equal(contentText('task_update', { task_id: 'ENG-7', patch: { assignee_id: null, assignee_name: null } }).match(/cleared/g)?.length, 1, 'one person is one field');
  assert.doesNotMatch(contentText('task_update', { task_id: 'ENG-7', patch: { assignee_id: null, assignee_name: 'Junie' } }), /cleared/);
  assert.match(contentText('task_update', { task_id: 'ENG-7', patch: { priority: 'p1' } }, { before_state: { priority: 'p3' } }), /Priority: P3 -> P1/);
});

test('a connected tool shows every field and value as it is sent', () => {
  const lines = contentText('mcp__x__update', {
    id: 7, note: null, title: '', options: {}, people: [], count: '12', dry: false, html: '<p>One</p>', status: 'in_progress', due_date: '2026-12-17',
    updates: [{ id: 'r1', owner: null, name: 'Ada', data: { name: 'Bo' } }], tags: ['a, b', 'c'],
  });
  for (const line of ['id: 7', 'note: null', 'title: ""', 'options: {}', 'people: []', 'count: "12"', 'dry: false', 'html: <p>One</p>', 'status: in_progress', 'due_date Due date: 2026-12-17']) {
    assert.ok(lines.split('\n').includes(line), `${line}\n${lines}`);
  }
  assert.match(lines, /"owner": null/);
  assert.match(lines, /"data": \{\s+"name": "Bo"/);
  assert.match(lines, /"a, b",\s+"c"/);
});

test('a connected tool\'s fields carry the tool\'s own names, so no two of them read the same', () => {
  const lines = contentText('mcp__x__copy', { file_id: 'A', fileId: 'B', 'file-id': 'C', folder_name: 'Contracts', ID: 4, '': 'none', 'due ': 'x' }).split('\n');
  for (const line of ['file_id: A', 'fileId: B', 'file-id: C', 'folder_name Folder name: Contracts', 'ID: 4', '"": none', '"due ": x']) {
    assert.ok(lines.includes(line), `${line}\n${lines.join('\n')}`);
  }
});

test('markup is taken away only from a text kept as the editor wrote it', () => {
  const markup = '<p>One</p>\n\n<p>Two</p>';
  assert.equal(contentText('create_document', { title: 'T', markdown: markup }), `T\n\n${markup}`);
  assert.equal(contentText('post_message', { content: markup }), markup);
  assert.equal(contentText('comment_on_task', { task_identifier: 'ENG-2', content: markup }).includes('<p>'), false);
});

test('a status change says which task it acts on when that is not the one it names', () => {
  const text = (params: Record<string, unknown>) => contentText('update_task_status', { new_status: 'done', ...params });
  assert.match(text({ task_identifier: 'k3a-one', resolved_task_id: 'k3a-two' }), /Changes the task: k3a-two/);
  for (const same of [{ task_identifier: 'k3a-one', resolved_task_id: 'k3a-one' }, { task_identifier: 'WEB-1', resolved_task_id: 'k3a-one' }]) {
    assert.doesNotMatch(text(same), /Changes the task/);
  }
});

test('who can read a page is said in the words of the app', () => {
  // As apps/api lib/mcp-tools/wiki-create.ts does it: its own page for `user`, the workspace for a word it does not know.
  for (const [scope, words] of [['org', 'Team-wide'], ['user', 'Only Forge'], ['private', 'Everyone in the workspace'], ['team', 'Everyone in the workspace'], ['space', 'The people in the chat']]) {
    assert.match(contentText('wiki_create', { title: 'T', scope }, { proposer: 'employee', employee_name: 'Forge' }), new RegExp(`Who can read it: ${words}`));
  }
  assert.match(contentText('create_note', { title: 'T', visibility: 'private' }), /Who can read it: Private/);
});

test('a sheet write shows every cell, and a first table every value', () => {
  const cells = Array.from({ length: 90 }, (_, index) => ({ cell: `B${index + 1}`, raw: index === 4 ? null : index === 5 ? '=SUM(B1:B4)' : index * 7 }));
  const { blocks } = approvalContent({ id: 'a', action: 'write_sheet_cells', params: { document_id: 'sheet-1', summary: 'Costs', ops: [{ op: 'set_cells', cells }, { op: 'insert_rows', after_row_index: 5, count: 2 }] } });
  const [write, insert] = rowsOf(blocks, 'ops');
  assert.deepEqual(write!.cells.map((cell) => cell.label), cells.map((cell) => cell.cell));
  assert.equal(write!.cells[4]!.value, 'cleared');
  assert.equal(write!.cells[5]!.value, '=SUM(B1:B4)');
  assert.equal(write!.cells[89]!.value, '623');
  assert.deepEqual(insert, { title: 'Insert rows', cells: [{ label: 'After row index', value: '5' }, { label: 'Count', value: '2' }] });
  const made = approvalContent({ id: 'a', action: 'create_document', params: { title: 'Venues', kind: 'spreadsheet', initial_rows: [['Hall', 1200], ['Barn', 800]] } });
  assert.deepEqual(rowsOf(made.blocks, 'initial_rows').map((row) => row.cells), [
    [{ label: 'A', value: 'Hall' }, { label: 'B', value: '1200' }], [{ label: 'A', value: 'Barn' }, { label: 'B', value: '800' }]]);
});

test('a place the server cannot name is said to be unnamed; a server that does not say is not', () => {
  const unnamed = (target: AgentAction['target']) => approvalContent({ id: 'a', action: 'post_message', params: { content: 'Hi' }, target }).unnamed;
  assert.equal(unnamed({ kind: 'space', id: '', name: null }), true);
  assert.equal(unnamed({ kind: 'space', id: 'r', name: ' ' }), true);
  assert.equal(unnamed({ kind: 'space', id: 'r', name: 'orders' }), false);
  assert.equal(unnamed(null), false);
  assert.equal(unnamed(undefined), false);
});

test('the project is the one the server names, also when it names none', () => {
  const params = { title: 'Book the van', project_name: 'Harbor', project_title: 'Harbor', project: 'Harbor' };
  for (const action of ['create_task', 'task_create']) {
    for (const target of [{ kind: 'project', id: 'p', name: 'Launch' }, { kind: 'project', id: '', name: null }] as const) {
      const shown = `${approvalRequest({ action, params, target, proposer: 'defty' }).headline} ${blocksText(approvalContent({ id: 'a', action, params, target }).blocks)}`;
      assert.doesNotMatch(shown, /Harbor/, `${action}, ${target.name}`);
      assert.equal(/Launch/.test(shown), target.name !== null);
    }
  }
});

test('an app action shows what its preview holds, field by field, and no id of the run', () => {
  const text = contentText('app_run_invoke', {
    run_id: 'run-1', capability_label: 'send_email', provider_label: 'opaque', resource_ids: ['record-1'],
    safe_preview: { title: 'Send campaign email', summary: 'One message', fields: { recipient: 'sam@example.test', provider_kind: 'sandbox' }, resource_refs: [{ resource_id: 'record-1', label: 'Spring campaign' }] },
  });
  assert.match(text, /Recipient: sam@example\.test/);
  assert.match(text, /Spring campaign/);
  assert.doesNotMatch(text, /run-1|record-1|\{/);
});

test('what was withheld, or may not be seen, is never among the blocks', () => {
  const params = { title: 'SECRET title', markdown: { content_omitted: true, content_bytes: 1200, left: 'SECRET' }, summary: 'SECRET words', drive_id: 'drive-1' };
  const withheld = approvalContent({ id: 'a', action: 'create_document', params, content_withheld: true });
  assert.doesNotMatch(JSON.stringify(withheld), /SECRET/);
  assert.match(blocksText(withheld.blocks), /Size: 1,200 bytes/);
  assert.equal(withheld.withheld, true);
  assert.deepEqual(approvalContent({ id: 'a', action: 'create_document', params, content_redacted: true }).blocks, []);
  // Only the person who asked is sent which document a publish is of; the card names it above the content.
  assert.equal(approvalContent({ id: 'a', action: 'note_to_wiki', params: { note_id: 'n', type: 'fact' } }).part, 'You are not shown which document this is.');
});

test('a compact card says when it left something out', () => {
  const short = approvalContent({ id: 'a', action: 'create_task', params: { title: 'Book the van', assignee_name: 'Junie' } }).blocks;
  assert.deepEqual(compactBlocks(short), { blocks: short, cut: false });
  const long = compactBlocks([{ kind: 'text', name: 'content', text: 'x'.repeat(5000) }]);
  assert.equal(long.cut, true);
  const words = compactBlocks([{ kind: 'text', name: 'content', text: 'harbor '.repeat(200) }]).blocks[0]!;
  assert.ok(words.kind === 'text' && words.text.endsWith('harbor…'), 'cut after a word');
  assert.equal(compactBlocks(Array.from({ length: 9 }, (_, i) => ({ kind: 'field' as const, name: `f${i}`, label: 'F', value: 'v' }))).cut, true);
  assert.equal(compactBlocks([{ kind: 'rows', name: 'r', label: 'R', rows: Array.from({ length: 4 }, () => ({ cells: [] })) }]).cut, true);
});

// ── Every action that can wait for an approval ──

const M = (name: string) => `marker ${name}`;
type Sample = { params: Record<string, unknown>; target?: AgentAction['target']; /** Read by the comment preview, or written for the server. */ elsewhere?: string[] };
const room: AgentAction['target'] = { kind: 'space', id: 'room', name: 'marker room' };
const project: AgentAction['target'] = { kind: 'project', id: 'p', name: 'marker project' };

/** The parameters each tool takes (apps/api lib/agent-tools.ts, lib/mcp-tools/index.ts), each with a value of its own. */
const SAMPLES: Record<string, Sample> = {
  update_task_status: { params: { task_identifier: 'WEB-101', new_status: 'marker_status' } },
  bulk_update_tasks: { params: { task_identifiers: ['WEB-101', 'WEB-102'], updates: { status: 'done', priority: 'p1', assignee_name: M('assignee'), due_date: '2026-12-17', start_date: '2026-12-15', estimation: '30m', add_label_names: [M('added')], remove_label_names: [M('removed')] } } },
  assign_task: { params: { task_identifier: 'WEB-101', assignee_name: M('assignee') } },
  create_task: { target: project, params: { title: M('title'), project_name: 'marker project', priority: 'p2', assignee_name: M('assignee'), due_date: '2026-12-17', description: M('description'), subtasks: [{ title: M('subtask'), assignee_name: M('helper'), priority: 'p3', due_date: '2026-12-16', description: M('detail') }], link_record: 'record-9', link_record_title: M('record') }, elsewhere: ['record-9'] },
  workspace_plan_import: { target: project, params: { source_file_name: M('file'), sheet_name: M('sheet'), projects: [{ id: 'p', name: 'marker project', prefix: 'MARK', create_project: true, description: M('goal'), tasks: [{ title: M('one'), assignee_name: M('assignee'), due_date: '2026-12-17', estimation: '2h', source_row: 4 }] }] } },
  document_send: { target: room, params: { filename: M('file.md'), mime_type: 'text/markdown', content: M('content'), caption: M('caption') } },
  add_knowledge: { target: room, params: { space_name: 'marker room', type: 'decision', title: M('title'), content: M('content'), metadata: { why: M('why') } } },
  wiki_write: { params: { slug: 'marker-slug', title: M('title'), content: M('content'), type: 'fact', summary: M('summary'), related_slugs: ['marker-related'] } },
  post_message: { target: room, params: { space_name: 'marker room', content: M('content') } },
  create_github_issue: { target: { kind: 'place', id: 'r', name: 'marker/repo' }, params: { repo: 'marker/repo', title: M('title'), body: M('body'), labels: [M('label')] } },
  manage_agent_employee: { params: { action: 'create', name: M('name'), trust_level: 'marker trust', settings: { limit: 41 } } },
  manage_mcp_connection: { params: { action: 'update', connection_id: 'marker-connection', name: M('name'), server_url: 'https://marker.example', transport: 'sse', auth_type: 'bearer' } },
  manage_triggers: { params: { action: 'create', trigger_id: 'marker-trigger', employee_id: 'marker-employee', event_type: 'marker:event', conditions: { only: M('condition') }, action_template: { say: M('template') } } },
  create_plan: { params: { title: M('title'), description: M('description'), steps: [{ id: 'marker-step', description: M('step'), tool: 'marker_tool', params: { content: M('inner') }, depends_on: ['marker-before'], condition: { if: M('condition') } }] } },
  task_create: { target: project, params: { title: M('title'), project_id: 'p', space_id: 'marker-space', assignee_name: M('assignee'), priority: 'p0', due_date: '2026-12-17', start_date: '2026-12-15', estimation: '1d', size: 'marker size', description: M('description'), subtasks: [{ title: M('subtask'), depends_on: [0], start_date: '2026-12-16' }] }, elsewhere: ['"p"'] },
  task_update: { params: { task_id: 'WEB-101', patch: { title: M('title'), status: 'in_review', priority: 'p1', assignee_id: 'marker-person', due_date: '2026-12-17', comment: M('comment') } } },
  message_post: { target: { kind: 'thread', id: 't', name: 'marker room', room_name: 'marker room' }, params: { space_id: 'marker-space', parent_id: 'marker-parent', content: M('content') }, elsewhere: ['marker-space', 'marker-parent'] },
  send_message: { target: { kind: 'person', id: 'u', name: 'marker person' }, params: { target: { user_id: 'marker-user' }, content: M('content') }, elsewhere: ['marker-user'] },
  memory_update: { params: { slug: 'marker-slug', patch: { title: M('title'), body: M('body'), confidence: 0.41, scope: 'org' } } },
  wiki_create: { target: { kind: 'place', id: 'knowledge', name: 'Knowledge' }, params: { title: M('title'), content: M('content'), summary: M('summary'), type: 'procedure', scope: 'org', space_id: 'marker-space', tags: [M('tag')], metadata: { note: M('note') } } },
  wiki_update: { params: { page_id: 'marker-page', slug: 'marker-slug', patch: { title: M('title'), content: M('content'), summary: null, type: 'fact', scope: 'org', tags: [M('tag')], metadata: { note: M('note') }, confidence: 0.41 } } },
  space_memory_set: { params: { space_id: 'marker-space', key: 'marker key', value: { deep: M('value') } } },
  comment_on_task: { target: project, params: { task_identifier: 'WEB-101', content: M('content') } },
  set_due_date: { params: { task_identifier: 'WEB-101', due_date: '2026-12-17' } },
  set_priority: { params: { task_identifier: 'WEB-101', priority: 'p1' } },
  add_label: { params: { task_identifier: 'WEB-101', label_name: M('label'), color: '#marker' } },
  close_task: { params: { task_identifier: 'WEB-101' } },
  reopen_task: { params: { task_identifier: 'WEB-101' } },
  add_dependency: { params: { source_task_identifier: 'WEB-101', target_task_identifier: 'WEB-102', type: 'blocks' } },
  remove_dependency: { params: { source_task_identifier: 'WEB-101', target_task_identifier: 'WEB-102', type: 'blocks' } },
  create_reminder: { target: { kind: 'person', id: 'u', name: 'marker person' }, params: { content: M('content'), remind_at: '2026-12-17T09:30:00Z' } },
  create_note: { target: room, params: { title: M('title'), content: M('content'), visibility: 'space', visibility_space_id: 'marker-space' }, elsewhere: ['marker-space'] },
  note_to_wiki: { params: { note_id: 'marker-note', type: 'fact', resolved_note_title: 'Lease terms' }, elsewhere: ['Lease terms'] },
  create_document: { target: { kind: 'place', id: 'd', name: 'marker drive' }, params: { title: M('title'), kind: 'spreadsheet', markdown: M('text'), columns: [{ name: M('column'), type: 'number' }], initial_rows: [[M('cell'), 7]], drive_id: 'marker-drive', folder_id: 'marker-folder', parent_document_id: 'marker-parent' }, elsewhere: ['marker-drive'] },
  edit_document: { params: { document_id: 'marker-document', ops: [{ op: 'replace', block_id: 'marker-block', markdown: M('text') }, { op: 'delete', block_id: 'marker-gone' }], summary: M('summary'), mode: 'suggest' } },
  write_sheet_cells: { params: { document_id: 'marker-document', ops: [{ op: 'set_cells', cells: [{ cell: 'C3', raw: M('cell') }] }], summary: M('summary'), mode: 'direct' } },
  // The preview of the comment reads the words, the document and what it is on.
  comment_on_document: { params: { document_id: 'marker-document', block_id: 'marker-block', cell_ref: 'C3', range: 'C3:D4', quote: M('quote'), body_markdown: M('body') }, elsewhere: ['marker-document', 'marker-block'] },
  post_thread_reply: { target: { kind: 'thread', id: 't', name: 'marker room', room_name: 'marker room' }, params: { parent_message_id: 'marker-parent', content: M('content') }, elsewhere: ['marker-parent'] },
  write_canvas: { target: room, params: { space_name: 'marker room', title: M('title'), content: M('content') } },
  link_decision_to_tasks: { params: { decision_id: 'marker-decision', task_ids: ['marker-task-1', 'marker-task-2'], context: M('context') } },
  mark_decision_implemented: { params: { decision_id: 'marker-decision' } },
  app_reminder_propose: { target: { kind: 'place', id: 'a', name: 'marker app' }, params: { summary: M('the reminder in one sentence, by name'), module_name: 'marker app', module_id: 'com.marker', collection_key: 'list', date_field: 'due', days_before: 7, person_field: 'owner', stand_in: 'user-1' }, elsewhere: ['com.marker', 'list', 'due', '7', 'owner', 'user-1'] },
  module_record_task_link: { params: { resource_id: 'module_record:marker', task_identifier: 'WEB-101' } },
  module_record_task_unlink: { params: { resource_id: 'module_record:marker', task_identifier: 'WEB-101' } },
  module_record_create: { target: { kind: 'place', id: 'a', name: 'marker app' }, params: { module_id: 'com.marker', collection_key: 'marker_list', data: { name: M('name'), score: 41, vip: true }, relations: { owner: ['marker-owner'] } }, elsewhere: ['com.marker'] },
  module_record_bulk_create: { target: { kind: 'place', id: 'a', name: 'marker app' }, params: { module_id: 'com.marker', collection_key: 'marker_list', source_file_name: M('file'), rows: [{ data: { name: M('first'), score: 41 } }, { data: { name: M('second') }, relations: { owner: ['marker-owner'] } }] }, elsewhere: ['com.marker'] },
  module_record_update: { params: { record_id: 'marker-record', patch: { role: M('role'), old: null }, unset_fields: ['marker_unset'], relations: { owner: ['marker-owner'] }, expected_revision: 4 }, elsewhere: ['4'] },
  module_record_archive: { params: { record_id: 'marker-record', expected_revision: 4 }, elsewhere: ['4'] },
  mcp__books__send_invoice: { params: { org_id: 'marker-org', user_id: 'marker-user', confidence: 0.41, source_content: M('source'), idempotency_key: 'marker-key', to: [M('to')], lines: [{ item: M('item'), price: 12 }], options: { currency: 'MRK' }, note: null, send_at: 'not a date', dry: false } },
};
/** They only read, or keep the agent's own log: none is ever an approval. */
const NEVER_PENDING = ['list_agent_employees', 'get_agent_activity', 'get_agent_economics', 'space_memory_get', 'delegation_self_report', 'module_record_task_links',
  'module_list', 'module_schema_get', 'module_record_search', 'module_record_query', 'module_record_get', 'module_record_incoming', 'module_record_latest_related'];

/** Each single value in the params, as the person would look for it on the card. */
function leaves(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(leaves);
  return [typeof value === 'string' ? value : JSON.stringify(value)];
}
const asShown = (leaf: string): string[] => ({
  '2026-12-17': ['December 17, 2026', '17 December 2026'], '2026-12-16': ['December 16, 2026', '16 December 2026'], '2026-12-15': ['December 15, 2026', '15 December 2026'],
  '2026-12-17T09:30:00Z': ['2026'], true: ['Yes', 'true'], false: ['No', 'false'], null: ['cleared', 'null'], org: ['Team-wide'], space: ['The people in the chat'],
}[leaf] ?? (/^p\d$/.test(leaf) ? [leaf.toUpperCase()] : [leaf, leaf.replaceAll('_', ' '), leaf[0]!.toUpperCase() + leaf.slice(1).replaceAll('_', ' ')]));

test('every action that can wait for an approval has all of its parameters on the full card', () => {
  const source = readFileSync(new URL('../../../api/src/lib/agent-approval.ts', import.meta.url), 'utf8');
  const table = source.slice(source.indexOf('export const TOOL_APPROVAL_TIERS'));
  const names = [...table.slice(0, table.indexOf('\n};')).matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]!);
  assert.ok(names.length > 45, `${names.length} actions read from the server's table`);
  assert.deepEqual(names.filter((name) => !NEVER_PENDING.includes(name) && !(name in SAMPLES)), [], 'a new action needs its parameters here');

  for (const [action, { params, target, elsewhere = [] }] of Object.entries(SAMPLES)) {
    const card = { id: 'a', action, params, target, proposer: 'defty' };
    const content = approvalContent(card);
    const shown = `${approvalRequest(card).headline}\n${blocksText(content.blocks)}`;
    for (const leaf of leaves(params)) {
      if (elsewhere.includes(leaf) || elsewhere.includes(`"${leaf}"`)) continue;
      assert.ok(asShown(leaf).some((text) => shown.includes(text)), `${action}: ${leaf} is not on the card:\n${shown}`);
    }
    assert.deepEqual([content.withheld, content.part], [false, null], action);
  }
});

test('what the server writes for itself is not read out, except to a connected tool, which gets it', () => {
  const params = { content: 'Hi', idempotency_key: 'hidden-key', __deft_human_mcp_principal: { client: 'hidden-client' }, __deft_bulk_retry_of_action_id: 'hidden-retry', proposal_node_id: 'hidden-node', source_message_id: 'hidden-message' };
  assert.equal(contentText('post_message', params), 'Hi');
  const digests = { idempotency_digest: `sha256:${'a'.repeat(64)}`, input_digest: `sha256:${'b'.repeat(64)}` };
  assert.equal(contentText('module_record_bulk_create', { source_file_name: 'leads.csv', ...digests }), contentText('module_record_bulk_create', { source_file_name: 'leads.csv' }));
  const sent = contentText('mcp__x__send', params);
  // agent-actions.ts hands a connected tool its input whole, so all of it is read out, by the names it has there.
  assert.match(sent, /hidden-key[\s\S]*__deft_human_mcp_principal[\s\S]*hidden-client[\s\S]*__deft_bulk_retry_of_action_id[\s\S]*hidden-retry[\s\S]*hidden-node[\s\S]*hidden-message/);
  // A field of the tool's own never changes what the button says.
  assert.equal(approvalRequest({ action: 'mcp__x__delete_file', params, proposer: 'defty' }).verb, 'Delete file');
  assert.equal(approvalRequest({ action: 'module_record_bulk_create', params: { __deft_bulk_retry_of_action_id: 'a' }, proposer: 'defty' }).verb, 'Try again');
});

test('the box that asks once more names both ends of a link between tasks', () => {
  const named = (action: string, params: Record<string, unknown>) => namedIn(approvalContent({ id: 'a', action, params }).blocks);
  const both = { source_task_identifier: 'BCN-3', target_task_identifier: 'BCN-9' };
  assert.match(named('remove_dependency', { ...both, type: 'blocks' }), /BCN-3.*BCN-9/);
  assert.equal(named('create_task', { title: 'Book the crane', priority: 'p1' }), 'Book the crane');
  for (const [type, words] of [['blocks', 'make BCN-9 wait for BCN-3'], ['blocked_by', 'make BCN-3 wait for BCN-9'], ['relates_to', 'link BCN-3 with BCN-9'], ['duplicates', 'mark BCN-3 as a duplicate of BCN-9']] as const) {
    assert.equal(approvalRequest({ action: 'add_dependency', params: { ...both, type }, proposer: 'defty' }).headline, `Defty wants to ${words}`);
  }
  assert.equal(approvalRequest({ action: 'remove_dependency', params: both, proposer: 'defty' }).headline, 'Defty wants to unlink BCN-3 and BCN-9');
});

test('something only known by its id is said in words, and its id is kept for Details', () => {
  const id = '7b1d0c52-3c0e-4a53-9f0a-5d1c2e3f4a5b';
  const other = '0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70';
  const read = (action: string, params: Record<string, unknown>, extra = {}, names?: Record<string, string>) => {
    const { blocks, codes } = approvalContent({ id: 'a', action, params, ...extra }, names && { key: 'k', names });
    return { text: blocksText(blocks), codes: codes.map((code) => `${code.label}: ${code.id}`) };
  };
  for (const [action, params, line, code] of [
    ['wiki_update', { page_id: id, patch: { title: 'Lease' } }, 'Page', 'Page ID'],
    ['mark_decision_implemented', { decision_id: id }, 'Decision', 'Decision ID'],
    ['task_update', { task_id: 'ENG-7', patch: { assignee_id: id } }, 'Assignee', 'Assignee ID'],
    ['module_record_update', { record_id: id, patch: { role: 'Lead' } }, 'Record', 'Record ID'],
    ['module_record_task_link', { resource_id: `module_record:${id}`, task_identifier: 'ENG-7' }, 'Record', 'Record ID'],
    ['module_record_update', { record_id: 'r', patch: {}, relations: { company: [id] } }, 'company', 'Company ID'],
  ] as const) {
    const { text, codes } = read(action, params);
    assert.ok(text.includes(`${line}: not named here, see Details`), `${action}: ${text}`);
    assert.ok(!text.includes(id), `${action} keeps the id off the card`);
    assert.deepEqual(codes, [`${code}: ${action === 'module_record_task_link' ? 'module_record:' : ''}${id}`]);
  }
  // A field that has no words of its own here is called by its name, without its "id".
  assert.deepEqual(read('add_event', { calendar_id: id, attendee_ids: [id] }).codes, [`Calendar ID: ${id}`, `Attendee ID: ${id}`]);
  assert.deepEqual(read('create_document', { title: 'T', drive_id: id }, { content_withheld: true }), { text: 'Drive: not named here, see Details', codes: [`Drive ID: ${id}`] });
  // A name that was found stands alone, and a connected tool's fields stay exactly as they are sent.
  assert.deepEqual(read('task_update', { task_id: 'ENG-7', patch: { assignee_id: id, project_id: other } }, {}, { [`members:${id}`]: 'Noah Chen', [`projects:${other}`]: 'Northstar' }),
    { text: 'Task: ENG-7\n\nAssignee: Noah Chen\n\nProject: Northstar', codes: [] });
  assert.match(read('mcp__tracker__move', { board_id: id }).text, new RegExp(id));
});

test('a task held by its raw id is said by its key and title, or as "a task", and never by the id', () => {
  const [one, two] = ['986c32e8-6818-4c7a-90e3-20a616df5f3d', '33333333-3333-4333-8333-333333333333'];
  const names = { [`tasks:${one}`]: 'BCN-11 "Press embargo list"', [`tasks:${two}`]: 'BCN-3 "Call the venue"' };
  const all = (action: string, params: Record<string, unknown>, known: Record<string, string>, target?: AgentAction['target']) => {
    const before = structuredClone(params);
    const card = { id: 'a', action, params, target, proposer: 'defty' };
    // Nothing is looked up yet: no id, and "a task".
    assert.doesNotMatch(`${approvalRequest(card).headline} ${blocksText(approvalContent(card).blocks)}`, /986c32e8|33333333/, action);
    const shown = { headline: approvalRequest({ ...card, names: known }).headline.replace('Defty wants to ', ''), body: blocksText(approvalContent(card, { key: 'k', names: known }).blocks) };
    for (const id of [one, two]) if (known[`tasks:${id}`]) assert.ok(!`${shown.headline} ${shown.body}`.includes(id.slice(0, 8)), action);
    assert.deepEqual(params, before, 'what is sent stays as it was');
    return [shown.headline, shown.body];
  };
  const beacon = { kind: 'project', id: 'p', name: 'Beacon' } as const;
  for (const [action, params] of [['task_update', { task_id: one, patch: { comment: 'Ten.' } }], ['add_task_comment', { task_id: one, comment: 'Ten.' }], ['comment_on_task', { task_identifier: one, content: 'Ten.' }]] as const) {
    assert.deepEqual(all(action, params, names, beacon), ['comment on BCN-11 "Press embargo list" in Beacon', 'Ten.'], action);
    assert.deepEqual(all(action, params, {}, beacon), ['comment on task 986c32e8… in Beacon', 'Ten.'], `${action}: no name`);
  }
  assert.deepEqual(all('set_due_date', { task_identifier: one, due_date: '' }, names)[0], 'clear when BCN-11 "Press embargo list" is due');
  const ends = { source_task_identifier: one, target_task_identifier: two, type: 'blocks' };
  assert.equal(all('add_dependency', ends, names)[0], 'make BCN-3 "Call the venue" wait for BCN-11 "Press embargo list"');
  assert.equal(all('add_dependency', ends, {})[0], 'make task 33333333… wait for task 986c32e8…');
  assert.equal(approvalRequest({ action: 'add_dependency', params: ends, proposer: 'defty' }).headline, 'Defty wants to make another task wait for one task');
  assert.equal(approvalRequest({ action: 'remove_dependency', params: ends, proposer: 'defty', names: {} }, undefined, true).headline, `Defty wants to unlink task ${one} and task ${two}`);
  assert.equal(all('remove_dependency', ends, { [`tasks:${one}`]: names[`tasks:${one}`]! })[0], 'unlink BCN-11 "Press embargo list" and task 33333333…');
  assert.match(all('link_decision_to_tasks', { decision_id: 'd', task_ids: [one, two, 'BCN-9'] }, names)[1]!, /Tasks: BCN-11 "Press embargo list"; BCN-3 "Call the venue"; BCN-9/);
  assert.match(all('bulk_update_tasks', { task_identifiers: [one, two], updates: { status: 'done' } }, { [`tasks:${two}`]: 'BCN-3 "Call the venue"' })[1]!, new RegExp(`Tasks: ${one}; BCN-3 "Call the venue"`));
  const fifty = Array.from({ length: 50 }, (_, i) => `${String(i).padStart(8, '0')}-3333-4333-8333-333333333333`);
  const inBox = namedIn(approvalContent({ id: 'a', action: 'bulk_update_tasks', params: { task_identifiers: fifty }, proposer: 'defty' }, { key: 'k', names: {} }).blocks);
  assert.ok(fifty.every((id) => inBox.includes(id)), 'the box holds every id whole');
  assert.match(all('create_task', { title: 'Book it', parent_task_id: one }, names)[1]!, /Parent task: BCN-11 "Press embargo list"/);
  assert.match(all('create_task', { title: 'Book it', parent_task_id: one }, {})[1]!, new RegExp(`Parent task: ${one}`));
  assert.match(all('update_task_status', { task_identifier: 'the embargo one', resolved_task_id: one, new_status: 'done' }, names)[1]!, /Changes the task: BCN-11 "Press embargo list"/);
  assert.match(all('create_plan', { title: 'P', steps: [{ description: 'S', tool: 'x', params: { task_identifier: one } }] }, names)[1]!, /Task: BCN-11 "Press embargo list"/);
  // Its receipt keeps the name, and an older one that looked nothing up does not show the id.
  const commented = { id: 'a', action: 'comment_on_task', params: { task_identifier: one, content: 'Ten.' }, target: beacon, proposer: 'defty' };
  assert.equal(agentActionDone({ ...commented, names }), 'Defty commented on BCN-11 "Press embargo list" in Beacon');
  assert.equal(agentActionDone(commented), 'Defty commented on a task in Beacon');
  // A connected tool is shown what it gets, to the letter.
  assert.match(contentText('mcp__tracker__comment', { task_id: one }), new RegExp(one));
});

test('a task named by its key is said with its title too, on every kind of card that names one', () => {
  const names = { 'tasks:BCN-17': 'BCN-17 "Test C"', 'tasks:BCN-18': 'BCN-18 "Call the venue"' };
  const say = (action: string, params: Record<string, unknown>, known: Record<string, string> | undefined = names) =>
    approvalRequest({ action, params, proposer: 'defty', names: known }).headline.replace('Defty wants to ', '');
  const one = { task_identifier: 'BCN-17' };
  for (const [action, params, words] of [
    ['set_priority', { ...one, priority: 'p1' }, 'set the priority of BCN-17 "Test C"'],
    ['update_task_status', { ...one, new_status: 'todo' }, 'move BCN-17 "Test C"'],
    ['assign_task', { ...one, assignee_name: 'Ines' }, 'assign BCN-17 "Test C"'],
    ['set_due_date', { ...one, due_date: '2026-12-30' }, 'set when BCN-17 "Test C" is due'],
    ['comment_on_task', { ...one, content: 'Ten.' }, 'comment on BCN-17 "Test C"'],
    ['add_label', { ...one, label_name: 'urgent' }, 'label BCN-17 "Test C"'],
    ['close_task', one, 'close BCN-17 "Test C"'],
    ['reopen_task', one, 'reopen BCN-17 "Test C"'],
    ['delete_task', one, 'delete BCN-17 "Test C"'],
    ['remove_dependency', { source_task_identifier: 'BCN-17', target_task_identifier: 'BCN-18' }, 'unlink BCN-17 "Test C" and BCN-18 "Call the venue"'],
    ['link_decision_to_tasks', { decision_id: 'd', task_ids: ['BCN-17', 'BCN-18'] }, 'link a decision to BCN-17 "Test C" and BCN-18 "Call the venue"'],
    ['bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18'], updates: { status: 'done' } }, 'change 2 tasks: BCN-17 "Test C" and BCN-18 "Call the venue"'],
    ['bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18', 'BCN-19', 'BCN-20'], updates: { status: 'done' } }, 'change 4 tasks: BCN-17 "Test C", BCN-18 "Call the venue" and 2 more'],
  ] as const) {
    assert.equal(say(action, params), words, action);
    const body = blocksText(approvalContent({ id: 'a', action, params, proposer: 'defty' }, { key: 'k', names }).blocks);
    assert.match(body, /BCN-17 "Test C"/, `${action}: also in its rows`);
  }
  // No title this reader may see: the key alone.
  assert.equal(say('set_priority', { ...one, priority: 'p1' }, {}), 'set the priority of BCN-17');
  assert.equal(say('delete_task', one, {}), 'delete BCN-17');
  assert.equal(say('bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18'] }, {}), 'change 2 tasks: BCN-17 and BCN-18');
  // The task the server settled on is the one that changes, so it is the one that is named.
  const settled = '986c32e8-6818-4c7a-90e3-20a616df5f3d';
  assert.equal(say('update_task_status', { ...one, resolved_task_id: settled, new_status: 'todo' }, { ...names, [`tasks:${settled}`]: 'LAB-2 "Moved here"' }), 'move LAB-2 "Moved here"');
});

test('a card that does not show what it holds says the kind of change, not which way it goes', () => {
  const hidden = { id: 'a', params: { redacted: true }, target: null, proposer: 'defty', content_redacted: true };
  for (const [action, wants, verb, done] of [
    ['assign_task', 'change who has a task', 'Change assignee', 'changed who has a task'],
    ['set_due_date', 'change when a task is due', 'Change due date', 'changed when a task is due'],
    ['bulk_update_tasks', 'change some tasks', 'Update tasks', 'changed some tasks'],
    ['create_document', 'create a document or a sheet', 'Create', 'created a document or a sheet'],
  ] as const) {
    assert.deepEqual(approvalRequest({ ...hidden, action }), { headline: `Defty wants to ${wants}`, verb }, action);
    assert.equal(agentActionDone({ ...hidden, action }), `Defty ${done}`);
    assert.equal(agentActionDismissed({ ...hidden, action }), `Defty wanted to ${wants}`);
  }
  // What it does show is said as it is.
  const shown = (action: string, params: Record<string, unknown>) => approvalRequest({ action, params, proposer: 'defty', content_redacted: false });
  assert.deepEqual(shown('assign_task', { task_identifier: 'BCN-17', assignee_name: '' }), { headline: 'Defty wants to clear who has BCN-17', verb: 'Clear assignee' });
  assert.deepEqual(shown('assign_task', { task_identifier: 'BCN-17', assignee_name: 'Ines' }), { headline: 'Defty wants to assign BCN-17', verb: 'Assign task' });
  assert.deepEqual(shown('set_due_date', { task_identifier: 'BCN-17', due_date: null }), { headline: 'Defty wants to clear when BCN-17 is due', verb: 'Clear due date' });
  assert.deepEqual(shown('create_document', { title: 'Costs', kind: 'spreadsheet' }), { headline: 'Defty wants to create a sheet', verb: 'Create sheet' });
  assert.deepEqual(shown('create_document', { title: 'Notes' }), { headline: 'Defty wants to create a document', verb: 'Create document' });
});

test('a key given as `id` is named in the rows too, and a settled card for several tasks still says their keys', () => {
  for (const id of ['BCN-17', 'bcn-17']) {
    const names = { [`tasks:${id}`]: 'BCN-17 "Test C"' };
    const card = { id: 'a', action: 'delete_task', params: { id }, proposer: 'defty' };
    assert.equal(approvalRequest({ ...card, names }).headline, 'Defty wants to delete BCN-17 "Test C"');
    assert.match(blocksText(approvalContent(card, { key: 'k', names }).blocks), /Task: BCN-17 "Test C"/);
  }
  const settled = (params: Record<string, unknown>) => agentActionDone({ id: 'a', action: 'bulk_update_tasks', params, proposer: 'defty' } as Parameters<typeof agentActionDone>[0]);
  assert.equal(settled({ task_identifiers: ['BCN-17', '9RC-1', 'BCN-19'] }), 'Defty changed 3 tasks: BCN-17, 9RC-1 and 1 more');
  assert.equal(settled({ task_identifiers: ['986c32e8-6818-4c7a-90e3-20a616df5f3d', 'BCN-19'] }), 'Defty changed 2 tasks');
});

test('a long title is cut in the first line, and whole in the rows', () => {
  const title = `Collect ${'every signed form '.repeat(12)}before the doors open`;
  for (const ref of ['BCN-17', '986c32e8-6818-4c7a-90e3-20a616df5f3d']) {
    const names = { [`tasks:${ref}`]: `BCN-17 "${title}"` };
    const card = { id: 'a', action: 'set_priority', params: { task_identifier: ref, priority: 'p1' }, proposer: 'defty' };
    const { headline } = approvalRequest({ ...card, names });
    assert.ok(headline.length < 140 && headline.endsWith('…"'), headline);
    assert.ok(blocksText(approvalContent(card, { key: 'k', names }).blocks).includes(title), ref);
    const { blocks } = approvalContent({ id: 'a', action: 'delete_task', params: { id: ref }, proposer: 'defty' }, { key: 'k', names });
    assert.equal(namedIn(blocks), `Task BCN-17 "${title}"`, `${ref}: also in the box that asks once more`);
  }
});

// The row of GET /api/agent/actions/pending-by-space for a task an agent proposed from a chat message: what
// routes/agent.ts and mcp-tools/cooperative.ts write beside the proposal is in it.
test('a task proposed from a chat message shows its own fields, and none of what the server adds', () => {
  const [project, message, room] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '52a8ee6a-98da-4fb3-8229-b9ce27f3f7c9'];
  const added = { source_message_content: '@Scout please make a task', source_message_space_id: room };
  const row = { id: 'a', action: 'task_create', source: 'mcp', proposer: 'employee', employee_name: 'Scout', target: { kind: 'project', id: project, name: 'Beacon 2.0 launch' } as const, ...added,
    params: { title: 'Collect the last three pricing answers', priority: 'p1', project_id: project, source_message_id: message, summary: 'Create a task for the missing pricing answers', requested_by_agent: 'scout', ...added } };
  assert.deepEqual(blocksText(approvalContent(row).blocks).split('\n\n').sort(), ['Collect the last three pricing answers', 'Priority: P1', 'Summary: Create a task for the missing pricing answers']);
  // A connected tool can have fields of those very names. They are its own, also when the row says more beside them.
  const own = approvalContent({ ...row, action: 'mcp__tracker__create', connected_tool: true, target: null, params: { title: 'Collect', source_message_content: 'Its own words', source_message_space_id: 'S-1' } }).blocks;
  assert.deepEqual(own.map((block) => [block.name, block.kind === 'field' ? block.value : block.kind === 'text' ? block.text : null]),
    [['title', 'Collect'], ['source_message_content', 'Its own words'], ['source_message_space_id', 'S-1']]);
});

test('a task Defty was asked for in a room shows nothing of what the server keeps about the request', () => {
  const kept = { command_message_id: 'hidden-command', context_mode: 'discussion', discussion_source_message_ids: ['hidden-one', 'hidden-two'] };
  const asked = { title: 'Book the crane', source_message_id: 'hidden-source', origin_message_id: 'hidden-origin', origin_space_id: 'hidden-room' };
  for (const action of ['create_task', 'comment_on_task']) assert.equal(contentText(action, { ...asked, metadata: kept }), 'Book the crane', action);
  // What the proposal itself puts there is still read out.
  const own = contentText('create_task', { ...asked, metadata: { ...kept, budget: '1200 euro' } });
  assert.match(own, /1200 euro/);
  assert.doesNotMatch(own, /hidden|discussion/);
});

test('who asked through an agent is under Details, not in the content', () => {
  assert.equal(contentText('task_update', { task_id: 'BCN-11', patch: { comment: 'Ten.' }, requested_by_agent: 'scout' }).includes('scout'), false);
});

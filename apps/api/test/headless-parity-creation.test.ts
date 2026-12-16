import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { getTableColumns } from 'drizzle-orm';
import { messages, notifications, tasks } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { humanTaskCreate, humanTaskSavedViewCreate, humanCommentOnTask, withActiveReplay } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { docsTools, humanNoteCreate, humanNoteUpdate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { humanInboxMarkAllRead, humanInboxMarkRead } from '../src/lib/mcp-tools/human/domains/triage.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

const writer = {org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['write:tasks']};
const input = {title: 'Parent', project_id: 'project', assignee_id: 'person', subtasks: [{title: 'Child'}], idempotency_key: 'bundle'};

for (const canRead of [false, true]) {
  test('task creation and retry with task read access ' + canRead, async t => {
    let inserts = 0, activities = 0, dispatches = 0;
    let stored: unknown;
    const transaction = t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}, values: unknown[]) => {
      const sql = q.text.trim();
      if (sql.includes('client_id')) {
        if (sql.startsWith('insert')) {
          stored = values.filter((v): v is string => typeof v === 'string' && v.startsWith('{')).map(v => JSON.parse(v)).find(v => v.result);
        }
        return {rows: stored ? [[stored]] : []};
      }
      if (sql.startsWith('SELECT t.id FROM tasks')) return {rows: [{id: 'parent'}]};
      if (sql.startsWith('UPDATE projects')) return {rows: [{task_counter: 2}]};
      if (sql.startsWith('insert into "tasks"')) {
        const parent = ++inserts === 1;
        const row: Record<string, unknown> = {id: parent ? 'parent' : 'child', number: inserts,
          title: parent ? 'Parent' : 'Child', project_id: 'project', assignee_id: parent ? 'person' : null};
        return {rows: [Object.keys(getTableColumns(tasks)).map(key => row[key] ?? null)]};
      }
      if (sql.startsWith('insert into "task_activity"')) activities++;
      if (sql.startsWith('select "is_agent"')) dispatches++;
      if (sql.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
      if (sql.includes('FROM org_members om')) return {rows: [{id: 'person', name: 'Assignee', email: 'person@example.test'}]};
      if (sql.includes('from "org_members"')) return {rows: [['membership', 'member']]};
      if (sql.includes('from "projects"')) return {rows: [['project', 'Project name', 'PRJ']]};
      return {rows: []};
    });
    const ctx = canRead ? {...writer, scopes: ['write:tasks', 'read:tasks']} : writer;
    const first = await humanTaskCreate(input, ctx);
    const again = await humanTaskCreate(input, ctx);
    assert.equal(first.isError, false, first.content[0]!.text);
    assert.equal(transaction.mock.callCount(), 1);
    assert.deepEqual({inserts, activities, dispatches}, {inserts: 2, activities: 1, dispatches: 1});
    assert.deepEqual(JSON.parse(again.content[0]!.text), {id: 'parent'});
    const result = JSON.parse(first.content[0]!.text);
    if (!canRead) return assert.deepEqual(result, {id: 'parent'});
    assert.equal(result.project_name, 'Project name');
    assert.equal(result.assignee_email, 'person@example.test');
    assert.equal(result.assignee_name, 'Assignee');
    assert.equal(result.subtasks[0].title, 'Child');
  });
}

test('source refusals do not read message content or start a task write', async t => {
  const queries: string[] = [];
  const transaction = t.mock.method(db, 'transaction', async () => assert.fail('Unexpected mutation'));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (q.text.includes('from "projects"')) return {rows: [['project', 'Project', 'PRJ']]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    return {rows: []};
  });
  const args = {title: 'Task', project_id: 'project', assignee_name: 'Ambiguous', source_message_id: 'hidden'};
  const denied = await humanTaskCreate(args, writer);
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /read:messages/);
  assert.equal(queries.length, 0);
  for (const source_message_id of ['hidden', 'absent', 'inactive']) {
    queries.length = 0;
    const response = await humanTaskCreate({...args, source_message_id}, {...writer, scopes: ['write:tasks', 'read:messages']});
    assert.equal(response.isError, true);
    assert.equal(response.content[0]!.text, 'Source message not found or not visible');
    assert.ok(!queries.some(q => q.includes('from "projects"') || q.includes('from "users"') || q.includes('FROM org_members om')));
    const lookups = queries.filter(q => q.includes('from "messages"'));
    assert.equal(lookups.length, 1);
    assert.match(lookups[0]!, /live_reader\.is_active = true/);
    assert.match(lookups[0]!, /space_members/);
    assert.doesNotMatch(lookups[0]!, /"content"/);
    assert.ok(!queries.some(q => /^\s*(insert|update)/i.test(q)));
  }
  assert.equal(transaction.mock.callCount(), 0);
});

test('malformed stored text is refused without repeating the write', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.includes('client_id') ? [[{result: textResult('not JSON')}]] : [['member', 'human', false]]}));
  const result = await withActiveReplay('example', input, writer, async () => assert.fail('Unexpected mutation'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0]!.text, /not JSON/);
});

test('old send references restore DM addressing and current fields without replaying stored details', async t => {
  const viewer = {...writer, scopes: ['read:messages', 'write:messages']};
  let receipt: Record<string, unknown> = {};
  let reads = 0;
  let recipient: {id: string; name: string; email: string} | null = {id: 'person', name: 'Renamed', email: 'now@example.test'};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: [[{result: textResult(receipt)}]]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member','human',false]]};
    if (q.text.includes('from "messages"')) {
      assert.match(q.text, /\"messages\".\"user_id\" = /);
      assert.match(q.text, /'dm'.*'group_dm'.*org_members target.*target.is_active.*agent_employees/s);
      reads++;
      const row: Record<string, unknown> = {id: 'sent', user_id: 'writer', space_id: 'direct', content: 'Current', metadata: {}};
      return {rows: [[...Object.keys(getTableColumns(messages)).map(key => row[key] ?? null), 'Direct', 'dm', recipient, 'member']]};
    }
    assert.fail('Unexpected additional lookup');
  });
  const send = () => humanSendMessage({space_id: 'direct', content: 'Hi', idempotency_key: 'send'}, viewer);
  for (const kind of ['space', 'dm']) {
    const person = kind === 'dm' ? 'person' : null;
    receipt = {id: 'sent', target_kind: kind, target_user_id: person, target_user_name: 'Old',
      target_user_email: 'old@example.test', space_name: 'Old', content: 'Old', url: '/old'};
    const reply = await send();
    const response = JSON.parse(reply.content[0]!.text);
    assert.equal(response.content, 'Current');
    assert.equal(response.target_kind, kind);
    assert.equal(response.target_user_id, person);
    assert.equal(response.target_user_name, person ? 'Renamed' : null);
    assert.equal(response.target_user_email, person ? 'now@example.test' : null);
    assert.equal(response.url, '/chat?space=direct&message=sent');
    assert.doesNotMatch(reply.content[0]!.text, /old/i);
  }
  receipt = {id: 'sent', space_id: 'direct'};
  const legacy = JSON.parse((await send()).content[0]!.text);
  assert.equal(legacy.target_kind, 'space');
  assert.equal(legacy.target_user_id, null);
  assert.equal(legacy.target_user_email, null);
  assert.equal(reads, 3);
  for (const malformed of [{target_kind: 'invalid'}, {target_kind: 'dm', target_user_id: ' '}, {target_kind: 'dm', target_user_id: null},
    {target_kind: 'space', target_user_id: 'person'}]) {
    receipt = {id: 'sent', ...malformed};
    assert.equal((await send()).isError, true);
  }
  assert.equal(reads, 3);
  receipt = {id: 'sent', target_kind: 'dm', target_user_id: 'wrong'};
  assert.equal((await send()).isError, true);
  recipient = null;
  receipt = {id: 'sent', target_kind: 'dm', target_user_id: 'person', target_user_email: 'stale@example.test'};
  const visibleMessage = JSON.parse((await send()).content[0]!.text);
  assert.equal(visibleMessage.content, 'Current');
  assert.equal(visibleMessage.target_kind, 'dm');
  for (const key of ['target_user_id', 'target_user_name', 'target_user_email']) assert.equal(visibleMessage[key], null);
});

test('inactive document and inbox retries never report completion', async t => {
  const ctx = {...writer, scopes: ['write:workspace']};
  const args = {idempotency_key: 'retry', notification_id: 'notice'};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: [[{result: textResult({created: true, document_id: 'doc', marked_read: true})}]]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [[null, 'human', false]]};
    return {rows: []};
  });
  for (const call of [humanNoteCreate, docsTools.find(tool => tool.name === 'document_create')!.handler, humanInboxMarkAllRead, humanInboxMarkRead]) {
    const result = await call(args, ctx);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /already_completed/);
  }
});

test('a personal view checks membership in the insert and an inactive caller creates nothing', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  const response = await humanTaskSavedViewCreate({name: 'Mine', config: {}}, writer);
  assert.equal(response.isError, true);
  const writes = queries.filter(q => !q.includes('client_id'));
  assert.equal(writes.length, 1);
  assert.match(writes[0]!, /insert into "saved_views".*select.*live_reader\.is_active = true/is);
});

test('comment mutation requires a live project in its transaction', async t => {
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  let condition = '';
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('from "tasks"')) condition = q.text;
    return {rows: []};
  });
  assert.equal((await humanCommentOnTask({task_id: 'task', content: 'Hi'}, writer)).isError, true);
  assert.match(condition, /"projects"\."is_deleted"/);
});

test('a write-only no-op note update and retry report false and retain a private reference', async t => {
  let prior: {result: unknown} | undefined;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}, values: unknown[]) => {
    if (q.text.includes('client_id')) {
      if (q.text.startsWith('insert')) prior = values.filter((v): v is string => typeof v === 'string' && v.startsWith('{')).map(v => JSON.parse(v)).find(v => v.result);
      return {rows: prior ? [[prior]] : []};
    }
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    if (q.text.includes('inner join "drives"')) return {rows: [['doc','Private',{type:'doc',content:[]},'private',false,null,null]]};
    return {rows: [{role: 'edit'}]};
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await humanNoteUpdate({note_id: 'doc', idempotency_key: 'noop'}, {...writer, scopes: ['write:workspace']});
    assert.deepEqual(JSON.parse(answer.content[0]!.text), {updated: false});
    assert.match(JSON.stringify(prior), /document_id/);
    assert.doesNotMatch(JSON.stringify(prior), /Private/);
  }
});

test('marking a notification read without workspace read scope returns only the outcome', async t => {
  const row: Record<string, unknown> = {id: 'notice', title: 'Private', is_read: true, type: 'system'};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.includes('"notifications"') ? [Object.keys(getTableColumns(notifications)).map(key => row[key] ?? null)] : []}));
  const answer = await humanInboxMarkRead({notification_id: 'notice'}, {...writer, scopes: ['write:workspace']});
  assert.deepEqual(answer, textResult({marked_read: true}));
});

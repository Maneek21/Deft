import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { getTableColumns } from 'drizzle-orm';
import { projects, savedViews, tasks } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { humanNoteCreate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { humanFetch } from '../src/lib/mcp-tools/human/domains/search.js';
import { humanMemoryList, humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { humanCalendarEventCreate, humanCalendarEventCancel, humanCalendarEventUpdate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanTaskUpdate, humanTaskTransition, boundedAssignedTaskPage, humanProjectArchive, humanProjectGet, humanProjectUpdate, humanProjectCreate, humanTaskSavedViewCreate, humanTaskBulkUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

const ctx = { org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['write:messages', 'write:workspace'] };
const stored = textResult({ id: 'message-id', created: true, document_id: 'document-id', title: 'Old', url: '/d/document-id' });
const args = { space_id: 'room', content: 'Original', idempotency_key: 'test' };

for (const [name, call] of [
  ['post', () => humanMessagePost(args, ctx)],
  ['send', () => humanSendMessage(args, ctx)],
  ['note', () => humanNoteCreate(args, ctx)],
  ['document', () => documentCreateReplay(ctx)(stored)],
] as const) {
  test(name + ' replay after read scope removal returns only an outcome', async t => {
    const targetReads: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
      if (query.text.includes('mcp_idempotency') || query.text.includes('client_id')) return {rows: [[{result: stored}]]};
      if (query.text.includes('from "messages"')) {
        assert.match(query.text, /is_active/);
        assert.doesNotMatch(query.text, /\"content\"/);
        return {rows: [['message-id']]};
      }
      if (name !== 'document' && query.text.includes('agent_employees') && query.text.includes('org_members')) return {rows: [['member', 'human', false]]};
      targetReads.push(query.text);
      return {rows: []};
    });
    const result = await call();
    assert.equal(targetReads.length, 0);
    assert.equal(result.isError, false);
    assert.doesNotMatch(result.content[0]!.text, /Old|Original|url|document-id/);
    if (name === 'post' || name === 'send') assert.deepEqual(JSON.parse(result.content[0]!.text), {id: 'message-id'});
  });
}

test('calendar mutation takes the transaction before reading a target', async t => {
  const tx = t.mock.method(db, 'transaction', async () => { throw new Error('transaction started'); });
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
  for (const call of [humanCalendarEventUpdate, humanCalendarEventCancel]) {
    await assert.rejects(call({event_id: 'event', title: 'new'}, {...ctx, scopes: ['write:calendar']}), /transaction started/);
  }
  assert.equal(tx.mock.callCount(), 2);
});

test('worst-case Unicode and JSON escapes leave room for a signed continuation', async t => {
  const rows = Array.from({length: 9}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows}));
  const page = await boundedAssignedTaskPage({limit: 50}, {...ctx, scopes: ['read:tasks']});
  assert.ok(page.items.length > 0);
  assert.equal(page.next?.id, page.items.at(-1)?.id);
  assert.equal(page.items[0]?.title_truncated, true);
  // A byte-level tokenizer consumes at least one byte per token.
  assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 1100);
});

test('registered handler uses platform continuation and never treats caller data as a verified keyset', async t => {
  const { tasksTools, humanListMyTasks } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const rows = Array.from({length: 11}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  let start = 0;
  const ceiling = '2026-12-16T00:00:01.123456Z';
  const query = t.mock.method(pg.Pool.prototype, 'query', async (sql: {text: string}, values: unknown[]) => {
    assert.match(sql.text, /t\.updated_at <= \$\d+::timestamp/);
    assert.ok(values.includes(ceiling));
    return {rows: rows.slice(start, start + 9)};
  });
  const viewer = {...ctx, scopes: ['read:tasks']};
  const handler = tasksTools.find(tool => tool.name === 'list_my_tasks')!.handler;
  assert.equal(handler, humanListMyTasks);
  const verified = new Map<string, {id: string; updated_at: string}>();
  const withPaging = {...viewer, taskPaging: {
    ceiling,
    verify: (cursor: string) => verified.get(cursor),
    sign: (position: {id: string; updated_at: string}) => {
      const opaque = String(position.id).padStart(320, 'z');
      verified.set(opaque, position);
      return opaque;
    },
  }};
  const missingCeiling = await handler({}, {...withPaging, taskPaging: {...withPaging.taskPaging, ceiling: ''}});
  assert.equal(missingCeiling.isError, true);
  assert.match(missingCeiling.content[0]!.text, /snapshot unavailable/i);
  assert.doesNotMatch(missingCeiling.content[0]!.text, /cursor/i);
  assert.equal((await handler({cursor: 'invalid'}, withPaging)).isError, true);
  assert.equal((await handler({cursor: 'invalid'}, viewer)).isError, true);
  assert.equal(query.mock.callCount(), 0);
  let cursor: string | undefined;
  do {
    const result = await handler({limit: 50, cursor}, withPaging);
    assert.equal(result.isError, false);
    const wire = JSON.stringify({jsonrpc: '2.0', id: 1, result});
    assert.ok(Buffer.byteLength(wire) <= 1500);
    const page = JSON.parse(result.content[0]!.text);
    assert.ok(page.items.length > 0);
    for (const item of page.items) assert.equal(item.id, rows[start++]!.id);
    cursor = page.page.next_cursor;
    if (cursor) assert.equal(verified.get(cursor)?.id, rows[start-1]!.id);
    assert.equal(page.page.has_more, !!cursor);
    assert.equal(page.page.truncated, true);
    if (!cursor) assert.equal(page.page.coverage, 'rescan_required');
  } while (cursor);
  assert.equal(start, rows.length);
});

test('wiki source needs message scope before any lookup on create or update', async t => {
  const query = t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
  for (const slug of [undefined, 'existing']) {
    const result = await humanWikiUpsert({title: 'Page', content: 'Changed', source_message_id: 'source',
      scope: 'space', space_id: 'room', slug}, {...ctx, scopes: ['write:wiki', 'read:wiki']});
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /read:messages/);
  }
  assert.equal(query.mock.callCount(), 0);
});

for (const [operation, call, expected] of [
  ['create', humanCalendarEventCreate, {created: true, event: {id: 'event'}}],
  ['update', humanCalendarEventUpdate, {updated: true, event: {id: 'event'}}],
  ['cancel', humanCalendarEventCancel, {cancelled: true}],
] as const) {
  test('write-only calendar ' + operation + ' projects the first mutation', async t => {
    t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
    const event = {id: 'event', title: 'Private', metadata: {location: 'Old room'}};
    const mutation = t.mock.fn(async () => [event]);
    const chain = {
      select: () => chain, from: () => chain, innerJoin: () => chain, where: () => chain, limit: () => chain,
      for: async (mode: string) => mode === 'share' ? [{role: 'member', email: null}] : [event],
      insert: () => chain, values: () => chain, update: () => chain, set: () => chain,
      delete: () => chain, returning: mutation,
    };
    t.mock.method(db, 'transaction', async (fn: (tx: typeof chain) => Promise<unknown>) => fn(chain));
    const result = await call({event_id: 'event', title: 'Private', location: 'Changed',
      start: '2026-01-01T10:00:00Z', end: '2026-01-01T11:00:00Z', idempotency_key: operation},
    {...ctx, scopes: ['write:calendar']});
    assert.equal(mutation.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(result.content[0]!.text), expected);
  });
}

test('visible project, view and bulk retries restore current details and safe counts', async t => {
  const viewer = {...ctx, scopes: ['read:workspace', 'write:workspace', 'read:tasks', 'write:tasks']};
  const bulk = {success: true, requested: 2, updated: 1, updated_ids: ['task'], fields: ['priority']};
  let answer = textResult({});
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: [[{result: answer}]]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    const columns = q.text.split(' from ')[0]!.split(', ');
    const row = columns.map(col => col.endsWith('"name"') ? 'Current' : col.endsWith('"id"') ? 'item' : null);
    return {rows: [row]};
  });
  for (const [key, call] of [['project', humanProjectCreate], ['saved_view', humanTaskSavedViewCreate]] as const) {
    for (const value of [{id: 'item'}, {id: 'item', name: 'Stale', config: {body: 'Private'}}]) {
      answer = textResult({created: true, [key]: value, url: '/old'});
      const input = {idempotency_key: key};
      const result = JSON.parse((await call(input, viewer)).content[0]!.text);
      assert.equal(result[key].name, 'Current');
      assert.doesNotMatch(JSON.stringify(result), /Stale|Private|old/);
      if (key === 'project') assert.equal(result.url, '/tasks?project=item');
      const limited = await call(input, {...ctx, scopes: ['write:workspace', 'write:tasks']});
      assert.deepEqual(JSON.parse(limited.content[0]!.text), {created: true, [key]: {id: 'item'}});
    }
  }
  const input = {task_ids: ['task', 'unchanged'], updates: {priority: 'p1'}, idempotency_key: 'bulk'};
  answer = textResult({...bulk, fields: ['priority', 'Private'], content: 'Old'});
  assert.deepEqual(JSON.parse((await humanTaskBulkUpdate(input, viewer)).content[0]!.text), bulk);
  answer = textResult({success: true, updated_ids: ['task']});
  assert.deepEqual(JSON.parse((await humanTaskBulkUpdate(input, viewer)).content[0]!.text),
    {success: true, updated_ids: ['task'], updated: 1});
});

test('wiki and project reads require a current workspace member', async t => {
  const viewer = {...ctx, scopes: ['read:wiki', 'read:workspace', 'write:wiki']};
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: [[{result: textResult({operation: 'created', id: 'wiki'})}]]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    queries.push(q.text);
    return {rows: []};
  });
  await humanMemoryList({}, viewer);
  await humanFetch({id: 'wiki:slug'}, viewer);
  await humanWikiUpsert({title: 'Page', content: 'Text', idempotency_key: 'retry'}, viewer);
  await humanProjectGet({project_id: 'project'}, viewer);
  assert.equal(queries.length, 4);
  for (const q of queries) assert.match(q, /live_reader\.is_active = true/);
});

test('a missing project during an ordinary edit reports not found', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.startsWith('select') && q.text.includes('from "projects"') ? [['project']] : []}));
  const response = await humanProjectUpdate({project_id: 'project', name: 'Changed'}, ctx);
  assert.equal(response.isError, true);
  assert.match(response.content[0]!.text, /Project not found/);
});

for (const [kind, call] of [
  ['edit', () => humanTaskUpdate({task_id: 'task', patch: {priority: 'p1'}}, {...ctx, scopes: ['write:tasks']})],
  ['same assignee', () => humanTaskUpdate({task_id: 'task', patch: {assignee_id: 'writer'}}, {...ctx, scopes: ['write:tasks']})],
  ['same status', () => humanTaskTransition({task_id: 'task', status: 'todo'}, {...ctx, scopes: ['write:tasks']})],
] as const) {
  test('write-only task result omits private description on ' + kind, async t => {
    const values: Record<string, unknown> = {id: 'task', title: 'Secret', description: 'Private text',
      status: 'todo', priority: 'p2', assignee_id: 'writer', project_id: 'project'};
    const row = Object.keys(getTableColumns(tasks)).map(key => values[key] ?? null);
    t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
      if (query.text.startsWith('update "tasks"') || query.text.includes('from "tasks"')) return {rows: [row]};
      return {rows: []};
    });
    const result = await call();
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {id: 'task'});
  });
}

test('wiki source missing, hidden or lost during the write has one response and no unguarded lookup', async t => {
  const viewer = {...ctx, scopes: ['write:wiki', 'read:messages']};
  let inTransaction = false;
  const lookups: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    inTransaction = true;
    try { return await fn(db); } finally { inTransaction = false; }
  });
  let initiallyReadable = false;
  t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
    if (query.text.includes('from "messages"')) {
      lookups.push(query.text);
      return {rows: initiallyReadable && !inTransaction ? [['source', 'room', 'writer', 'Private']] : []};
    }
    if (query.text.includes('from "org_members"')) return {rows: [['member']]};
    if (query.text.includes('from "spaces"')) return {rows: [['room']]};
    return {rows: []};
  });
  for (const id of ['missing', 'hidden', 'removed']) {
    initiallyReadable = id === 'removed';
    lookups.length = 0;
    const result = await humanWikiUpsert({title: 'Page', content: 'Text', source_message_id: id}, viewer);
    assert.equal(result.isError, true);
    assert.equal(result.content[0]!.text, 'Source message not found or not visible');
    assert.equal(lookups.length, initiallyReadable ? 2 : 1);
    for (const statement of lookups) assert.match(statement, /space_members/);
  }
});

test('first project edits, no-ops, archive and view creation return references to write-only callers', async t => {
  const writer = {...ctx, scopes: ['write:tasks', 'write:workspace']};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: []};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    if (q.text.startsWith('select "lead_id"')) return {rows: [[null]]};
    const data: Record<string, unknown> = {id: 'item', name: 'Private', config: {body: 'Private'}, is_archived: true};
    const table = q.text.includes('insert into "saved_views"') ? savedViews : projects;
    return {rows: [Object.keys(getTableColumns(table)).map(field => data[field] ?? null)]};
  });
  const project_id = 'item';
  for (const [call, expected] of [
    [() => humanProjectUpdate({project_id, name: 'New'}, writer), {updated: true}],
    [() => humanProjectUpdate({project_id, lead_id: null}, writer), {updated: false}],
    [() => humanProjectArchive({project_id}, writer), {archived: true}],
  ] as const) {
    assert.deepEqual(JSON.parse((await call()).content[0]!.text), {...expected, project: {id: 'item'}});
  }
  const view = await humanTaskSavedViewCreate({name: 'New', config: {}}, writer);
  assert.deepEqual(JSON.parse(view.content[0]!.text), {created: true, saved_view: {id: 'item'}});
});

test('lead edit distinguishes a deleted project from a concurrent lead change', async t => {
  let exists = false;
  let changed = false;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: []};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['owner', 'human', false]]};
    if (q.text.startsWith('select "role"')) return {rows: [['owner']]};
    if (q.text.startsWith('select "lead_id"')) return {rows: [['former']]};
    if (q.text.startsWith('update "projects"')) { changed = true; return {rows: []}; }
    return {rows: !changed || exists ? [['project']] : []};
  });
  for (exists of [false, true]) {
    changed = false;
    const response = await humanProjectUpdate({project_id: 'project', lead_id: null}, ctx);
    assert.equal(changed, true);
    assert.equal(response.isError, true);
    assert.match(response.content[0]!.text, exists ? /CONFLICT/ : /Project not found/);
  }
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {getTableColumns} from 'drizzle-orm';
import {tasks} from '@deft/db/schema';
import {db} from '../src/lib/db.js';
import {humanTaskGet, humanTaskCreate, humanTaskUpdate, humanTaskTransition, humanTaskQuery} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {humanPlatformContext} from '../src/lib/mcp-tools/human/domains/knowledge.js';
import {humanFetch} from '../src/lib/mcp-tools/human/domains/search.js';

const ctx = {org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['read:tasks', 'write:tasks']};
const reader = {...ctx, scopes: [...ctx.scopes, 'read:messages']};

test('detail and fetch project only currently readable sources in one statement', async t => {
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    statements.push(q.text);
    return {rows: []};
  });
  for (const viewer of [ctx, reader]) {
    for (const call of [() => humanTaskGet({task_id: 'task'}, viewer), () => humanFetch({id: 'task:task'}, viewer)]) {
      statements.length = 0;
      await call();
      assert.equal(statements.length, 1);
      const statement = statements[0]!;
      assert.match(statement, / AS source_message_id/i);
      if (viewer === ctx) assert.doesNotMatch(statement, /t\.source_message_id/);
      else {
        assert.match(statement, /"messages"."id" = t\.source_message_id/);
        assert.match(statement, /"messages"."is_deleted" = /);
        assert.match(statement, /"messages"."space_id"/);
        assert.match(statement, /live_reader\.is_active/);
      }
    }
  }
});

for (const kind of ['update', 'transition'] as const) {
  test(kind + ' locks the prior task and writes activity in the same transaction', async t => {
    const order: string[] = [];
    let active = false;
    t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
      active = true;
      try { return await fn(db); }
      finally { active = false; }
    });
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      const sql = q.text.trim();
      if (sql.includes('client_id')) return {rows: []};
      const row: Record<string, unknown> = {id: 'task', source_message_id: 'private', status: 'todo', title: 'Old'};
      if (sql.startsWith('insert into "task_activity"')) {
        order.push('history');
        assert.ok(active);
        return {rows: []};
      }
      if (sql.startsWith('update "tasks"')) {
        assert.ok(active);
        assert.match(sql, /live_reader\.is_active/);
        order.push('write');
        row.status = 'done';
      } else if (sql.includes('from "tasks"')) {
        assert.ok(active);
        assert.match(sql, /for update/i);
        assert.match(sql, /live_reader\.is_active/);
        order.push('lock');
      } else return {rows: []};
      return {rows: [Object.keys(getTableColumns(tasks)).map(k => row[k] ?? null)]};
    });
    const result = kind === 'update'
      ? await humanTaskUpdate({task_id: 'task', patch: {status: 'done'}}, ctx)
      : await humanTaskTransition({task_id: 'task', status: 'done'}, ctx);
    assert.deepEqual(order, ['lock', 'write', 'history']);
    assert.equal(JSON.parse(result.content[0]!.text).source_message_id, null);
  });
}

test('creation and compact query refuse unexpected errors without returning internal text', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: []};
    if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
    if (q.text.includes('from "projects"')) return {rows: [['project', 'Project', 'PRJ']]};
    if (q.text.includes('from "users"')) return {rows: [['member', 'human', false]]};
    throw new Error('Private details');
  });
  t.mock.method(db, 'transaction', async () => { throw new Error('task_create: Private details'); });
  const input = {project_id: 'project', title: 'Parent'};
  for (const result of [await humanTaskCreate(input, ctx), await humanTaskQuery({}, ctx)]) {
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /Private|select |parameters/i);
  }
  const normalized = await humanTaskCreate({...input, subtasks: 'ignored' as never}, ctx);
  assert.equal(normalized.content[0]!.text, 'task_create: Could not create task');
  const invalid = await humanTaskCreate({...input, subtasks: [{title: ''}]}, ctx);
  assert.equal(invalid.content[0]!.text, 'task_create: subtask 1 requires a title');
  assert.equal((await humanTaskQuery({statuses: ['invalid']}, ctx)).content[0]!.text, 'task_query failed: Invalid task status filter');
});

test('context packets cannot restore an unavailable wiki message reference', async t => {
  let visible = true;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('from "orgs"')) return {rows: [['org', 'Org', 'writer', 'Writer', null, 'member']]};
    if (q.text.includes('from "wiki_pages"')) return {rows: [['page','slug','Title','Summary','fact',1,'org',null,null,'origin']]};
    if (q.text.includes('from "messages"')) return {rows: visible ? [['origin']] : []};
    return {rows: []};
  });
  for (const allowed of [false, true, false]) {
    const scopes = ['read:workspace', 'read:wiki'];
    if (allowed || !visible) scopes.push('read:messages');
    const result = await humanPlatformContext({}, {...ctx, scopes});
    const packet = JSON.parse(result.content[0]!.text);
    assert.equal(packet.relevant_wiki_snippets[0].origin_message_id, allowed ? 'origin' : null);
    if (!allowed) assert.ok(!result.content[0]!.text.includes('"origin"'));
    if (allowed) visible = false;
  }
});

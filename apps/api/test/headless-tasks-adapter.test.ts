import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { DrizzleQueryError, getTableColumns } from 'drizzle-orm';
import { tasks } from '@deft/db/schema';
import { db, type DbTransaction } from '../src/lib/db.js';
import * as bundles from '../src/lib/task-bundle.js';
import * as bulk from '../src/lib/task-bulk-update.js';

const actor = { orgId: 'org', userId: 'actor' };
const input = { orgId: 'org', createdBy: 'actor', projectId: 'project', projectPrefix: 'OLD', title: 'Parent' };

function fixture(t: TestContext, legacy = false) {
  const state = { role: 'member', lockError: '', people: ['person'], active: true, project: true, source: true, assignee: true,
    hideOnRecheck: false, visible: ['a', 'b'], writes: [] as string[], statements: [] as string[] };
  const transaction = t.mock.method(db, 'transaction', (fn: (tx: typeof db) => Promise<unknown>) => {
    if (!legacy) assert.fail('Unexpected nested transaction');
    return fn(db);
  });
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    const sql = q.text.trim();
    state.statements.push(sql);
    if (/^(update|insert|delete)/i.test(sql)) state.writes.push(sql);
    if (sql.startsWith('UPDATE projects')) return {rows: [{task_counter: 2}]};
    if (sql.startsWith('insert into "tasks"')) {
      const number = state.writes.filter(s => s.startsWith('insert into "tasks"')).length;
      const row: Record<string, unknown> = {id: 'task' + number, number, project_id: 'project'};
      return {rows: [Object.keys(getTableColumns(tasks)).map(k => row[k] ?? null)]};
    }
    if (sql.startsWith('select')) {
      if (sql.includes('from "tasks"')) {
        if (state.hideOnRecheck && sql.includes('for share')) return {rows: []};
        if (!legacy) assert.match(sql, /"projects"."is_deleted"/);
        assert.match(sql, /"tasks"."is_deleted"/);
        return {rows: state.visible.map(id => [id, 'project', 'todo', id === 'b' ? 'p3' : 'p1', null, null, null, null])};
      }
      if (sql.includes('from "messages"')) {
        assert.match(sql, /space_members/);
        assert.match(sql, /for share/);
        return {rows: state.source ? [['source']] : []};
      }
      if (sql.includes('from "users"')) return {rows: state.assignee ? state.people.map(id => [id]) : []};
      if (sql.includes('from "projects"')) {
        if (legacy) return {rows: [['project', 'NOW', 'Garden']]};
        if (sql.startsWith('select "id", "prefix", "name"')) {
          assert.match(sql, /for no key update/);
          assert.match(sql, /"is_deleted"/);
          assert.match(sql, /connected_link/);
          return {rows: state.project ? [['project', 'NOW', 'Garden']] : []};
        }
        if (state.lockError) throw Object.assign(new Error('private target'), {code: state.lockError});
        if (state.hideOnRecheck) return {rows: []};
        return {rows: state.project ? [['project']] : []};
      }
      if (sql.includes('from "org_members"')) {
        assert.match(sql, /for share/);
        return {rows: state.active ? [[state.role]] : []};
      }
    }
    return {rows: []};
  });
  return {state, transaction, tx: db as unknown as DbTransaction};
}

test('a prepared task bundle checks live rights before reserving numbers', async t => {
  const {state, tx} = fixture(t);
  const save = await bundles.prepareHumanTaskBundle({...input, sourceMessageId: 'source',
    assigneeId: 'person', subtasks: [{title: 'Child'}]});
  for (const key of ['active', 'project', 'source', 'assignee'] as const) {
    state[key] = false;
    await assert.rejects(save(tx), /not found|not visible|membership|assignee/i);
    state[key] = true;
    assert.deepEqual(state.writes, []);
  }
  const result = await save(tx);
  assert.deepEqual(result.allTasks.map(task => task.identifier), ['NOW-1', 'NOW-2']);
  assert.equal(state.writes.filter(s => s.includes('task_activity')).length, 1);
});

test('bulk rejects inactive actors and missing unchanged targets before writing', async t => {
  const {state, tx} = fixture(t);
  const run = () => bulk.bulkUpdateHumanTasks(tx, {task_ids: ['a', 'b'], updates: {priority: 'p3'}}, actor);
  state.active = false;
  await assert.rejects(run(), bulk.BulkTaskUpdateError);
  state.active = true;
  state.visible = ['a'];
  await assert.rejects(run(), bulk.BulkTaskUpdateError);
  assert.deepEqual(state.writes, []);
  state.visible = ['a', 'b'];
  const {summary, afterCommit} = await run();
  assert.deepEqual(summary, {success: true, requested: 2, updated: 1, updated_ids: ['a'], fields: ['priority']});
  assert.equal(typeof afterCommit, 'function');
  assert.equal(state.writes.length, 2);
  assert.ok(state.statements.some(sql => sql.includes('for update') && sql.includes('order by')));
});

test('a complete no-op still checks every unique target on mutation and replay', async t => {
  const {state, tx} = fixture(t);
  state.visible = ['b'];
  const ids = ['b', 'b'];
  const {summary} = await bulk.bulkUpdateHumanTasks(tx, {task_ids: ids, updates: {priority: 'p3'}}, actor);
  assert.deepEqual(summary, {success: true, requested: 1, updated: 0, updated_ids: [], fields: []});
  assert.equal(await bulk.visibleHumanBulkTargets(tx, ids, actor), true);
  state.visible = [];
  assert.equal(await bulk.visibleHumanBulkTargets(tx, ids, actor), false);
  assert.deepEqual(state.writes, []);
});

test('a changed permission after the initial lock stops the entire batch', async t => {
  const {state, tx} = fixture(t);
  state.hideOnRecheck = true;
  await assert.rejects(bulk.bulkUpdateHumanTasks(tx, {
    task_ids: state.visible, updates: {priority: 'p3'},
  }, actor), bulk.BulkTaskUpdateError);
  assert.deepEqual(state.writes, []);
});

for (const size of [1, 20, 50]) {
  test('bulk uses bounded task reads at ' + size + ' targets', async t => {
    const {state, tx} = fixture(t);
    state.visible = Array.from({length: size}, (_, index) => 'task-' + index);
    const {summary} = await bulk.bulkUpdateHumanTasks(tx, {
      task_ids: state.visible, updates: {priority: 'p3'},
    }, actor);
    assert.equal(summary.updated, size);
    assert.equal(state.statements.length, 5);
    assert.equal(state.writes.length, 2);
    t.diagnostic(JSON.stringify({size, serviceStatements: state.statements.length}));
  });
}

test('existing callers still own their transactions and receive plain results', async t => {
  const {state, transaction} = fixture(t, true);
  const bundle = await bundles.createTaskBundle({...input, subtasks: [{title: 'Child'}]});
  assert.equal(bundle.parent.identifier, 'NOW-1');
  assert.equal(bundle.subtasks[0]?.identifier, 'NOW-2');
  assert.equal(bundle.reused, false);
  const result = await bulk.bulkUpdateTasks({task_ids: state.visible, updates: {priority: 'p3'}}, actor);
  assert.deepEqual(result, {success: true, requested: 2, updated: 1, updated_ids: ['a'], fields: ['priority']});
  assert.equal(transaction.mock.callCount(), 2);
});

test('simple member bundle uses five statements within the supplied transaction', async t => {
  const {state, tx} = fixture(t);
  const save = await bundles.prepareHumanTaskBundle(input);
  assert.equal(state.statements.length, 0);
  await save(tx);
  assert.equal(state.statements.length, 5);
  assert.equal(state.writes.length, 3);
});

test('guest creation protects the shared room and the live project path before numbering', async t => {
  const {state, tx} = fixture(t);
  state.role = 'guest';
  const save = await bundles.prepareHumanTaskBundle({...input, assigneeId:'person'});
  await save(tx);
  const people = state.statements.find(query => query.includes('from "users"'));
  assert.match(people ?? '', /FOR SHARE OF shared_space\s+FOR KEY SHARE OF viewer_membership, shared_person/);
  const project = state.statements.find(query => query.includes('FOR SHARE OF link, room'));
  assert.ok(project);
  assert.match(project, /FOR KEY SHARE OF membership/);
  assert.match(project, /COALESCE\("projects"\."lead_id" = \$\d+, false\)/);
  assert.match(project, /ORDER BY candidate\.id LIMIT 1\s*\), locked_task AS MATERIALIZED/);
  assert.match(project, /FOR SHARE OF named_task NOWAIT[\s\S]*FROM locked_task[\s\S]*co_assignee\.task_id = locked_task\.id[\s\S]*FOR SHARE OF co_assignee NOWAIT/);
  assert.doesNotMatch(project.split('ORDER BY candidate.id')[0]!, /FOR SHARE OF co_assignee/);
  assert.equal(state.statements.filter(query => query.includes('for no key update')).length, 1);
  assert.doesNotMatch(project, /task_watchers/);
  assert.ok(state.statements.indexOf(project) < state.statements.findIndex(query => query.startsWith('UPDATE projects')));
  assert.equal(state.statements.length, 7);
});

test('losing guest project access while waiting refuses creation before any write', async t => {
  const {state, tx} = fixture(t);
  state.role = 'guest';
  state.hideOnRecheck = true;
  const save = await bundles.prepareHumanTaskBundle(input);
  await assert.rejects(save(tx), /project not found/);
  assert.deepEqual(state.writes, []);
});

test('witness contention refuses before numbering without disclosing a target', async t => {
  const {state, tx} = fixture(t);
  state.role = 'guest';
  const save = await bundles.prepareHumanTaskBundle(input);
  // A lookalike SQLSTATE outside the transaction owner proves no rollback.
  for (const code of ['55P03', '40001']) {
    state.lockError = code;
    await assert.rejects(save(tx), error => {
      assert.ok(error instanceof DrizzleQueryError);
      assert.ok(error.cause instanceof Error && !(error.cause instanceof pg.DatabaseError));
      assert.deepEqual(error.cause, Object.assign(new Error('private target'), {code}));
      return true;
    });
    assert.ok(!state.statements.some(sql => sql.includes('UPDATE projects')));
  }
  assert.deepEqual(state.writes, []);
});

test('guest source and self assignment share a single batch with child assignees', async t => {
  const {state, tx} = fixture(t);
  state.role = 'guest';
  state.people = ['actor', 'person'];
  const save = await bundles.prepareHumanTaskBundle({...input, sourceMessageId:'source', assigneeId:'actor',
    subtasks:[{title:'Child', assignee_id:'person'}, {title:'Next', assignee_id:'actor'}]}, {exactAssigneeIds:true});
  const result = await save(tx);
  assert.equal(result.projectName, 'Garden');
  assert.equal(result.allTasks.length, 3);
  const reads = state.statements.filter(query => query.includes('from "users"'));
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, /"users"\."id" = \$\d+ OR EXISTS/);
  assert.match(state.statements.find(query => query.includes('from "messages"'))!, /FOR KEY SHARE/);
  assert.equal(state.statements.length, 10);
});

test('member assignment needs no shared room proof', async t => {
  const {state, tx} = fixture(t);
  await (await bundles.prepareHumanTaskBundle({...input, assigneeId:'person'}))(tx);
  assert.equal(state.statements.length, 6);
  assert.doesNotMatch(state.statements.join(' '), /viewer_membership/);
});

test('transactional guest bulk assignment protects both membership keys', async t => {
  const {state, tx} = fixture(t);
  state.role = 'guest';
  await bulk.bulkUpdateHumanTasks(tx, {task_ids:['a','b'], updates:{assignee_id:'person'}}, actor);
  assert.match(state.statements.find(query => query.includes('from "users"'))!, /ORDER BY shared_space.id LIMIT 1 FOR SHARE OF viewer_membership, shared_space, shared_person/);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('board reads creators with visible tasks and keeps labels and subtask counts', { skip: !safeTestDatabaseUrl() }, async (t) => {
  const fx = await setupDrivesFixture('board-read', { routes: [{ path: '/api/projects', app: projectRoutes }] });
  const { client, orgId, people: { member, member2, guest } } = fx;
  const project = randomUUID();
  const parent = randomUUID();
  const label = randomUUID();
  t.after(async () => {
    await client.query('DELETE FROM task_labels WHERE label_id=$1', [label]);
    await client.query('DELETE FROM labels WHERE id=$1', [label]);
    await client.query('DELETE FROM tasks WHERE project_id=$1', [project]);
    await client.query('DELETE FROM project_spaces WHERE project_id=$1', [project]);
    await client.query('DELETE FROM projects WHERE id=$1', [project]);
    await fx.teardown();
  });
  await client.query("INSERT INTO projects(id, org_id, name, prefix) VALUES ($1,$2,'Board','BRD')",
    [project, orgId]);
  await client.query('INSERT INTO project_spaces(id,project_id,space_id) VALUES ($1,$2,$3)', [randomUUID(), project, fx.spaces.team]);
  await client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,status,parent_task_id,metadata,sort_order)
    VALUES ($1,$2,$3,1,'Visible',$4,$5,'todo',null,null,1),
           ($6,$2,$3,2,'Child',$4,null,'done',$1,null,2),
           ($7,$2,$3,3,'Private',$4,null,'todo',null,'{"visibility":"restricted"}',3)`,
  [parent, orgId, project, member2, member, randomUUID(), randomUUID()]);
  await client.query("INSERT INTO labels(id,org_id,name,color) VALUES ($1,$2,'Red','#ff0000')", [label, orgId]);
  await client.query('INSERT INTO task_labels(task_id,label_id) VALUES ($1,$2)', [parent, label]);
  const query = t.mock.method(pg.Client.prototype, 'query');
  const counts: number[] = [];
  const joins: number[] = [];
  for (const user of [guest, member, member2]) {
    query.mock.resetCalls();
    const response = await fx.request(user, 'GET', '/api/projects/' + project + '/tasks');
    assert.equal(response.status, 200);
    const rows = await response.json() as Record<string, unknown>[];
    assert.deepEqual(rows.map((row) => row.title), user === member2 ? ['Visible', 'Private'] : ['Visible']);
    assert.equal(rows[0]!.assignee_name, 'member');
    assert.equal(rows[0]!.creator_name, 'member2');
    assert.deepEqual(rows[0]!.labels, [{ id: label, name: 'Red', color: '#ff0000' }]);
    assert.deepEqual(rows[0]!.additional_assignees, []);
    assert.deepEqual([rows[0]!.subtask_count, rows[0]!.subtask_done_count], [1, 1]);
    const statements = query.mock.calls.filter((call) => call.this !== fx.client).map((call) => {
      const sql = call.arguments[0] as string | { text: string };
      return typeof sql === 'string' ? sql : sql.text;
    }).filter((sql) => !sql.startsWith('SET jit'));
    counts.push(statements.length);
    t.diagnostic('Board statements ' + statements.length);
    joins.push(statements.join(' ').match(/left join "users"/g)?.length ?? 0);
  }
  assert.deepEqual(counts, [6, 6, 6], 'project, tasks with both names, labels, blockers, additional assignees, subtask counts');
  assert.deepEqual(joins, [2, 2, 2], 'both names are optional');
});

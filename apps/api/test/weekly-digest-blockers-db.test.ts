/** The weekly digest counts each task that is stalled or overdue now, once. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

const { generateWeeklyDigest } = await import('../src/services/weekly-digest.js');
const { closeDb } = await import('../src/lib/db.js');
after(closeDb);

test('open blockers are the tasks still stalled or overdue, each once', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable database required');
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const [org, owner, project, open, done, moved] = Array.from({ length: 6 }, () => randomUUID());
  try {
    await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
    await c.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@digest.test','Digest owner')", [owner]);
    await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)", [randomUUID(), org, owner]);
    await c.query("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Digest','DG')", [project, org]);
    for (const [number, [id, status]] of [[open, 'todo'], [done, 'done'], [moved, 'todo']].entries()) {
      await c.query('INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,$4,$1,$5,$6)', [id, org, project, number + 1, status, owner]);
    }
    const nudge = (task: string, daysAgo: number) => c.query(
      "INSERT INTO agent_nudges(id,org_id,user_id,task_id,nudge_type,message,created_at) VALUES($1,$2,$3,$4,'overdue','late',now()-make_interval(days=>$5))",
      [randomUUID(), org, owner, task, daysAgo]);
    // Overdue for a week, one nudge a day; finished today; given a later day last week.
    for (let day = 0; day < 7; day += 1) await nudge(open!, day);
    await nudge(done!, 0);
    await nudge(moved!, 6);
    assert.match(await generateWeeklyDigest(owner!, org!), /^- 1 open blocker\(s\)$/m);
  } finally {
    await c.query('DELETE FROM agent_nudges WHERE org_id=$1', [org]);
    await c.query('DELETE FROM tasks WHERE org_id=$1', [org]);
    await c.query('DELETE FROM projects WHERE org_id=$1', [org]);
    await c.query('DELETE FROM org_members WHERE org_id=$1', [org]);
    await c.query('DELETE FROM orgs WHERE id=$1', [org]);
    await c.query('DELETE FROM users WHERE id=$1', [owner]);
    await c.end();
  }
});

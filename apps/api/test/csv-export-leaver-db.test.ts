/**
 * A CSV file of tasks or hours is for people of the workspace: who is taken out of it while the file is being made does
 * not get it, and it is not written down as exported. For the records of an app see module-csv-export-db.test.ts.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/csv-export-leaver-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { timeExportReads } from '../src/lib/task-time.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { timeRoutes } from '../src/routes/time.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { whileItWaits } from './fixtures/export-turns.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const [project, task] = [randomUUID(), randomUUID()];
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('export-leaver', { routes: [{ path: '/api/tasks', app: taskRoutes }, { path: '/api/time', app: timeRoutes }] });
  const { client, orgId, people: { member } } = fx;
  await client.query("INSERT INTO projects(id,org_id,name,prefix) VALUES ($1,$2,'Launch','LCH')", [project, orgId]);
  await client.query("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,status) VALUES ($1,$2,$3,1,'Plan',$4,$4,'todo')", [task, orgId, project, member]);
  await client.query("INSERT INTO task_time_entries(id,org_id,task_id,user_id,day,minutes) VALUES ($1,$2,$3,$4,'2026-12-01',30)", [randomUUID(), orgId, task, member]);
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM task_time_entries WHERE task_id = $1', [task]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [task]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [project]);
    await fx.teardown();
  }
  await closeDb();
});

const belongs = (yes: boolean) => fx.client.query('UPDATE org_members SET is_active = $3 WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.member, yes]);
const entries = async (action: string) => (await fx.client.query('SELECT 1 FROM audit_log WHERE org_id = $1 AND action = $2', [fx.orgId, action])).rowCount;
async function refused(response: Response, action: string) {
  // Read in any case: a download that nobody reads holds up the person's next export.
  const said = await response.text();
  assert.equal(response.status, 403);
  assert.equal(JSON.parse(said).code, 'ORG_MEMBERSHIP_INACTIVE');
  assert.equal(await entries(action), 0, 'not written down as exported');
}
async function given(response: Response, action: string) {
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Plan/);
  assert.equal(await entries(action), 1);
}

test('tasks: who is taken out of the workspace while their export waits gets no file', { skip }, async () => {
  const { people: { member } } = fx;
  const ask = () => fx.request(member, 'GET', `/api/tasks/table/export?project_id=${project}`);
  try {
    await refused(await whileItWaits(member, ask, () => belongs(false)), 'tasks.exported');
  } finally {
    await belongs(true);
  }
  await given(await whileItWaits(member, ask, async () => undefined), 'tasks.exported');
});

test('hours: who is taken out of the workspace while their file is written does not get it', { skip }, async (t) => {
  const { people: { member } } = fx;
  const ask = () => fx.request(member, 'GET', '/api/time/export?scope=mine&from=2026-12-01&to=2026-12-31');
  const read = timeExportReads.timeRows;
  const written = t.mock.method(timeExportReads, 'timeRows', async (...asked: Parameters<typeof read>) => {
    const rows = await read(...asked);
    await belongs(false);
    return rows;
  });
  try {
    await refused(await ask(), 'hours.exported');
    assert.equal(written.mock.callCount(), 1);
  } finally {
    written.mock.restore();
    await belongs(true);
  }
  await given(await ask(), 'hours.exported');
});

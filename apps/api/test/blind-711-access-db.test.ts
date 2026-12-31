/** Independent release-164 probes. Run this file alone through the API test runner. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { linkedDocumentRoutes } from '../src/routes/linked-documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() && 'Requires disposable test DB' };
const savedFlag = process.env.DEFT_PROJECT_DOCS_ENABLED;
let fx: DrivesFixture;
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const response = async (r: Response) => ({ status: r.status, body: await r.json() as any });
const request = async (who: string, method: string, path: string, payload?: unknown) =>
  response(await fx.request(who, method, path, payload));

async function target({ connected = false, restricted = false, org = fx.orgId } = {}) {
  const project = randomUUID();
  const task = randomUUID();
  await q("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Fictional Juniper project',$3)", [project, org, `B${project.slice(0, 7)}`]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,metadata) VALUES($1,$2,$3,1,'Fictional Juniper task',$4,$5::jsonb)",
    [task, org, project, org === fx.orgId ? fx.people.owner : fx.people.outsider, restricted ? '{"visibility":"restricted"}' : null]);
  if (connected) await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), project, fx.spaces.team]);
  return { project, task, projectPath: `/api/projects/${project}/documents`, taskPath: `/api/tasks/${task}/documents` };
}
async function seedLinks(t: Awaited<ReturnType<typeof target>>, doc: string) {
  for (const path of [t.projectPath, t.taskPath]) assert.equal((await request(fx.people.owner, 'POST', path, { document_id: doc })).status, 200);
  assert.equal((await request(fx.people.owner, 'POST', `/api/projects/${t.project}/drives`, { drive_id: fx.workspaceDriveId })).status, 200);
}
async function denied(who: string, t: Awaited<ReturnType<typeof target>>, doc: string, kinds = ['project', 'task']) {
  for (const kind of kinds) {
    const path = kind === 'project' ? t.projectPath : t.taskPath;
    const expected = { status: 404, body: { error: `${kind === 'project' ? 'Project' : 'Task'} not found`, code: 'NOT_FOUND' } };
    assert.deepEqual(await request(who, 'GET', path), expected, `GET ${kind}`);
    assert.deepEqual(await request(who, 'POST', path, { document_id: doc }), expected, `POST ${kind}`);
    assert.deepEqual(await request(who, 'DELETE', `${path}/${doc}`), expected, `DELETE ${kind}`);
    if (kind === 'project') {
      for (const method of ['POST', 'DELETE']) assert.deepEqual(await request(who, method,
        `/api/projects/${t.project}/drives${method === 'DELETE' ? `/${fx.workspaceDriveId}` : ''}`,
        method === 'POST' ? { drive_id: fx.workspaceDriveId } : undefined), expected, `${method} drive`);
    }
  }
}
async function page(who: string, path: string) {
  const r = await request(who, 'GET', path);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), path.includes('/projects/') ? ['linked', 'linked_drives', 'next_cursor'] : ['linked', 'next_cursor']);
  return r.body;
}
before(async () => {
  if (options.skip) return;
  process.env.DEFT_PROJECT_DOCS_ENABLED = 'true';
  fx = await setupDrivesFixture('blind-711', { routes: [{ path: '/api', app: linkedDocumentRoutes }] });
});
after(async () => {
  if (savedFlag === undefined) delete process.env.DEFT_PROJECT_DOCS_ENABLED;
  else process.env.DEFT_PROJECT_DOCS_ENABLED = savedFlag;
  if (fx) {
    await q('DELETE FROM tasks WHERE org_id=ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id=ANY($1::text[]))', [[fx.orgId, fx.otherOrgId]]);
    await q('DELETE FROM projects WHERE org_id=ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await fx.teardown();
  }
  await closeDb();
});

test('guest cannot enumerate or mutate disconnected project/task links even with a document share', options, async () => {
  const t = await target();
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await fx.share(doc, { user: fx.people.guest }, 'view');
  await seedLinks(t, doc);
  await denied(fx.people.guest, t, doc);
  assert.equal((await page(fx.people.owner, t.projectPath)).linked.length, 1);
  assert.equal((await page(fx.people.owner, t.taskPath)).linked.length, 1);
});

test('watching alone leaves restricted task links closed to both guests and members', options, async () => {
  const t = await target({ restricted: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await fx.share(doc, { user: fx.people.guest }, 'view');
  await seedLinks(t, doc);
  for (const user of [fx.people.member, fx.people.guest]) await q('INSERT INTO task_watchers(id,task_id,user_id) VALUES($1,$2,$3)', [randomUUID(), t.task, user]);
  await denied(fx.people.guest, t, doc);
  await denied(fx.people.member, t, doc, ['task']);
  await q('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [t.task, fx.people.member]);
  assert.equal((await page(fx.people.member, t.taskPath)).linked.length, 1);
  assert.equal((await request(fx.people.member, 'DELETE', `${t.taskPath}/${doc}`)).status, 200);
});

test('room membership reveals a project but not its restricted task to member or guest', options, async () => {
  const t = await target({ connected: true, restricted: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  for (const who of [fx.people.member, fx.people.guest]) {
    await page(who, t.projectPath);
    await denied(who, t, doc, ['task']);
  }
});

test('named guest sees a restricted task and its project; deleting that task removes the project bridge', options, async () => {
  const t = await target({ restricted: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await fx.share(doc, { user: fx.people.guest }, 'view');
  await seedLinks(t, doc);
  await q('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [t.task, fx.people.guest]);
  for (const path of [t.projectPath, t.taskPath]) assert.equal((await page(fx.people.guest, path)).linked.length, 1);
  await q('UPDATE tasks SET is_deleted=true WHERE id=$1', [t.task]);
  await denied(fx.people.guest, t, doc);
  await q('UPDATE tasks SET is_deleted=false WHERE id=$1', [t.task]);
  for (const path of [t.projectPath, t.taskPath]) assert.equal((await page(fx.people.guest, path)).linked.length, 1);
});

test('member demotion to guest revokes disconnected project and task link access immediately', options, async () => {
  const t = await target();
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  await fx.share(doc, { user: fx.people.member2 }, 'view');
  await page(fx.people.member2, t.taskPath);
  await q("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [fx.orgId, fx.people.member2]);
  try { await denied(fx.people.member2, t, doc); }
  finally { await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [fx.orgId, fx.people.member2]); }
});

test('losing a project room hides existing links; archived rooms still confer access', options, async () => {
  const t = await target({ connected: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  await q('UPDATE spaces SET is_archived=true WHERE id=$1', [fx.spaces.team]);
  try {
    await page(fx.people.guest, t.projectPath);
    await page(fx.people.guest, t.taskPath);
    await q('DELETE FROM project_spaces WHERE project_id=$1', [t.project]);
    await denied(fx.people.guest, t, doc);
  } finally { await q('UPDATE spaces SET is_archived=false WHERE id=$1', [fx.spaces.team]); }
});

test('archived projects retain link operations; project trash hides links and restoration preserves them', options, async () => {
  const t = await target({ connected: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  await q('UPDATE projects SET is_archived=true WHERE id=$1', [t.project]);
  for (const who of [fx.people.member, fx.people.guest]) await page(who, t.projectPath);
  assert.equal((await request(fx.people.member, 'POST', t.projectPath, { document_id: doc })).status, 200);
  await q('UPDATE projects SET is_deleted=true,deleted_at=now() WHERE id=$1', [t.project]);
  for (const who of [fx.people.owner, fx.people.member, fx.people.guest]) await denied(who, t, doc, ['project']);
  await q('UPDATE projects SET is_deleted=false,deleted_at=NULL WHERE id=$1', [t.project]);
  const restored = await page(fx.people.member, t.projectPath);
  assert.deepEqual(restored.linked.map((r: any) => r.id), [doc]);
  assert.deepEqual(restored.linked_drives.map((r: any) => r.id), [fx.workspaceDriveId]);
});

test('task trash blocks all link operations even for its creator; restoration preserves the link', options, async () => {
  const t = await target({ connected: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  await q('UPDATE tasks SET is_deleted=true WHERE id=$1', [t.task]);
  for (const who of [fx.people.owner, fx.people.member, fx.people.guest]) await denied(who, t, doc, ['task']);
  await q('UPDATE tasks SET is_deleted=false WHERE id=$1', [t.task]);
  assert.deepEqual((await page(fx.people.member, t.taskPath)).linked.map((r: any) => r.id), [doc]);
});

test('cross-org target and resource ids are indistinguishable from missing ids', options, async () => {
  const local = await target();
  const foreign = await target({ org: fx.otherOrgId });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(local, doc);
  await denied(fx.people.member, foreign, doc);
  await denied(fx.people.outsider, local, doc);
  const drive = randomUUID();
  const foreignDoc = randomUUID();
  await q("INSERT INTO drives(id,org_id,name,kind,default_role) VALUES($1,$2,'Fictional other drive','open','edit')", [drive, fx.otherOrgId]);
  await q("INSERT INTO documents(id,org_id,drive_id,title,content_json) VALUES($1,$2,$3,'Fictional other document','{}'::jsonb)", [foreignDoc, fx.otherOrgId, drive]);
  for (const path of [local.projectPath, local.taskPath]) {
    assert.deepEqual(await request(fx.people.member, 'POST', path, { document_id: foreignDoc }), await request(fx.people.member, 'POST', path, { document_id: randomUUID() }));
    assert.deepEqual(await request(fx.people.member, 'DELETE', `${path}/${foreignDoc}`), await request(fx.people.member, 'DELETE', `${path}/${randomUUID()}`));
  }
  const path = `/api/projects/${local.project}/drives`;
  assert.deepEqual(await request(fx.people.member, 'POST', path, { drive_id: drive }), await request(fx.people.member, 'POST', path, { drive_id: randomUUID() }));
  assert.deepEqual(await request(fx.people.member, 'DELETE', `${path}/${drive}`), await request(fx.people.member, 'DELETE', `${path}/${randomUUID()}`));
});

test('more than a page of hidden links creates no rows, count fields or continuation cursor', options, async () => {
  const t = await target({ connected: true });
  const drive = await fx.insertDrive({ kind: 'private', name: 'Fictional hidden collection' });
  await fx.addDriveMember(drive, { user: fx.people.member2 }, 'edit');
  for (let i = 0; i < 51; i++) {
    const doc = await fx.insertDocument({ driveId: drive, title: `Fictional hidden ${i}` });
    for (const path of [t.projectPath, t.taskPath]) assert.equal((await request(fx.people.member2, 'POST', path, { document_id: doc })).status, 200);
  }
  assert.equal((await request(fx.people.member2, 'POST', `/api/projects/${t.project}/drives`, { drive_id: drive })).status, 200);
  for (const path of [t.projectPath, t.taskPath]) {
    const visible = await page(fx.people.member2, path);
    assert.equal(visible.linked.length, 50);
    assert.ok(visible.next_cursor);
    assert.equal((await page(fx.people.member2, `${path}?cursor=${encodeURIComponent(visible.next_cursor)}`)).linked.length, 1);
    for (const who of [fx.people.member, fx.people.guest]) {
      const hidden = await page(who, path);
      assert.equal(hidden.linked.length, 0);
      assert.equal(hidden.next_cursor, null);
      if (hidden.linked_drives) assert.deepEqual(hidden.linked_drives, []);
    }
  }
  await q("DELETE FROM drive_members WHERE drive_id=$1", [drive]);
  for (const path of [t.projectPath, t.taskPath]) assert.equal((await page(fx.people.member2, path)).linked.length, 0);
});

test('flag off hides pre-existing links before cursor/body validation and leaves all link rows intact', options, async () => {
  const t = await target({ connected: true });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await seedLinks(t, doc);
  const snapshot = async () => (await q(`SELECT id FROM project_document_links WHERE project_id=$1 UNION ALL SELECT id FROM task_document_links WHERE task_id=$2 UNION ALL SELECT id FROM project_drive_links WHERE project_id=$1 ORDER BY id`, [t.project, t.task])).rows;
  const prior = await snapshot();
  process.env.DEFT_PROJECT_DOCS_ENABLED = 'false';
  try {
    const off = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    for (const who of [fx.people.owner, fx.people.guest, fx.people.outsider]) {
      for (const path of [t.projectPath, t.taskPath]) {
        assert.deepEqual(await request(who, 'GET', `${path}?cursor=broken`), off);
        assert.deepEqual(await response(await fx.requestRaw(who, 'POST', path, '{broken')), off);
        assert.deepEqual(await request(who, 'DELETE', `${path}/${doc}`), off);
      }
      const path = `/api/projects/${t.project}/drives`;
      assert.deepEqual(await request(who, 'POST', path, { drive_id: fx.workspaceDriveId }), off);
      assert.deepEqual(await request(who, 'DELETE', `${path}/${fx.workspaceDriveId}`), off);
    }
    assert.deepEqual((await request(fx.people.owner, 'GET', '/api/linked-documents/capabilities')).body, { enabled: false });
    assert.deepEqual(await snapshot(), prior);
  } finally { process.env.DEFT_PROJECT_DOCS_ENABLED = 'true'; }
});

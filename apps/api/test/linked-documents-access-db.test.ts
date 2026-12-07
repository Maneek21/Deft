/**
 * A project's Docs tab and a task's linked docs: how each kind of Drive
 * access shows through a link (routes/linked-documents.ts). Written by the
 * independent tester of review round 2; every case held.
 *
 * - Two identical link requests at once both succeed and leave one row.
 * - Access through a chat's drive membership, a frozen personal drive, a
 *   role downgrade and a drive in the trash each show, or stop showing, as
 *   Drive itself decides.
 * - The switch turned off after links exist serves nothing and keeps them.
 * - A link row can't be pointed at another workspace's document, drive,
 *   task or person by SQL.
 * - No cursor, malformed or forged, reveals a hidden document.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/linked-documents-access-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { linkedDocumentRoutes } from '../src/routes/linked-documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() && 'Requires disposable test DB' };
let fx: DrivesFixture;
const project = randomUUID();
const task = randomUUID();
const otherProject = randomUUID();
const otherTask = randomUUID();
const otherDrive = randomUUID();
const otherDoc = randomUUID();
const savedFlag = process.env.DEFT_PROJECT_DOCS_ENABLED;
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const reply = async (res: Response) => ({ status: res.status, body: await res.json() as any });
const paths = () => [`/api/projects/${project}/documents`, `/api/tasks/${task}/documents`];
async function page(person: string, path = paths()[0]!) {
  const res = await reply(await fx.request(person, 'GET', path));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}
async function link(person: string, doc: string) {
  for (const path of paths()) assert.equal((await fx.request(person, 'POST', path, { document_id: doc })).status, 200);
}

before(async () => {
  if (options.skip) return;
  process.env.DEFT_PROJECT_DOCS_ENABLED = 'true';
  fx = await setupDrivesFixture('linked-documents-access', { routes: [{ path: '/api', app: linkedDocumentRoutes }] });
  for (const [id, org, owner, taskId] of [[project, fx.orgId, fx.people.owner, task], [otherProject, fx.otherOrgId, fx.people.outsider, otherTask]]) {
    await q('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1,$2,$3,$4,$5)',
      [id, org, 'Test project', `T${id!.slice(0, 7)}`, org === fx.orgId ? fx.people.guest : owner]);
    await q("INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1,$2,$3,1,'Test task',$4)", [taskId, org, id, owner]);
  }
  await q("INSERT INTO drives (id, org_id, name, kind, default_role) VALUES ($1,$2,'Other','open','edit')", [otherDrive, fx.otherOrgId]);
  await q(`INSERT INTO documents (id, org_id, drive_id, title, content_json) VALUES ($1,$2,$3,'Other','{"type":"doc","content":[]}')`, [otherDoc, fx.otherOrgId, otherDrive]);
});
after(async () => {
  if (savedFlag === undefined) delete process.env.DEFT_PROJECT_DOCS_ENABLED;
  else process.env.DEFT_PROJECT_DOCS_ENABLED = savedFlag;
  if (fx) {
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await fx.teardown();
  }
  await closeDb();
});

test('simultaneous duplicate document and drive links both succeed with exactly one row', options, async () => {
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  for (const [path, payload, table, column, target, resource] of [
    [paths()[0]!, { document_id: doc }, 'project_document_links', 'project_id', project, doc],
    [paths()[1]!, { document_id: doc }, 'task_document_links', 'task_id', task, doc],
    [`/api/projects/${project}/drives`, { drive_id: fx.workspaceDriveId }, 'project_drive_links', 'project_id', project, fx.workspaceDriveId],
  ] as const) {
    const responses = await Promise.all(Array.from({ length: 2 }, () => fx.request(fx.people.member, 'POST', path, payload).then(reply)));
    assert.deepEqual(responses, [{ status: 200, body: { success: true } }, { status: 200, body: { success: true } }]);
    const resourceColumn = table === 'project_drive_links' ? 'drive_id' : 'document_id';
    assert.equal((await q(`SELECT count(*)::int AS n FROM ${table} WHERE ${column}=$1 AND ${resourceColumn}=$2`, [target, resource])).rows[0].n, 1);
  }
});

test('chat drive membership grants folder documents to guests and agents; removing it hides both link types', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private', name: 'Chat plans' });
  await fx.addDriveMember(drive, { space: fx.spaces.team }, 'comment');
  const folder = await fx.insertFolder({ driveId: drive });
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder, title: 'Chat-only plan' });
  await link(fx.people.guest, doc);
  assert.equal((await fx.request(fx.people.guest, 'POST', `/api/projects/${project}/drives`, { drive_id: drive })).status, 200);
  for (const person of [fx.people.guest, fx.people.agentUser]) {
    for (const path of paths()) {
      const row = (await page(person, path)).linked.find((r: any) => r.id === doc);
      assert.equal(row.role, 'comment');
      assert.deepEqual(row.home, { drive_name: 'Chat plans', folder_name: 'Folder' });
    }
    assert.ok((await page(person)).linked_drives.some((r: any) => r.id === drive && r.role === 'comment'));
  }
  await q("DELETE FROM drive_members WHERE drive_id=$1 AND principal_type='space'", [drive]);
  for (const person of [fx.people.guest, fx.people.agentUser]) {
    const response = await page(person);
    assert.ok(!JSON.stringify(response).includes(doc));
    assert.ok(!JSON.stringify(response).includes(drive));
    for (const path of paths()) {
      assert.deepEqual(await reply(await fx.request(person, 'DELETE', `${path}/${doc}`)),
        await reply(await fx.request(person, 'DELETE', `${path}/${randomUUID()}`)));
    }
  }
});

test('freezing a personal drive hides its link and caps an explicit document share to view', options, async () => {
  const drive = await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member2 });
  const doc = await fx.insertDocument({ driveId: drive });
  await fx.share(doc, { user: fx.people.guest }, 'edit');
  await link(fx.people.member2, doc);
  assert.equal((await fx.request(fx.people.member2, 'POST', `/api/projects/${project}/drives`, { drive_id: drive })).status, 200);
  await q('UPDATE drives SET frozen_at=now() WHERE id=$1', [drive]);
  for (const path of paths()) {
    assert.ok(!(await page(fx.people.member2, path)).linked.some((r: any) => r.id === doc));
    const row = (await page(fx.people.guest, path)).linked.find((r: any) => r.id === doc);
    assert.equal(row.role, 'view');
    assert.deepEqual(row.home, { drive_name: null, folder_name: null });
  }
  assert.ok(!(await page(fx.people.member2)).linked_drives.some((r: any) => r.id === drive));
  assert.equal((await fx.request(fx.people.member2, 'POST', `/api/projects/${project}/drives`, { drive_id: drive })).status, 404);
  assert.equal((await fx.request(fx.people.guest, 'DELETE', `${paths()[1]}/${doc}`)).status, 200, 'a view-only share still permits unlinking');
});

test('role downgrade and drive trash are reflected immediately in both lists', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'full');
  const doc = await fx.insertDocument({ driveId: drive });
  await link(fx.people.member, doc);
  assert.equal((await fx.request(fx.people.member, 'POST', `/api/projects/${project}/drives`, { drive_id: drive })).status, 200);
  await fx.addDriveMember(drive, { user: fx.people.member }, 'view');
  for (const path of paths()) assert.equal((await page(fx.people.member, path)).linked.find((r: any) => r.id === doc).role, 'view');
  assert.equal((await page(fx.people.member)).linked_drives.find((r: any) => r.id === drive).role, 'view');
  await q('UPDATE drives SET is_deleted=true WHERE id=$1', [drive]);
  for (const path of paths()) {
    assert.ok(!(await page(fx.people.member, path)).linked.some((r: any) => r.id === doc));
    assert.deepEqual(await reply(await fx.request(fx.people.member, 'POST', path, { document_id: doc })),
      await reply(await fx.request(fx.people.member, 'POST', path, { document_id: randomUUID() })));
  }
  assert.ok(!(await page(fx.people.member)).linked_drives.some((r: any) => r.id === drive));
});

test('turning the switch off after links exist serves nothing and preserves every link', options, async () => {
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await link(fx.people.member, doc);
  const tables = ['project_document_links', 'task_document_links', 'project_drive_links'];
  const snapshot = async () => Promise.all(tables.map(async table => (await q(`SELECT * FROM ${table} WHERE org_id=$1 ORDER BY id`, [fx.orgId])).rows));
  const prior = await snapshot();
  process.env.DEFT_PROJECT_DOCS_ENABLED = 'false';
  try {
    for (const path of paths()) {
      for (const [method, url, payload] of [['GET', path, undefined], ['POST', path, { document_id: doc }], ['DELETE', `${path}/${doc}`, undefined]] as const) {
        assert.deepEqual(await reply(await fx.request(fx.people.member, method, url, payload)), { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
      }
    }
    for (const [method, path, payload] of [['POST', `/api/projects/${project}/drives`, { drive_id: fx.workspaceDriveId }], ['DELETE', `/api/projects/${project}/drives/${fx.workspaceDriveId}`, undefined]] as const) {
      assert.deepEqual(await reply(await fx.request(fx.people.member, method, path, payload)), { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
    }
    assert.deepEqual(await snapshot(), prior);
  } finally { process.env.DEFT_PROJECT_DOCS_ENABLED = 'true'; }
});

test('single-column SQL updates cannot substitute another workspace resource or linker', options, async () => {
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await link(fx.people.member, doc);
  for (const [table, targetColumn, targetId, resourceColumn, resourceId, foreignResource] of [
    ['project_document_links', 'project_id', project, 'document_id', doc, otherDoc],
    ['task_document_links', 'task_id', task, 'document_id', doc, otherDoc],
    ['project_drive_links', 'project_id', project, 'drive_id', fx.workspaceDriveId, otherDrive],
  ] as const) {
    for (const [column, value] of [[resourceColumn, foreignResource], ['linked_by', fx.people.outsider], ...(table === 'task_document_links' ? [['task_id', otherTask], ['org_id', fx.otherOrgId]] : [])]) {
      await assert.rejects(q(`UPDATE ${table} SET ${column}=$3 WHERE ${targetColumn}=$1 AND ${resourceColumn}=$2`, [targetId, resourceId, value]),
        (err: any) => err.code === '23503', `${table}.${column}`);
    }
  }
});

test('malformed, oversized and forged hidden-link cursors never reveal a hidden document', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(drive, { user: fx.people.member2 }, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, title: 'Secret cursor plan' });
  await link(fx.people.member2, doc);
  for (const path of paths()) {
    for (const cursor of ['2026-02-30T00:00:00.000000|x', '2026-01-01T24:00:00.000000|x', 'x'.repeat(20000), "2026-01-01T00:00:00.000000|x' OR 1=1--", '']) {
      assert.deepEqual(await reply(await fx.request(fx.people.member, 'GET', `${path}?cursor=${encodeURIComponent(cursor)}`)),
        { status: 400, body: { error: 'Invalid cursor', code: 'VALIDATION_ERROR' } });
    }
    const table = path.includes('/tasks/') ? 'task_document_links' : 'project_document_links';
    const row = (await q(`SELECT to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS at, id FROM ${table} WHERE document_id=$1`, [doc])).rows[0];
    const response = await page(fx.people.member, `${path}?cursor=${encodeURIComponent(`${row.at}|${row.id}`)}`);
    assert.ok(!JSON.stringify(response).includes(doc));
    assert.ok(!JSON.stringify(response).includes('Secret cursor plan'));
  }
});

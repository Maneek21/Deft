/**
 * A project's Docs tab and a task's linked docs over HTTP
 * (routes/linked-documents.ts, lib/linked-documents.ts; upgrade
 * 0.3.0-preview.162).
 *
 * The rule throughout: a link is a pointer and never gives anyone access.
 * - A linked document is listed only to someone who can open it; one they
 *   can't open gives no row and is counted nowhere.
 * - A linked drive is listed only to someone who holds a role on it; a
 *   project can have several, so a hidden one takes no visible place.
 * - Linking and unlinking need a project or task the caller may change and
 *   a document they can open (a drive they hold a role on). A document or
 *   drive they can't see answers exactly as an id that names nothing.
 * - Guests follow the same rules, with nothing of their own.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/linked-documents-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { documentRoleFor, driveRoleFor } from '../src/lib/document-access.js';
import { LINKED_PAGE_SIZE } from '../src/lib/linked-documents.js';
import { projectDocsEnabled } from '../src/lib/project-docs-flag.js';
import { linkedDocumentRoutes } from '../src/routes/linked-documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture | undefined;

// The workspace's project (linked to the chat `team`, so the guest sees it and its unrestricted tasks),
// a task anyone there sees, a restricted task only the owner sees, and a project the guest can't see.
const project = randomUUID();
const hiddenProject = randomUUID();
const task = randomUUID();
const restrictedTask = randomUUID();
// The other workspace's project, task, drive and document.
const otherProject = randomUUID();
const otherTask = randomUUID();
const otherDrive = randomUUID();
const otherDocument = randomUUID();
// The private drive member2 can edit, a document in it, and one in it shared with the guest (view).
let privateDrive = '';
let openDocument = '';
let privateDocument = '';
let guestDocument = '';

const q = (text: string, values: unknown[] = []) => fx!.client.query(text, values);
const count = async (text: string, values: unknown[] = []) => Number((await q(text, values)).rows[0]!.n);

async function insertProject(id: string, orgId: string, prefix: string) {
  await q('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [id, orgId, `Project ${prefix}`, prefix]);
}

async function insertTask(id: string, orgId: string, projectId: string, number: number, createdBy: string, restricted = false) {
  await q('INSERT INTO tasks (id, org_id, project_id, number, title, created_by, metadata) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
    [id, orgId, projectId, number, `Task ${number}`, createdBy, restricted ? JSON.stringify({ visibility: 'restricted' }) : null]);
}

async function body(res: Response) {
  return { status: res.status, json: await res.json() as any };
}

/** The ids a person sees linked to a project or a task, in order. */
async function listed(userId: string, path: string): Promise<string[]> {
  const res = await body(await fx!.request(userId, 'GET', path));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.linked.map((row: { id: string }) => row.id);
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('linked-documents-http', { routes: [{ path: '/api', app: linkedDocumentRoutes }] });
  const { owner, outsider, member2, guest } = fx.people;
  const tag = fx.orgId.slice(0, 6).toUpperCase();
  await insertProject(project, fx.orgId, `LD${tag}`);
  await insertProject(hiddenProject, fx.orgId, `LH${tag}`);
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), project, fx.spaces.team]);
  await insertTask(task, fx.orgId, project, 1, owner);
  await insertTask(restrictedTask, fx.orgId, project, 2, owner, true);
  await insertProject(otherProject, fx.otherOrgId, `LO${tag}`);
  await insertTask(otherTask, fx.otherOrgId, otherProject, 1, outsider);
  await q("INSERT INTO drives (id, org_id, name, kind, default_role, created_by) VALUES ($1, $2, 'Other workspace', 'open', 'edit', $3)",
    [otherDrive, fx.otherOrgId, outsider]);
  await q(`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by) VALUES ($1, $2, $3, 'Other workspace plan', '{"type":"doc","content":[]}', $4)`,
    [otherDocument, fx.otherOrgId, otherDrive, outsider]);
  privateDrive = await fx.insertDrive({ kind: 'private', name: 'Leadership' });
  await fx.addDriveMember(privateDrive, { user: member2 }, 'edit');
  openDocument = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Launch plan' });
  privateDocument = await fx.insertDocument({ driveId: privateDrive, title: 'Salary review' });
  guestDocument = await fx.insertDocument({ driveId: privateDrive, title: 'Agency brief' });
  await fx.share(guestDocument, { user: guest }, 'view');
});

after(async () => {
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

test('the switch: on unless it is false or 0, in production too, and the capabilities answer follows it', { skip: !url && SKIP }, async () => {
  const saved = { flag: process.env.DEFT_PROJECT_DOCS_ENABLED, env: process.env.NODE_ENV };
  try {
    for (const env of ['production', 'test']) {
      process.env.NODE_ENV = env;
      delete process.env.DEFT_PROJECT_DOCS_ENABLED;
      assert.equal(projectDocsEnabled(), true, `unset (${env})`);
      for (const on of ['true', '1', ' TRUE ', '', '   ', 'yes', 'anything']) {
        process.env.DEFT_PROJECT_DOCS_ENABLED = on;
        assert.equal(projectDocsEnabled(), true, `${JSON.stringify(on)} (${env})`);
      }
      for (const off of ['false', '0', ' FALSE ', 'False', ' 0 ']) {
        process.env.DEFT_PROJECT_DOCS_ENABLED = off;
        assert.equal(projectDocsEnabled(), false, `${JSON.stringify(off)} (${env})`);
      }
    }
    process.env.NODE_ENV = 'test';
    process.env.DEFT_PROJECT_DOCS_ENABLED = 'false';
    // Off: every route but the capabilities answer is the same 404, before anything is read.
    const { member } = fx!.people;
    assert.deepEqual((await body(await fx!.request(member, 'GET', '/api/linked-documents/capabilities'))).json, { enabled: false });
    const off = { status: 404, json: { error: 'Not found', code: 'NOT_FOUND' } };
    for (const [method, path, payload] of [
      ['GET', `/api/tasks/${task}/documents`, undefined],
      ['POST', `/api/tasks/${task}/documents`, { document_id: openDocument }],
      ['DELETE', `/api/tasks/${task}/documents/${openDocument}`, undefined],
      ['GET', `/api/projects/${project}/documents`, undefined],
      ['POST', `/api/projects/${project}/documents`, { document_id: openDocument }],
      ['DELETE', `/api/projects/${project}/documents/${openDocument}`, undefined],
      ['POST', `/api/projects/${project}/drives`, { drive_id: fx!.workspaceDriveId }],
      ['DELETE', `/api/projects/${project}/drives/${fx!.workspaceDriveId}`, undefined],
    ] as const) {
      assert.deepEqual(await body(await fx!.request(member, method, path, payload)), off, `${method} ${path}`);
    }
    assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE org_id = $1', [fx!.orgId]), 0, 'nothing was linked while off');
    delete process.env.DEFT_PROJECT_DOCS_ENABLED;
    assert.deepEqual((await body(await fx!.request(member, 'GET', '/api/linked-documents/capabilities'))).json, { enabled: true });
  } finally {
    if (saved.flag === undefined) delete process.env.DEFT_PROJECT_DOCS_ENABLED; else process.env.DEFT_PROJECT_DOCS_ENABLED = saved.flag;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
  }
});

test('a task: a linked document shows only to those who can open it, with their own role and home', { skip: !url && SKIP }, async () => {
  const { owner, admin, member, member2, guest, agentUser } = fx!.people;
  const path = `/api/tasks/${task}/documents`;
  assert.deepEqual(await body(await fx!.request(member, 'POST', path, { document_id: openDocument })), { status: 200, json: { success: true } });
  assert.deepEqual(await body(await fx!.request(member2, 'POST', path, { document_id: privateDocument })), { status: 200, json: { success: true } });
  assert.deepEqual(await body(await fx!.request(member2, 'POST', path, { document_id: guestDocument })), { status: 200, json: { success: true } });

  // member2 can open all three; newest link first.
  const all = await body(await fx!.request(member2, 'GET', path));
  assert.deepEqual(all.json.linked.map((row: any) => [row.id, row.title, row.role, row.home.drive_name]), [
    [guestDocument, 'Agency brief', 'edit', 'Leadership'],
    [privateDocument, 'Salary review', 'edit', 'Leadership'],
    [openDocument, 'Launch plan', 'edit', 'Workspace'],
  ]);
  assert.equal(all.json.next_cursor, null);
  assert.deepEqual(Object.keys(all.json).sort(), ['linked', 'next_cursor'], 'a task has no linked drives, and no count of hidden links');
  assert.deepEqual(Object.keys(all.json.linked[0]).sort(), ['home', 'id', 'last_edited_at', 'last_edited_by', 'role', 'title'], 'no row says who linked it or when');

  // A member, the owner and an admin can't open the private drive: its documents give no row, and nothing counts them.
  assert.deepEqual(await listed(member, path), [openDocument]);
  for (const person of [owner, admin]) {
    const seen = await body(await fx!.request(person, 'GET', path));
    assert.deepEqual(seen.json, {
      linked: [{ id: openDocument, title: 'Launch plan', home: { drive_name: 'Workspace', folder_name: null }, role: 'full', last_edited_at: null, last_edited_by: null }],
      next_cursor: null,
    });
    assert.ok(!JSON.stringify(seen.json).includes('Salary') && !JSON.stringify(seen.json).includes(privateDocument));
  }
  // A guest gets nothing from an open drive; they see the one document shared with them, at their role, without its drive's name.
  const guestSeen = await body(await fx!.request(guest, 'GET', path));
  assert.deepEqual(guestSeen.json, {
    linked: [{ id: guestDocument, title: 'Agency brief', home: { drive_name: null, folder_name: null }, role: 'view', last_edited_at: null, last_edited_by: null }],
    next_cursor: null,
  });
  // An agent user gets nothing from an open drive either.
  assert.deepEqual(await listed(agentUser, path), []);
});

test('linking gives nobody access: roles, drive members and shares are as before', { skip: !url && SKIP }, async () => {
  const { member, guest, member2 } = fx!.people;
  const before = {
    members: await count('SELECT count(*) AS n FROM drive_members WHERE org_id = $1', [fx!.orgId]),
    shares: await count('SELECT count(*) AS n FROM document_shares WHERE org_id = $1', [fx!.orgId]),
  };
  assert.equal((await fx!.request(member2, 'POST', `/api/projects/${project}/documents`, { document_id: privateDocument })).status, 200);
  assert.equal((await fx!.request(member2, 'POST', `/api/projects/${project}/drives`, { drive_id: privateDrive })).status, 200);
  assert.equal(await documentRoleFor(member, fx!.orgId, privateDocument), null, 'a member of the project still can\'t open the document');
  assert.equal(await documentRoleFor(guest, fx!.orgId, privateDocument), null);
  assert.equal(await driveRoleFor(member, fx!.orgId, privateDrive), null, 'nor the drive');
  assert.equal(await driveRoleFor(guest, fx!.orgId, privateDrive), null);
  assert.equal(await count('SELECT count(*) AS n FROM drive_members WHERE org_id = $1', [fx!.orgId]), before.members);
  assert.equal(await count('SELECT count(*) AS n FROM document_shares WHERE org_id = $1', [fx!.orgId]), before.shares);
  assert.equal((await fx!.request(member2, 'DELETE', `/api/projects/${project}/documents/${privateDocument}`)).status, 200);
  assert.equal((await fx!.request(member2, 'DELETE', `/api/projects/${project}/drives/${privateDrive}`)).status, 200);
});

test('linking needs a document the caller can open: a hidden one answers as one that does not exist, linked or not', { skip: !url && SKIP }, async () => {
  const { member, guest, agentUser, member2 } = fx!.people;
  for (const path of [`/api/tasks/${task}/documents`, `/api/projects/${project}/documents`]) {
    const missing = await body(await fx!.request(member, 'POST', path, { document_id: randomUUID() }));
    assert.deepEqual(missing, { status: 404, json: { error: 'Document not found', code: 'NOT_FOUND' } });
    // privateDocument is already linked to the task (by member2), and not to the project: the answer is the same.
    assert.deepEqual(await body(await fx!.request(member, 'POST', path, { document_id: privateDocument })), missing, path);
    assert.deepEqual(await body(await fx!.request(guest, 'POST', path, { document_id: openDocument })), missing, 'a guest and a document in an open drive');
    assert.deepEqual(await body(await fx!.request(agentUser, 'POST', path, { document_id: openDocument })), missing, 'an agent user');
    assert.deepEqual(await body(await fx!.request(member, 'POST', path, { document_id: otherDocument })), missing, 'another workspace\'s document');
  }
  assert.equal(await count('SELECT count(*) AS n FROM project_document_links WHERE project_id = $1', [project]), 0);
  // A soft-deleted document can't be linked, and one already linked stops being listed.
  const deleted = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Old plan', deleted: true });
  assert.equal((await fx!.request(member, 'POST', `/api/tasks/${task}/documents`, { document_id: deleted })).status, 404);
  // The link's own row names who linked it; nothing else is written.
  const { rows } = await q('SELECT org_id, linked_by FROM task_document_links WHERE task_id = $1 AND document_id = $2', [task, privateDocument]);
  assert.deepEqual(rows, [{ org_id: fx!.orgId, linked_by: member2 }]);
  assert.equal(await count("SELECT count(*) AS n FROM task_activity WHERE task_id = $1", [task]), 0, 'linking writes no task activity');
});

test('linking twice changes nothing; a guest links what they can open', { skip: !url && SKIP }, async () => {
  const { member, guest } = fx!.people;
  const path = `/api/tasks/${task}/documents`;
  assert.equal((await fx!.request(member, 'POST', path, { document_id: openDocument })).status, 200);
  assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1 AND document_id = $2', [task, openDocument]), 1);
  // The guest sees the project (it is linked to their chat) and can open the document shared with them.
  assert.equal((await fx!.request(guest, 'POST', `/api/projects/${project}/documents`, { document_id: guestDocument })).status, 200);
  assert.deepEqual(await listed(guest, `/api/projects/${project}/documents`), [guestDocument]);
  assert.deepEqual(await listed(member, `/api/projects/${project}/documents`), [], 'the member can\'t open it, so sees no link');
  assert.equal((await fx!.request(guest, 'DELETE', `/api/projects/${project}/documents/${guestDocument}`)).status, 200);
});

test('a guest who sees a project only through a task that names them reads its links and changes none', { skip: !url && SKIP }, async () => {
  const { guest, owner } = fx!.people;
  const path = `/api/projects/${hiddenProject}`;
  const named = randomUUID();
  const drive = await fx!.insertDrive({ kind: 'private', name: 'Agency files' });
  await fx!.addDriveMember(drive, { user: guest }, 'edit');
  await insertTask(named, fx!.orgId, hiddenProject, 9, owner);
  await q('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [guest, named]);
  try {
    assert.deepEqual(await listed(guest, `${path}/documents`), []);
    const links = async () => [await count('SELECT count(*) AS n FROM project_document_links WHERE project_id = $1', [hiddenProject]),
      await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [hiddenProject])];
    assert.equal((await fx!.request(guest, 'POST', `${path}/documents`, { document_id: guestDocument })).status, 404);
    assert.equal((await fx!.request(guest, 'POST', `${path}/drives`, { drive_id: drive })).status, 404);
    assert.deepEqual(await links(), [0, 0]);

    await q('INSERT INTO project_document_links (id, org_id, project_id, document_id, linked_by) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx!.orgId, hiddenProject, guestDocument, owner]);
    await q('INSERT INTO project_drive_links (id, org_id, project_id, drive_id, linked_by) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx!.orgId, hiddenProject, drive, owner]);
    assert.deepEqual(await listed(guest, `${path}/documents`), [guestDocument]);
    assert.equal((await fx!.request(guest, 'DELETE', `${path}/documents/${guestDocument}`)).status, 404);
    assert.equal((await fx!.request(guest, 'DELETE', `${path}/drives/${drive}`)).status, 404);
    assert.deepEqual(await links(), [1, 1]);
  } finally {
    await q('DELETE FROM project_document_links WHERE project_id = $1', [hiddenProject]);
    await q('DELETE FROM project_drive_links WHERE project_id = $1', [hiddenProject]);
    await q('DELETE FROM tasks WHERE id = $1', [named]);
  }
});

test('unlinking needs a document the caller can open: a hidden link answers as no link, and stays', { skip: !url && SKIP }, async () => {
  const { member, member2, guest } = fx!.people;
  const path = `/api/tasks/${task}/documents`;
  const noLink = await body(await fx!.request(member, 'DELETE', `${path}/${randomUUID()}`));
  assert.deepEqual(noLink, { status: 404, json: { error: 'Link not found', code: 'NOT_FOUND' } });
  assert.deepEqual(await body(await fx!.request(member, 'DELETE', `${path}/${privateDocument}`)), noLink, 'linked, but hidden from the caller');
  assert.deepEqual(await body(await fx!.request(guest, 'DELETE', `${path}/${openDocument}`)), noLink, 'a guest and an open drive\'s document');
  assert.deepEqual(await body(await fx!.request(member, 'DELETE', `${path}/${guestDocument}`)), noLink);
  assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [task]), 3, 'all three links are still there');
  // A body that is not JSON is refused before anything changes.
  assert.equal((await fx!.requestRaw(member2, 'DELETE', `${path}/${privateDocument}`, '{nope')).status, 400);
  assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [task]), 3);
  assert.deepEqual(await body(await fx!.request(member2, 'DELETE', `${path}/${privateDocument}`)), { status: 200, json: { success: true } });
  assert.deepEqual(await listed(member2, path), [guestDocument, openDocument]);
  assert.deepEqual(await body(await fx!.request(member2, 'DELETE', `${path}/${privateDocument}`)), noLink, 'removing it again');
});

test('losing access hides a link at once, and getting it back shows it again', { skip: !url && SKIP }, async () => {
  const { guest, member2 } = fx!.people;
  const path = `/api/tasks/${task}/documents`;
  assert.deepEqual(await listed(guest, path), [guestDocument]);
  await q("DELETE FROM document_shares WHERE document_id = $1 AND principal_type = 'user' AND principal_id = $2", [guestDocument, guest]);
  assert.deepEqual(await listed(guest, path), []);
  await fx!.share(guestDocument, { user: guest }, 'view');
  assert.deepEqual(await listed(guest, path), [guestDocument]);
  // A document moved to the trash is listed to nobody.
  await q('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = $1', [guestDocument]);
  assert.deepEqual(await listed(member2, path), [openDocument]);
  await q('UPDATE documents SET is_deleted = false, deleted_at = NULL WHERE id = $1', [guestDocument]);
  assert.deepEqual(await listed(member2, path), [guestDocument, openDocument]);
});

test('a task or a project the caller may not see is a 404 on every route', { skip: !url && SKIP }, async () => {
  const { owner, member, guest, outsider } = fx!.people;
  const noTask = { status: 404, json: { error: 'Task not found', code: 'NOT_FOUND' } };
  const noProject = { status: 404, json: { error: 'Project not found', code: 'NOT_FOUND' } };
  // The owner created the restricted task; nobody else is named on it.
  assert.equal((await fx!.request(owner, 'POST', `/api/tasks/${restrictedTask}/documents`, { document_id: openDocument })).status, 200);
  for (const [person, id] of [[member, restrictedTask], [guest, restrictedTask], [outsider, task], [member, otherTask], [member, randomUUID()]] as const) {
    assert.deepEqual(await body(await fx!.request(person, 'GET', `/api/tasks/${id}/documents`)), noTask);
    assert.deepEqual(await body(await fx!.request(person, 'POST', `/api/tasks/${id}/documents`, { document_id: openDocument })), noTask);
    assert.deepEqual(await body(await fx!.request(person, 'DELETE', `/api/tasks/${id}/documents/${openDocument}`)), noTask);
  }
  assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [restrictedTask]), 1, 'the restricted task keeps its link');
  // The guest sees `project` through their chat, not `hiddenProject`.
  for (const [person, id] of [[guest, hiddenProject], [outsider, project], [member, otherProject], [member, randomUUID()]] as const) {
    assert.deepEqual(await body(await fx!.request(person, 'GET', `/api/projects/${id}/documents`)), noProject);
    assert.deepEqual(await body(await fx!.request(person, 'POST', `/api/projects/${id}/documents`, { document_id: guestDocument })), noProject);
    assert.deepEqual(await body(await fx!.request(person, 'DELETE', `/api/projects/${id}/documents/${guestDocument}`)), noProject);
    assert.deepEqual(await body(await fx!.request(person, 'POST', `/api/projects/${id}/drives`, { drive_id: fx!.workspaceDriveId })), noProject);
    assert.deepEqual(await body(await fx!.request(person, 'DELETE', `/api/projects/${id}/drives/${fx!.workspaceDriveId}`)), noProject);
  }
  // A project in the trash is gone for everyone, and a deleted task too.
  await q('UPDATE projects SET is_deleted = true, deleted_at = now() WHERE id = $1', [hiddenProject]);
  assert.deepEqual(await body(await fx!.request(member, 'GET', `/api/projects/${hiddenProject}/documents`)), noProject);
  await q('UPDATE projects SET is_deleted = false, deleted_at = NULL WHERE id = $1', [hiddenProject]);
  assert.equal((await fx!.request(member, 'GET', `/api/projects/${hiddenProject}/documents`)).status, 200);
  await q('UPDATE tasks SET is_deleted = true WHERE id = $1', [restrictedTask]);
  assert.deepEqual(await body(await fx!.request(owner, 'GET', `/api/tasks/${restrictedTask}/documents`)), noTask);
  await q('UPDATE tasks SET is_deleted = false WHERE id = $1', [restrictedTask]);
});

test('a project: several linked drives, each shown only to those who hold a role on it', { skip: !url && SKIP }, async () => {
  const { owner, member, member2, guest } = fx!.people;
  const path = `/api/projects/${project}`;
  const drives = async (person: string) => (await body(await fx!.request(person, 'GET', `${path}/documents`))).json.linked_drives;
  assert.deepEqual(await drives(member), []);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `${path}/drives`, { drive_id: fx!.workspaceDriveId })), { status: 200, json: { success: true } });
  assert.deepEqual(await body(await fx!.request(member2, 'POST', `${path}/drives`, { drive_id: privateDrive })), { status: 200, json: { success: true } });
  assert.equal((await fx!.request(member, 'POST', `${path}/drives`, { drive_id: fx!.workspaceDriveId })).status, 200, 'linking it again changes nothing');
  assert.equal(await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [project]), 2);

  const workspace = { id: fx!.workspaceDriveId, name: 'Workspace' };
  assert.deepEqual(await drives(member2), [{ ...workspace, role: 'edit' }, { id: privateDrive, name: 'Leadership', role: 'edit' }], 'oldest link first');
  assert.deepEqual(await drives(member), [{ ...workspace, role: 'edit' }], 'the private drive takes no place');
  assert.deepEqual(await drives(owner), [{ ...workspace, role: 'full' }]);
  assert.deepEqual(await drives(guest), [], 'a guest holds no role on an open drive');
  const seenByMember = JSON.stringify((await body(await fx!.request(member, 'GET', `${path}/documents`))).json);
  assert.ok(!seenByMember.includes('Leadership') && !seenByMember.includes(privateDrive));

  // A drive the caller holds no role on answers as one that doesn't exist, whether it is linked or not.
  const noDrive = await body(await fx!.request(member, 'POST', `${path}/drives`, { drive_id: randomUUID() }));
  assert.deepEqual(noDrive, { status: 404, json: { error: 'Drive not found', code: 'NOT_FOUND' } });
  assert.deepEqual(await body(await fx!.request(member, 'POST', `${path}/drives`, { drive_id: privateDrive })), noDrive);
  assert.deepEqual(await body(await fx!.request(guest, 'POST', `${path}/drives`, { drive_id: fx!.workspaceDriveId })), noDrive);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `${path}/drives`, { drive_id: otherDrive })), noDrive);
  const noLink = await body(await fx!.request(member, 'DELETE', `${path}/drives/${randomUUID()}`));
  assert.deepEqual(noLink, { status: 404, json: { error: 'Link not found', code: 'NOT_FOUND' } });
  assert.deepEqual(await body(await fx!.request(member, 'DELETE', `${path}/drives/${privateDrive}`)), noLink, 'linked, but hidden from the caller');
  assert.deepEqual(await body(await fx!.request(guest, 'DELETE', `${path}/drives/${fx!.workspaceDriveId}`)), noLink);
  assert.equal(await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [project]), 2);

  // The same drive can serve another project.
  assert.equal((await fx!.request(member, 'POST', `/api/projects/${hiddenProject}/drives`, { drive_id: fx!.workspaceDriveId })).status, 200);
  assert.deepEqual(await body(await fx!.request(member2, 'DELETE', `${path}/drives/${privateDrive}`)), { status: 200, json: { success: true } });
  assert.deepEqual(await drives(member2), [{ ...workspace, role: 'edit' }]);
  assert.equal(await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [hiddenProject]), 1);
});

test('a request that is not the expected JSON is a 400, and nothing is linked', { skip: !url && SKIP }, async () => {
  const { member } = fx!.people;
  const invalid = { status: 400, json: { error: 'Invalid input', code: 'VALIDATION_ERROR' } };
  const links = () => count('SELECT (SELECT count(*) FROM task_document_links WHERE org_id = $1) + (SELECT count(*) FROM project_drive_links WHERE org_id = $1) AS n', [fx!.orgId]);
  const before = await links();
  assert.deepEqual(await body(await fx!.requestRaw(member, 'POST', `/api/tasks/${task}/documents`, '{"document_id":')), invalid);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/tasks/${task}/documents`, {})), invalid);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/tasks/${task}/documents`, { document_id: openDocument, role: 'edit' })), invalid);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/tasks/${task}/documents`, { document_id: 7 })), invalid);
  assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/projects/${project}/drives`, { document_id: openDocument })), invalid);
  assert.deepEqual(await body(await fx!.request(member, 'GET', `/api/tasks/${task}/documents?cursor=nope`)),
    { status: 400, json: { error: 'Invalid cursor', code: 'VALIDATION_ERROR' } });
  assert.equal(await links(), before);
});

test('linked documents come 50 a page, and hidden ones take no place in a page', { skip: !url && SKIP }, async () => {
  const { owner, member, member2 } = fx!.people;
  const pagedTask = randomUUID();
  await insertTask(pagedTask, fx!.orgId, project, 3, owner);
  // 52 documents the member can open and 30 they can't, linked alternately, one second apart.
  const total = LINKED_PAGE_SIZE + 2;
  const visible: string[] = [];
  for (let i = 0; i < total + 30; i += 1) {
    const hidden = i % 2 === 1 && i < 60;
    const id = await fx!.insertDocument({ driveId: hidden ? privateDrive : fx!.workspaceDriveId, title: `Paged ${i}` });
    if (!hidden) visible.push(id);
    await q(`INSERT INTO task_document_links (id, org_id, task_id, document_id, linked_by, created_at)
      VALUES ($1, $2, $3, $4, $5, timestamp '2026-12-01 10:00:00' + make_interval(secs => $6))`, [randomUUID(), fx!.orgId, pagedTask, id, member2, i]);
  }
  assert.equal(visible.length, total);
  const first = await body(await fx!.request(member, 'GET', `/api/tasks/${pagedTask}/documents`));
  assert.equal(first.json.linked.length, LINKED_PAGE_SIZE);
  assert.match(first.json.next_cursor, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\|[0-9a-f-]{36}$/);
  const second = await body(await fx!.request(member, 'GET', `/api/tasks/${pagedTask}/documents?cursor=${encodeURIComponent(first.json.next_cursor)}`));
  assert.equal(second.json.next_cursor, null);
  assert.deepEqual([...first.json.linked, ...second.json.linked].map((row: any) => row.id), [...visible].reverse(), 'every openable document once, newest link first');
  // member2 can open all 82.
  const everything = await body(await fx!.request(member2, 'GET', `/api/tasks/${pagedTask}/documents`));
  assert.equal(everything.json.linked.length, LINKED_PAGE_SIZE);
  assert.ok(everything.json.next_cursor);
  await q('DELETE FROM tasks WHERE id = $1', [pagedTask]);
  assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [pagedTask]), 0, 'deleting the task removed its links');
});

test('deleting a document, a drive, a task or a project removes its links', { skip: !url && SKIP }, async () => {
  const { owner, member } = fx!.people;
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const goneProject = randomUUID();
  const goneTask = randomUUID();
  await insertProject(goneProject, fx!.orgId, `LG${tag}`);
  await insertTask(goneTask, fx!.orgId, goneProject, 1, owner);
  const drive = await fx!.insertDrive({ kind: 'open', name: 'Short-lived' });
  const document = await fx!.insertDocument({ driveId: drive, title: 'Short-lived' });
  const kept = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Kept' });
  for (const id of [document, kept]) {
    assert.equal((await fx!.request(member, 'POST', `/api/tasks/${goneTask}/documents`, { document_id: id })).status, 200);
    assert.equal((await fx!.request(member, 'POST', `/api/projects/${goneProject}/documents`, { document_id: id })).status, 200);
  }
  assert.equal((await fx!.request(member, 'POST', `/api/projects/${goneProject}/drives`, { drive_id: drive })).status, 200);
  assert.equal((await fx!.request(member, 'POST', `/api/projects/${goneProject}/drives`, { drive_id: fx!.workspaceDriveId })).status, 200);
  const links = async () => ({
    task: await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [goneTask]),
    project: await count('SELECT count(*) AS n FROM project_document_links WHERE project_id = $1', [goneProject]),
    drives: await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [goneProject]),
  });
  assert.deepEqual(await links(), { task: 2, project: 2, drives: 2 });
  await q('DELETE FROM documents WHERE id = $1', [document]);
  assert.deepEqual(await links(), { task: 1, project: 1, drives: 2 }, 'the document');
  await q('DELETE FROM drives WHERE id = $1', [drive]);
  assert.deepEqual(await links(), { task: 1, project: 1, drives: 1 }, 'the drive');
  await q('DELETE FROM tasks WHERE id = $1', [goneTask]);
  assert.deepEqual(await links(), { task: 0, project: 1, drives: 1 }, 'the task');
  await q('DELETE FROM projects WHERE id = $1', [goneProject]);
  assert.deepEqual(await links(), { task: 0, project: 0, drives: 0 }, 'the project');
  assert.equal(await count('SELECT count(*) AS n FROM documents WHERE id = $1', [kept]), 1, 'the document itself stays');
});

test('Sheets switched off: a linked spreadsheet is listed on no project or task and cannot be linked; switched on, it is listed', { skip: !url && SKIP }, async () => {
  const { owner, member } = fx!.people;
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const sheetProject = randomUUID();
  const sheetTask = randomUUID();
  const laterTask = randomUUID();
  const laterProject = randomUUID();
  await insertProject(sheetProject, fx!.orgId, `LS${tag}`);
  await insertProject(laterProject, fx!.orgId, `LT${tag}`);
  await insertTask(sheetTask, fx!.orgId, sheetProject, 1, owner);
  await insertTask(laterTask, fx!.orgId, sheetProject, 2, owner);
  const sheet = randomUUID();
  await q(`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by, kind)
    VALUES ($1, $2, $3, 'Budget sheet', '{"type":"doc","content":[]}', $4, 'spreadsheet')`, [sheet, fx!.orgId, fx!.workspaceDriveId, owner]);
  const doc = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Budget notes' });
  const projectPath = `/api/projects/${sheetProject}/documents`;
  const taskPath = `/api/tasks/${sheetTask}/documents`;
  const saved = process.env.DEFT_SHEETS_ENABLED;
  try {
    process.env.DEFT_SHEETS_ENABLED = 'true';
    for (const path of [projectPath, taskPath]) {
      for (const id of [doc, sheet]) {
        assert.deepEqual(await body(await fx!.request(member, 'POST', path, { document_id: id })), { status: 200, json: { success: true } }, `${path} ${id}`);
      }
      assert.deepEqual(await listed(member, path), [sheet, doc], `on: ${path}`);
    }

    process.env.DEFT_SHEETS_ENABLED = 'false';
    // Listed nowhere: the document beside it still is.
    for (const person of [member, owner]) {
      assert.deepEqual(await listed(person, projectPath), [doc], 'off: the project');
      assert.deepEqual(await listed(person, taskPath), [doc], 'off: the task');
    }
    // Linking it is refused with the same 404 Sheets gives on /api/documents/:id, and the same as an id that names nothing.
    const notFound = { status: 404, json: { error: 'Document not found', code: 'NOT_FOUND' } };
    const before = await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [laterTask]);
    assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/tasks/${laterTask}/documents`, { document_id: sheet })), notFound);
    assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/tasks/${laterTask}/documents`, { document_id: randomUUID() })), notFound);
    assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [laterTask]), before, 'nothing was linked');
    assert.deepEqual(await body(await fx!.request(member, 'POST', `/api/projects/${laterProject}/documents`, { document_id: sheet })), notFound);
    assert.equal(await count('SELECT count(*) AS n FROM project_document_links WHERE project_id = $1', [laterProject]), 0, 'nothing was linked to the project');
    // Unlinking it answers as for a link that doesn't exist, and keeps the link.
    const noLink = { status: 404, json: { error: 'Link not found', code: 'NOT_FOUND' } };
    assert.deepEqual(await body(await fx!.request(member, 'DELETE', `${taskPath}/${sheet}`)), noLink);
    assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1 AND document_id = $2', [sheetTask, sheet]), 1);
    assert.deepEqual(await body(await fx!.request(member, 'DELETE', `${projectPath}/${sheet}`)), noLink);
    assert.equal(await count('SELECT count(*) AS n FROM project_document_links WHERE project_id = $1 AND document_id = $2', [sheetProject, sheet]), 1);

    // Switched back on, the kept links show again.
    process.env.DEFT_SHEETS_ENABLED = 'true';
    assert.deepEqual(await listed(member, projectPath), [sheet, doc], 'on again: the project');
    assert.deepEqual(await listed(member, taskPath), [sheet, doc], 'on again: the task');
  } finally {
    if (saved === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = saved;
  }
});

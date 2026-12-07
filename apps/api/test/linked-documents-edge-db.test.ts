/**
 * A project's Docs tab and a task's linked docs: the edges
 * (routes/linked-documents.ts, lib/linked-documents.ts).
 *
 * - Linking and unlinking need the target and the document at the same
 *   moment: a caller who loses the task while gaining the document, between
 *   the two, links nothing and unlinks nothing.
 * - A document reached through a chat share, links that share one
 *   timestamp, a restricted task that names the caller, and a member who is
 *   later deactivated.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/linked-documents-edge-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { linkedDocumentRoutes } from '../src/routes/linked-documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const options = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
let fx: DrivesFixture;
// A project the guest leads, with a restricted task that names the member.
const project = randomUUID();
const task = randomUUID();
// A project linked to the chat `team`, so the guest sees its unrestricted task through that chat alone.
const chatProject = randomUUID();
const chatTask = randomUUID();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const count = async (text: string, values: unknown[] = []) => Number((await q(text, values)).rows[0]!.n);
const savedFlag = process.env.DEFT_PROJECT_DOCS_ENABLED;

before(async () => {
  if (!url) return;
  process.env.DEFT_PROJECT_DOCS_ENABLED = 'true';
  fx = await setupDrivesFixture('linked-documents-edge', { routes: [{ path: '/api', app: linkedDocumentRoutes }] });
  await q('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [project, fx.orgId, 'Edge project', `E${project.slice(0, 7)}`, fx.people.guest]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, metadata) VALUES ($1, $2, $3, 1, 'Restricted', $4, $5::jsonb)`,
    [task, fx.orgId, project, fx.people.owner, JSON.stringify({ visibility: 'restricted', visible_user_ids: [fx.people.member] })]);
  await q('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [chatProject, fx.orgId, 'Chat project', `C${chatProject.slice(0, 7)}`]);
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), chatProject, fx.spaces.team]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Open', $4)`,
    [chatTask, fx.orgId, chatProject, fx.people.owner]);
});

after(async () => {
  if (savedFlag === undefined) delete process.env.DEFT_PROJECT_DOCS_ENABLED;
  else process.env.DEFT_PROJECT_DOCS_ENABLED = savedFlag;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

/**
 * Holds every statement that reads `documents` until `change` has committed:
 * the request starts while this connection holds the table, waits on it, and
 * goes on only after the change. So a write that checks the task first and
 * the document in a later statement sees the task before the change and the
 * document after it.
 */
async function whileRequestWaits(send: () => Promise<Response>, change: () => Promise<void>): Promise<Response> {
  await q('BEGIN');
  let pending: Promise<Response>;
  try {
    await q('LOCK TABLE documents IN ACCESS EXCLUSIVE MODE');
    pending = send();
    let waiting = 0;
    for (let i = 0; i < 100 && waiting === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = await count(`SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE c.relname = 'documents' AND NOT l.granted`);
    }
    assert.equal(waiting, 1, 'the request is waiting to read documents');
    await change();
    await q('COMMIT');
  } catch (error) {
    await q('ROLLBACK');
    throw error;
  }
  return pending;
}

test('linking needs the task and the document at one moment: losing the task while gaining the document links nothing', options, async () => {
  const { guest } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Race' });
  const doc = await fx.insertDocument({ driveId: drive, title: 'Gained later' });
  const path = `/api/tasks/${chatTask}/documents`;
  try {
    // Before: the guest sees the task (through the chat) and not the document.
    assert.equal((await fx.request(guest, 'GET', path)).status, 200);
    const res = await whileRequestWaits(() => fx.request(guest, 'POST', path, { document_id: doc }), async () => {
      await fx.removeSpaceMember(fx.spaces.team, guest);
      await fx.share(doc, { user: guest }, 'view');
    });
    // After: they can open the document and no longer see the task. At no moment did they have both.
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Task not found', code: 'NOT_FOUND' });
    assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1', [chatTask]), 0, 'nothing was linked');
  } finally {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), fx.spaces.team, guest]);
  }
});

test('unlinking needs the task and the document at one moment: losing the task while the request waits removes nothing', options, async () => {
  const { guest, member2 } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Race' });
  const doc = await fx.insertDocument({ driveId: drive, title: 'Shared with the guest' });
  await fx.share(doc, { user: guest }, 'view');
  await q('INSERT INTO task_document_links (id, org_id, task_id, document_id, linked_by) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), fx.orgId, chatTask, doc, member2]);
  const path = `/api/tasks/${chatTask}/documents`;
  try {
    const res = await whileRequestWaits(() => fx.request(guest, 'DELETE', `${path}/${doc}`), async () => {
      await fx.removeSpaceMember(fx.spaces.team, guest);
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Task not found', code: 'NOT_FOUND' });
    assert.equal(await count('SELECT count(*) AS n FROM task_document_links WHERE task_id = $1 AND document_id = $2', [chatTask, doc]), 1, 'the link is still there');
  } finally {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), fx.spaces.team, guest]);
    await q('DELETE FROM task_document_links WHERE task_id = $1', [chatTask]);
  }
});

test('a project drive link needs the project and the drive at one moment too', options, async () => {
  const { guest } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Gained later' });
  const path = `/api/projects/${chatProject}/drives`;
  try {
    // `drives` is read by the same statement as the project, so holding `documents` does not hold it: hold `drives`.
    await q('BEGIN');
    await q('LOCK TABLE drives IN ACCESS EXCLUSIVE MODE');
    const pending = fx.request(guest, 'POST', path, { drive_id: drive });
    let waiting = 0;
    for (let i = 0; i < 100 && waiting === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = await count(`SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'drives' AND NOT l.granted`);
    }
    assert.equal(waiting, 1, 'the request is waiting to read drives');
    await fx.removeSpaceMember(fx.spaces.team, guest);
    await fx.addDriveMember(drive, { user: guest }, 'view');
    await q('COMMIT');
    const res = await pending;
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Project not found', code: 'NOT_FOUND' });
    assert.equal(await count('SELECT count(*) AS n FROM project_drive_links WHERE project_id = $1', [chatProject]), 0, 'nothing was linked');
  } catch (error) {
    await q('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), fx.spaces.team, guest]);
  }
});

test('a document reached through a chat share: listed without its private home, and gone with the chat', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private', name: 'Hidden home name' });
  const folder = await fx.insertFolder({ driveId: drive });
  const parent = await fx.insertDocument({ driveId: drive, folderId: folder });
  const doc = await fx.insertDocument({ driveId: drive, parentDocumentId: parent, title: 'Shared subpage' });
  await fx.share(doc, { space: fx.spaces.team }, 'comment');
  const path = `/api/projects/${project}/documents`;
  assert.equal((await fx.request(fx.people.guest, 'POST', path, { document_id: doc })).status, 200);
  const response = await fx.request(fx.people.guest, 'GET', path);
  assert.equal(response.status, 200);
  const page = await response.json() as any;
  assert.deepEqual(page.linked.find((row: any) => row.id === doc),
    { id: doc, title: 'Shared subpage', home: { drive_name: null, folder_name: null }, role: 'comment', last_edited_at: null, last_edited_by: null });
  assert.deepEqual(page.linked_drives, []);
  await fx.removeSpaceMember(fx.spaces.team, fx.people.guest);
  try {
    const hidden = await (await fx.request(fx.people.guest, 'GET', path)).json();
    assert.ok(!JSON.stringify(hidden).includes(doc));
    assert.equal((await fx.request(fx.people.guest, 'DELETE', `${path}/${doc}`)).status, 404);
  } finally {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, fx.people.guest]);
  }
});

test('links that share one timestamp page without a gap or a repeat', options, async () => {
  const paged = randomUUID();
  await q('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [paged, fx.orgId, 'Pagination', `P${paged.slice(0, 7)}`]);
  try {
    const expected = new Set<string>();
    for (let i = 0; i < 53; i += 1) {
      const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
      expected.add(doc);
      await q(`INSERT INTO project_document_links (id, org_id, project_id, document_id, created_at) VALUES ($1, $2, $3, $4, timestamp '2026-12-01 10:00:00.123456')`,
        [randomUUID(), fx.orgId, paged, doc]);
    }
    const path = `/api/projects/${paged}/documents`;
    const first = await (await fx.request(fx.people.member, 'GET', path)).json() as any;
    assert.equal(first.linked.length, 50);
    const second = await (await fx.request(fx.people.member, 'GET', `${path}?cursor=${encodeURIComponent(first.next_cursor)}`)).json() as any;
    const ids = [...first.linked, ...second.linked].map((row: any) => row.id);
    assert.equal(ids.length, 53);
    assert.deepEqual(new Set(ids), expected);
    assert.equal(second.next_cursor, null);
  } finally {
    await q('DELETE FROM projects WHERE id = $1', [paged]);
  }
});

test('someone named on a restricted task links and removes a document there, with no task activity', options, async () => {
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const path = `/api/tasks/${task}/documents`;
  assert.equal((await fx.request(fx.people.member, 'POST', path, { document_id: doc })).status, 200);
  const page = await (await fx.request(fx.people.member, 'GET', path)).json() as any;
  assert.ok(page.linked.some((row: any) => row.id === doc));
  assert.equal((await fx.request(fx.people.member2, 'GET', path)).status, 404, 'not named on it');
  assert.equal((await fx.request(fx.people.member, 'DELETE', `${path}/${doc}`)).status, 200);
  assert.equal(await count('SELECT count(*) AS n FROM task_activity WHERE task_id = $1', [task]), 0);
});

// Removing a member deactivates their membership; the row stays. So a link they made still names
// a person of its workspace (the member check on linked_by, and the mixed-org audit, read the row).
test('a member who is later deactivated: their links stay, still naming a person of the workspace', options, async () => {
  const person = await fx.addPerson();
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  assert.equal((await fx.request(person, 'POST', `/api/projects/${chatProject}/documents`, { document_id: doc })).status, 200);
  assert.equal((await fx.request(person, 'POST', `/api/tasks/${chatTask}/documents`, { document_id: doc })).status, 200);
  assert.equal((await fx.request(person, 'POST', `/api/projects/${chatProject}/drives`, { drive_id: fx.workspaceDriveId })).status, 200);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, person]);
  for (const table of ['project_document_links', 'task_document_links', 'project_drive_links']) {
    const { rows } = await q(`SELECT l.linked_by, EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = l.org_id AND m.user_id = l.linked_by) AS member
      FROM ${table} l WHERE l.org_id = $1 AND l.linked_by = $2`, [fx.orgId, person]);
    assert.deepEqual(rows, [{ linked_by: person, member: true }], table);
  }
  // The links are still listed to the people who can open the document.
  const listed = await (await fx.request(fx.people.member, 'GET', `/api/tasks/${chatTask}/documents`)).json() as any;
  assert.ok(listed.linked.some((row: any) => row.id === doc));
});

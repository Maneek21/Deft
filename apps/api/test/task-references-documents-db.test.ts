/**
 * GET /api/tasks/:taskId/references (routes/cross-references.ts) for documents:
 * - a person who can open a linked document gets its title, icon, a preview
 *   and /d/<id>;
 * - a person who can't never sees its title: the row is left out;
 * - a guest who can see the task gets only the documents shared with them;
 * - a deleted document's row is left out.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-references-documents-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { crossReferenceRoutes } from '../src/routes/cross-references.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let projectId: string;
let taskId: string;
let open: string;
let secret: string;
let sharedWithGuest: string;
let deleted: string;

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-refs-docs', { routes: [{ path: '/api', app: crossReferenceRoutes }] });
  const { member2, owner } = fx.people;
  projectId = randomUUID();
  taskId = randomUUID();
  const prefix = `TR${randomUUID().replace(/[^a-f]/g, '').slice(0, 4).toUpperCase()}`;
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, $5, 1)`,
    [projectId, fx.orgId, `Task refs ${prefix}`, prefix, owner]);
  // The guest is in the team space, so the guest sees this project's task.
  await fx.client.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)`, [randomUUID(), projectId, fx.spaces.team]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES ($1, $2, $3, 1, 'Refs target', 'todo', 'p2', $4)`, [taskId, fx.orgId, projectId, owner]);

  const openDrive = await fx.insertDrive({ kind: 'open', name: 'Open' });
  const privateDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: member2, name: 'Private' });
  open = await fx.insertDocument({ driveId: openDrive, title: 'Open plan', json: doc('The open plan text') });
  secret = await fx.insertDocument({ driveId: privateDrive, title: 'Secret roadmap', json: doc('hidden text') });
  sharedWithGuest = await fx.insertDocument({ driveId: privateDrive, title: 'Shared with guest', json: doc('for the guest') });
  await fx.share(sharedWithGuest, { user: fx.people.guest }, 'view');
  deleted = await fx.insertDocument({ driveId: openDrive, title: 'Deleted plan', json: doc('gone'), deleted: true });
  await fx.client.query(`UPDATE documents SET icon = '📘' WHERE id = $1`, [open]);
  for (const id of [open, secret, sharedWithGuest, deleted]) {
    await fx.client.query(`INSERT INTO cross_references (id, org_id, source_type, source_id, target_type, target_id, created_by)
      VALUES ($1, $2, 'document', $3, 'task', $4, $5)`, [randomUUID(), fx.orgId, id, taskId, owner]);
  }
});

after(async () => {
  if (skip) return;
  if (fx) {
    await fx.client.query('DELETE FROM cross_references WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [taskId]);
    await fx.client.query('DELETE FROM project_spaces WHERE project_id = $1', [projectId]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await fx.teardown();
  }
  await closeDb();
});

async function references(userId: string): Promise<{ body: string; rows: any[] }> {
  const res = await fx.request(userId, 'GET', `/api/tasks/${taskId}/references`);
  const body = await res.text();
  assert.equal(res.status, 200, body);
  return { body, rows: JSON.parse(body).references };
}

test('a member who can open a document gets its title, icon, preview and /d/<id>', { skip }, async () => {
  const { rows } = await references(fx.people.member);
  const row = rows.find((r) => r.source_id === open);
  assert.equal(row.document_title, 'Open plan');
  assert.equal(row.document_icon, '📘');
  assert.equal(row.document_preview, 'The open plan text');
  assert.equal(row.url, `/d/${open}`);
});

test("a member who can't open a document never sees its title: the row is left out", { skip }, async () => {
  const { body, rows } = await references(fx.people.member);
  assert.equal(rows.some((r) => r.source_id === secret), false);
  assert.equal(body.includes('Secret roadmap'), false);
  assert.equal(body.includes('hidden text'), false);
  // The owner of that private document does see it.
  assert.equal((await references(fx.people.member2)).rows.some((r) => r.source_id === secret), true);
});

test('a guest who can see the task gets only the documents shared with them', { skip }, async () => {
  const { body, rows } = await references(fx.people.guest);
  assert.deepEqual(rows.map((r) => r.source_id), [sharedWithGuest]);
  assert.equal(rows[0].document_title, 'Shared with guest');
  assert.equal(body.includes('Open plan'), false);
  assert.equal(body.includes('Secret roadmap'), false);
});

test("a deleted document's row is left out", { skip }, async () => {
  for (const person of [fx.people.member, fx.people.member2, fx.people.owner]) {
    const { body, rows } = await references(person);
    assert.equal(rows.some((r) => r.source_id === deleted), false);
    assert.equal(body.includes('Deleted plan'), false);
  }
});

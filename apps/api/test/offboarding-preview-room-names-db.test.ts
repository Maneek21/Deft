/**
 * W1-MEMBERS-004 (release 162): the offboarding preview names only the rooms
 * and open tasks the viewing owner/admin can read; the rest are counts by
 * type. The hand-over (replacement for every open primary task, led project
 * and led team) still covers the hidden ones.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), leaver: randomUUID(), other: randomUUID(), replacement: randomUUID() };
const roleOf: Record<string, string> = {
  [people.owner]: 'owner', [people.admin]: 'admin', [people.leaver]: 'member', [people.other]: 'member', [people.replacement]: 'member',
};
const rooms = {
  publicRoom: randomUUID(), sharedPrivate: randomUUID(), sharedDm: randomUUID(),
  hiddenPrivate: randomUUID(), hiddenPrivate2: randomUUID(), hiddenDm: randomUUID(), hiddenGroupDm: randomUUID(), hiddenAgent: randomUUID(),
};
const project = randomUUID();
const taskIds = { open: randomUUID(), restricted: randomUUID(), done: randomUUID() };
const nameOf = (id: string) => `offboard-room-${id}`;
const titleOf = (id: string) => `offboard-task-${id}`;
let client: pg.Client | undefined;
let routes: Hono;

before(async () => {
  if (!url) return;
  assert.equal(process.env.DATABASE_URL, url);
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Offboarding names', $2)`, [org, `offboard-${org}`]);
  for (const id of Object.values(people)) {
    await client.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`, [id, `${id}@example.test`, `person-${id}`]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`, [randomUUID(), org, id, roleOf[id]]);
  }
  // Viewers (owner and admin) share the public room, one private room and one DM with the leaver.
  const viewerRooms = [rooms.publicRoom, rooms.sharedPrivate, rooms.sharedDm];
  const types: Record<string, string> = {
    [rooms.publicRoom]: 'public', [rooms.sharedPrivate]: 'private', [rooms.sharedDm]: 'dm',
    [rooms.hiddenPrivate]: 'private', [rooms.hiddenPrivate2]: 'private', [rooms.hiddenDm]: 'dm', [rooms.hiddenGroupDm]: 'group_dm', [rooms.hiddenAgent]: 'agent_conversation',
  };
  for (const [id, type] of Object.entries(types)) {
    await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)`, [id, org, nameOf(id), type, people.leaver]);
    const members = [people.leaver, people.other, ...(viewerRooms.includes(id) ? [people.owner, people.admin] : [])];
    for (const user of members) await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [randomUUID(), id, user]);
  }
  await client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Open project', $3, $4)`,
    [project, org, `P${project.slice(0, 6)}`.toUpperCase(), people.other]);
  const insertTask = (id: string, status: string, metadata: Record<string, unknown>, number: number) => client!.query(
    `INSERT INTO tasks (id, org_id, project_id, title, status, priority, assignee_id, created_by, number, metadata)
     VALUES ($1, $2, $3, $4, $5, 'p2', $6, $7, $8, $9)`,
    [id, org, project, titleOf(id), status, people.leaver, people.other, number, JSON.stringify(metadata)]);
  await insertTask(taskIds.open, 'todo', {}, 1);
  // A restricted task created by another member, assigned to the leaver: the viewers are not named on it.
  await insertTask(taskIds.restricted, 'in_progress', { visibility: 'restricted' }, 2);
  await insertTask(taskIds.done, 'done', {}, 3);
  const { memberRoutes } = await import('../src/routes/members.js');
  routes = memberRoutes;
});

after(async () => {
  if (!client) return;
  try {
    await client.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [org]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(people)]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  } finally {
    await client.end();
  }
});

async function preview(viewer: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: org, email: `${viewer}@example.test`, sid: 'offboard-test', role: roleOf[viewer] } as never);
    await next();
  });
  app.route('/api/members', routes);
  const response = await app.request(`/api/members/${people.leaver}/offboarding-preview`);
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

const hiddenRooms = [rooms.hiddenPrivate, rooms.hiddenPrivate2, rooms.hiddenDm, rooms.hiddenGroupDm, rooms.hiddenAgent];

for (const role of ['owner', 'admin'] as const) {
  const viewer = people[role];

  test(`${role}: preview names only the leaver's rooms the viewer can read and counts the rest by type`, { skip: !url }, async () => {
    const body = await preview(viewer);
    const listed = body.revoke_now.spaces.map((space: { id: string }) => space.id).sort();
    assert.deepEqual(listed, [rooms.publicRoom, rooms.sharedPrivate, rooms.sharedDm].sort());
    const text = JSON.stringify(body);
    for (const id of hiddenRooms) {
      assert.equal(text.includes(nameOf(id)), false, `no name of an unreadable room (${id})`);
      assert.equal(text.includes(id), false, `no id of an unreadable room (${id})`);
    }
    assert.deepEqual(body.revoke_now.hidden_spaces, { private: 2, dm: 1, group_dm: 1, agent_conversation: 1 });
    assert.equal(body.counts.spaces, 8, 'the total still counts every room access ends for');
    assert.equal(body.counts.hidden_spaces, 5);
  });

  test(`${role}: preview lists only open tasks the viewer can see and counts the rest`, { skip: !url }, async () => {
    const body = await preview(viewer);
    const listed = body.needs_reassignment.primary_open_tasks.map((task: { id: string }) => task.id);
    assert.deepEqual(listed, [taskIds.open]);
    assert.equal(JSON.stringify(body).includes(titleOf(taskIds.restricted)), false, 'no title of a hidden task');
    assert.equal(body.needs_reassignment.hidden_primary_open_tasks, 1);
    assert.equal(body.counts.primary_open_tasks, 2, 'the hand-over count covers every open primary task');
  });
}

async function removeMember(leaver: string, replacement: string | null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: people.owner, org_id: org, email: `${people.owner}@example.test`, sid: 'offboard-test', role: 'owner' } as never);
    await next();
  });
  app.route('/api/members', routes);
  return app.request(`/api/members/${leaver}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ replacement_user_id: replacement }),
  });
}

test('handoff moves hidden tasks and only channels the replacement already belongs to', { skip: !url }, async () => {
  const joined = [rooms.publicRoom, rooms.hiddenPrivate, rooms.sharedDm, rooms.hiddenGroupDm, rooms.hiddenAgent];
  for (const room of joined) {
    await client!.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, people.replacement]);
  }
  const response = await removeMember(people.leaver, people.replacement);
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.receipt.reassigned.primary_open_tasks, 2);
  assert.equal(JSON.stringify(body).includes(nameOf(rooms.hiddenPrivate)), false, 'the removal receipt names no unreadable room');
  const rows = await client!.query(`SELECT id, assignee_id FROM tasks WHERE id = ANY($1::text[])`, [[taskIds.open, taskIds.restricted]]);
  for (const row of rows.rows) assert.equal(row.assignee_id, people.replacement);
  const managed = await client!.query('SELECT id FROM spaces WHERE org_id = $1 AND created_by = $2', [org, people.replacement]);
  assert.deepEqual(managed.rows.map(r => r.id).sort(), [rooms.publicRoom, rooms.hiddenPrivate].sort());
  const memberships = await client!.query('SELECT space_id FROM space_members WHERE user_id = $1', [people.replacement]);
  assert.deepEqual(memberships.rows.map(r => r.space_id).sort(), joined.sort(), 'no automatic joins');
  assert.equal(JSON.stringify(body).includes(rooms.hiddenPrivate), false);
});

test('channel management has no fallback when the replacement is inactive, a guest or omitted', { skip: !url }, async () => {
  const id = randomUUID();
  await client!.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
    [id, org, nameOf(id), people.other]);
  for (const user of [people.other, people.admin, people.owner]) {
    await client!.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  const creator = async () => (await client!.query('SELECT created_by FROM spaces WHERE id = $1', [id])).rows[0].created_by;
  await client!.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, people.admin]);
  assert.equal((await removeMember(people.other, people.admin)).status, 400);
  assert.equal(await creator(), people.other);
  await client!.query("UPDATE org_members SET is_active = true, role = 'guest' WHERE org_id = $1 AND user_id = $2", [org, people.admin]);
  assert.equal((await removeMember(people.other, people.admin)).status, 200);
  assert.equal(await creator(), people.other);
  await client!.query('UPDATE spaces SET created_by = $2 WHERE id = $1', [id, people.admin]);
  assert.equal((await removeMember(people.admin, null)).status, 200);
  assert.equal(await creator(), people.admin);
});

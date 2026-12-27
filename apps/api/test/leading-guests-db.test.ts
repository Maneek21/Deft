/**
 * Guests who lead a project or a team, for owners and admins (Settings,
 * People): who they are and what they lead, and ending it.
 *
 * Real PostgreSQL via DEFT_TEST_DATABASE_URL, a disposable test database.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { memberRoutes } from '../src/routes/members.js';
import { projectRoutes } from '../src/routes/projects.js';
import { teamRoutes } from '../src/routes/teams.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('leading-guests', { routes: [
    { path: '/api/members', app: memberRoutes }, { path: '/api/projects', app: projectRoutes }, { path: '/api/teams', app: teamRoutes },
  ] });
});
after(async () => {
  try {
    if (fx) {
      const orgs = [fx.orgId, fx.otherOrgId];
      for (const table of ['oauth_audit_events', 'task_activity', 'tasks', 'projects', 'team_members', 'teams']) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
      await fx.teardown();
    }
  } finally {
    await closeDb();
  }
});

type Led = Array<{ id: string; name: string }>;
type Answer = { guests: Array<{ id: string; name: string; avatar_url: string | null; projects: Led; teams: Led }> };

async function project(name: string, leadId: string | null, set: { archived?: boolean; deleted?: boolean; org?: string } = {}) {
  const id = randomUUID();
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, set.org ?? fx.orgId, name, `P${id.slice(0, 6).toUpperCase()}`, leadId, Boolean(set.archived), Boolean(set.deleted)]);
  return id;
}
async function team(name: string, leadId: string | null, places: Array<[string, 'lead' | 'member']> = [], org = fx.orgId) {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO teams (id, org_id, name, handle, visibility, lead_user_id) VALUES ($1, $2, $3, $4, 'private', $5)`, [id, org, name, `t-${id.slice(0, 8)}`, leadId]);
  for (const [userId, role] of places) {
    await fx.client.query('INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), org, id, userId, role]);
  }
  return id;
}
const list = async (by = fx.people.owner) => {
  const res = await fx.request(by, 'GET', '/api/members/leading-guests');
  assert.equal(res.status, 200);
  return (await res.json() as Answer).guests;
};
/** What this person leads by the list, by name; undefined when they are not in it. */
const listed = async (id: string, by?: string) => {
  const found = (await list(by)).find((guest) => guest.id === id);
  return found && { projects: found.projects.map((one) => one.name), teams: found.teams.map((one) => one.name) };
};
const end = (id: string, by = fx.people.owner) => fx.request(by, 'POST', `/api/members/${id}/end-leads`, {});

test('an owner and an admin see every guest who leads something, with its names; nobody else does', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' }), byPlace = await fx.addPerson({ role: 'guest' });
  const plain = await fx.addPerson({ role: 'guest' }), member = await fx.addPerson(), left = await fx.addPerson({ role: 'guest' });
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [left]);
  const site = await project('Website', guest);
  await project('Harbour', guest, { archived: true });
  await project('Gone', guest, { deleted: true });
  await project('Theirs', member);
  await project('Before', left);
  await team('Print', guest, [[guest, 'lead'], [byPlace, 'lead'], [plain, 'member']]);
  await team('Letters', guest);

  for (const by of [fx.people.owner, fx.people.admin]) {
    assert.deepEqual(await listed(guest, by), { projects: ['Harbour', 'Website'], teams: ['Letters', 'Print'] });
    assert.deepEqual(await listed(byPlace, by), { projects: [], teams: ['Print'] });
    for (const id of [plain, member, left]) assert.equal(await listed(id, by), undefined);
  }
  const row = (await list()).find((one) => one.id === guest)!;
  assert.deepEqual(Object.keys(row).sort(), ['avatar_url', 'id', 'name', 'projects', 'teams']);
  assert.deepEqual(row.projects[1], { id: site, name: 'Website' });

  for (const by of [member, guest]) {
    assert.equal((await fx.request(by, 'GET', '/api/members/leading-guests')).status, 403);
    assert.equal((await end(byPlace, by)).status, 403);
  }
  assert.deepEqual(await listed(byPlace), { projects: [], teams: ['Print'] }, 'nothing has ended');
});

test('ending it takes every lead of that guest here, and leaves their tasks, their places and other leads', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' }), other = await fx.addPerson({ role: 'guest' });
  await fx.client.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'guest')`, [randomUUID(), fx.otherOrgId, guest]);
  const open = await project('Open', guest), closed = await project('Closed', guest, { deleted: true }), others = await project('Others', other);
  const elsewhere = await project('Elsewhere', guest, { org: fx.otherOrgId });
  const both = await team('Both', guest, [[guest, 'lead'], [other, 'lead']]);
  const task = randomUUID();
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, assignee_id) VALUES ($1, $2, $3, 1, 'A task', $4, 'todo', $5)`,
    [task, fx.orgId, open, fx.people.owner, guest]);

  assert.equal((await end(guest, fx.people.admin)).status, 200);
  assert.equal(await listed(guest), undefined);
  assert.deepEqual(await listed(other), { projects: ['Others'], teams: ['Both'] });
  const leads = Object.fromEntries((await fx.client.query('SELECT id, lead_id FROM projects WHERE id = ANY($1::text[])', [[open, closed, others, elsewhere]])).rows.map((row) => [row.id, row.lead_id]));
  assert.deepEqual(leads, { [open]: null, [closed]: null, [others]: other, [elsewhere]: guest });
  const places = Object.fromEntries((await fx.client.query('SELECT user_id, role FROM team_members WHERE team_id = $1', [both])).rows.map((row) => [row.user_id, row.role]));
  assert.deepEqual(places, { [guest]: 'member', [other]: 'lead' });
  assert.equal((await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [task])).rows[0].assignee_id, guest);
  assert.equal((await fx.request(guest, 'PATCH', `/api/teams/${both}`, { description: 'Mine' })).status, 403);
  assert.equal((await end(guest)).status, 200, 'once more changes nothing');
});

test('it is for guests only: a member, somebody who has left and somebody unknown keep what they lead', { skip }, async () => {
  const member = await fx.addPerson(), left = await fx.addPerson({ role: 'guest' });
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [left]);
  const theirs = await project('Theirs', member), before = await project('Before', left);
  for (const id of [member, left, randomUUID()]) {
    const res = await end(id);
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { code: string }).code, 'NOT_A_GUEST');
  }
  assert.deepEqual((await fx.client.query('SELECT lead_id FROM projects WHERE id = ANY($1::text[]) ORDER BY name', [[theirs, before]])).rows.map((row) => row.lead_id), [left, member]);
});

test('a guest who is named as lead on purpose is in the list from that moment', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' });
  const id = await project('On purpose', null);
  assert.equal(await listed(guest), undefined);
  assert.equal((await fx.request(fx.people.owner, 'PATCH', `/api/projects/${id}`, { lead_id: guest })).status, 200);
  assert.deepEqual(await listed(guest), { projects: ['On purpose'], teams: [] });
});

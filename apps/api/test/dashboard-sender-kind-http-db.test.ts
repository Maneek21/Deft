/**
 * Home draws an agent's direct message and an agent's task activity with the agent square. For that, GET
 * /api/dashboard says what the other one in a direct message is (`dm_kind`) and what the person behind an activity row
 * is (`user_kind`). Only the kind is added, beside names the answer already carries.
 *
 * Run: pnpm --filter @deft/api test test/dashboard-sender-kind-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { closeDb } = await import('../src/lib/db.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('dashkind', { routes: [{ path: '/api/dashboard', app: dashboardRoutes }] });
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [[fx.orgId, fx.otherOrgId]];
    for (const table of ['task_activity', 'messages', 'tasks', 'projects']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await fx.teardown();
  }
  await closeDb();
});

/** A chat of its own for the reader and `other`, with one message from `other` that the reader has not read. */
async function chat(type: 'dm' | 'public', other: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, `kind-${run}-${id.slice(0, 6)}`, type, other]);
  for (const user of [fx.people.member, other]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), fx.orgId, id, other, 'Ready when you are']);
  return id;
}

test('a direct message and a task activity say whether an agent is behind them', { skip }, async () => {
  const { member, member2, agentUser } = fx.people;
  const withAgent = await chat('dm', agentUser);
  const withPerson = await chat('dm', member2);
  const channel = await chat('public', agentUser);

  const project = randomUUID();
  const task = randomUUID();
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [project, fx.orgId, 'Kinds', `K${run.slice(0, 6).toUpperCase()}`, member]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES ($1, $2, $3, 1, 'Renew the lease', 'todo', 'p2', $4)`, [task, fx.orgId, project, member]);
  await fx.client.query('INSERT INTO task_activity (id, org_id, task_id, user_id, action) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), fx.orgId, task, agentUser, 'commented']);

  const response = await fx.request(member, 'GET', '/api/dashboard');
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as {
    unread_spaces: { space_id: string; dm_kind?: string }[];
    recent_activity: { task_id: string; user_kind?: string }[];
  };
  const space = (id: string) => body.unread_spaces.find((row) => row.space_id === id);
  assert.equal(space(withAgent)?.dm_kind, 'agent');
  assert.equal(space(withPerson)?.dm_kind, 'human');
  assert.ok(space(channel), 'the channel is unread too');
  assert.equal(space(channel)?.dm_kind, undefined, 'a channel has no one other');
  assert.equal(body.recent_activity.find((row) => row.task_id === task)?.user_kind, 'agent');
});

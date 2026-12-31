// Which rooms and calendar feeds can be put on a team (routes/teams.ts): whoever leads it names the rooms they can read
// and their own feeds, and anything else answers like something that is not there. Owners and admins name any of them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { teamRoutes } from '../src/routes/teams.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), team = randomUUID();
const P = { owner: randomUUID(), admin: randomUUID(), lead: randomUUID(), coLead: randomUUID() };
type Person = keyof typeof P;
const roles: Record<Person, string> = { owner: 'owner', admin: 'admin', lead: 'member', coLead: 'member' };
const R = { open: randomUUID(), theirs: randomUUID(), others: randomUUID(), archived: randomUUID() };
const F = { lead: randomUUID(), owner: randomUUID() };
const q = (text: string, values: unknown[]) => c.query(text, values);

before(async () => {
  if (skip) return;
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Team Links', $2)`, [org, `team-links-${run}`]);
  for (const person of Object.keys(P) as Person[]) {
    await q(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`, [P[person], `tl-${run}-${person}@test.local`, `tl ${person}`]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, P[person], roles[person]]);
  }
  for (const [room, type, archived] of [[R.open, 'public', false], [R.theirs, 'private', false], [R.others, 'private', false], [R.archived, 'private', true]] as const) {
    await q(`INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, $3, $4, $5, $6)`, [room, org, `tl ${room}`, type, archived, P.owner]);
  }
  for (const [room, person] of [[R.theirs, P.lead], [R.theirs, P.coLead], [R.archived, P.lead]]) {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, person]);
  }
  for (const person of ['lead', 'owner'] as const) {
    await q(`INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url, label) VALUES ($1, $2, $3, 'https://calendar.example.test/x.ics', 'x')`, [F[person], org, P[person]]);
  }
  await q(`INSERT INTO teams (id, org_id, name, handle, visibility, default_space_id, lead_user_id, created_by) VALUES ($1, $2, 'tl team', $3, 'org', $4, $5, $6)`,
    [team, org, `tl-${run}`, R.others, P.lead, P.owner]);
  await q(`INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'lead')`, [org, team, P.coLead]);
});

after(async () => {
  if (skip) return;
  for (const table of ['team_resources', 'team_members', 'teams', 'ics_subscriptions', 'audit_log']) await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch(() => {});
  await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [Object.values(R)]).catch(() => {});
  for (const table of ['spaces', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch(() => {});
  await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(P)]).catch(() => {});
  await c.query('DELETE FROM orgs WHERE id = $1', [org]).catch(() => {});
  await c.end();
  await closeDb();
});

async function call(person: Person, path: string, method = 'GET', body?: unknown) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: P[person], org_id: org, email: `tl-${run}-${person}@test.local`, sid: 's', role: roles[person] } as never);
    await next();
  });
  app.route('/api/teams', teamRoutes);
  const response = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const link = (person: Person, resource_type: string, resource_id: string) => call(person, `/api/teams/${team}/resources`, 'POST', { resource_type, resource_id });
const setRoom = (person: Person, default_space_id: string | null) => call(person, `/api/teams/${team}`, 'PATCH', { default_space_id });
const linked = async () => (await q('SELECT resource_id FROM team_resources WHERE team_id = $1', [team])).rows.map((row) => row.resource_id).sort();
const room = async () => (await q('SELECT default_space_id FROM teams WHERE id = $1', [team])).rows[0].default_space_id;
const unlinkAll = () => q('DELETE FROM team_resources WHERE team_id = $1', [team]);

for (const person of ['lead', 'coLead'] as const) {
  test(`links: a member who leads the team (${person}) names the rooms they can read`, { skip }, async () => {
    try {
      const unknown = await link(person, 'space', randomUUID());
      assert.deepEqual([unknown.status, unknown.body.code], [400, 'INVALID_RESOURCE']);
      assert.deepEqual(await link(person, 'space', R.others), unknown);
      assert.deepEqual(await linked(), []);
      for (const there of [R.open, R.theirs]) assert.equal((await link(person, 'space', there)).status, 201);
      assert.deepEqual(await linked(), [R.open, R.theirs].sort());
    } finally { await unlinkAll(); }
  });
}

test('links: an archived room they are in is still theirs to name', { skip }, async () => {
  try {
    assert.equal((await link('lead', 'space', R.archived)).status, 201);
    assert.equal((await link('coLead', 'space', R.archived)).status, 400);
  } finally { await unlinkAll(); }
});

test('links: a member who leads the team names their own calendar feeds', { skip }, async () => {
  try {
    const unknown = await link('lead', 'calendar_feed', randomUUID());
    assert.equal(unknown.status, 400);
    assert.deepEqual(await link('lead', 'calendar_feed', F.owner), unknown);
    assert.deepEqual(await linked(), []);
    assert.equal((await link('lead', 'calendar_feed', F.lead)).status, 201);
  } finally { await unlinkAll(); }
});

test('links: what an owner linked stays listed and can be taken out by whoever leads the team', { skip }, async () => {
  try {
    assert.equal((await link('owner', 'space', R.others)).status, 201);
    const page = await call('lead', `/api/teams/${team}`);
    assert.deepEqual(page.body.resources.map((one: any) => one.resource_id), [R.others]);
    assert.equal((await call('lead', `/api/teams/${team}/resources/space/${R.others}`, 'DELETE')).status, 200);
    assert.deepEqual(await linked(), []);
  } finally { await unlinkAll(); }
});

test('the team’s room: a member who leads it chooses one they can read and may keep the one it has', { skip }, async () => {
  try {
    const kept = await setRoom('lead', R.others);
    assert.deepEqual([kept.status, kept.body.default_space_id], [200, R.others]);
    assert.equal((await setRoom('lead', R.theirs)).status, 200);
    const unknown = await setRoom('lead', randomUUID());
    assert.deepEqual([unknown.status, unknown.body.code], [400, 'INVALID_RESOURCE']);
    assert.deepEqual(await setRoom('lead', R.others), unknown);
    assert.equal(await room(), R.theirs);
    assert.equal((await setRoom('lead', null)).status, 200);
    assert.equal(await room(), null);
  } finally { await q('UPDATE teams SET default_space_id = $2 WHERE id = $1', [team, R.others]); }
});

test('the team’s room: a save that keeps it leaves what somebody else chooses in the same moment', { skip }, async () => {
  const other = new pg.Client({ connectionString: url! });
  await other.connect();
  try {
    const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
    await other.query('BEGIN');
    await other.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [team]);
    const saving = call('lead', `/api/teams/${team}`, 'PATCH', { default_space_id: R.others, color: '#123456' });
    for (let tries = 0; ; tries++) {
      if ((await q('SELECT 1 FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
      assert.ok(tries < 200, 'the save waits for the team');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await other.query('UPDATE teams SET default_space_id = $2 WHERE id = $1', [team, R.open]);
    await other.query('COMMIT');
    const saved = await saving;
    assert.deepEqual([saved.status, saved.body.color, saved.body.default_space_id], [200, '#123456', R.open]);
    assert.equal(await room(), R.open);
  } finally {
    await other.query('ROLLBACK').catch(() => {});
    await other.end();
    await q('UPDATE teams SET default_space_id = $2 WHERE id = $1', [team, R.others]);
  }
});

for (const person of ['owner', 'admin'] as const) {
  test(`an ${person} names any room and any feed, in a new team too`, { skip }, async () => {
    try {
      for (const [type, there] of [['space', R.others], ['space', R.open], ['calendar_feed', F.lead], ['calendar_feed', F.owner]]) {
        assert.equal((await link(person, type, there)).status, 201, type);
      }
      assert.equal((await setRoom(person, R.theirs)).status, 200);
      assert.equal(await room(), R.theirs);
      const made = await call(person, '/api/teams', 'POST', { name: `tl new ${person}`, handle: `tl-${run}-${person}`, default_space_id: R.others });
      assert.deepEqual([made.status, made.body.default_space_id], [201, R.others]);
      assert.equal((await link(person, 'space', randomUUID())).status, 400);
    } finally {
      await unlinkAll();
      await q('UPDATE teams SET default_space_id = $2 WHERE id = $1', [team, R.others]);
    }
  });
}

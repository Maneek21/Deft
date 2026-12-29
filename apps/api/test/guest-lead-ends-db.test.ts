/**
 * Somebody who is made a guest leads nothing any more: their projects and teams
 * have no lead from that moment, in the same transaction. Tasks that name them
 * stay theirs, other people's leads stay, and an owner or admin can still name
 * a guest as lead afterwards. A member made an admin, and back, keeps the lead.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/guest-lead-ends-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { humanProjectCreate, humanProjectUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { memberRoutes } from '../src/routes/members.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { teamRoutes } from '../src/routes/teams.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture;

before(async () => {
  if (!url) return;
  // Up to seven requests stand still at once here; the app itself keeps four connections, and the rest would wait for one.
  db.$client.options.max = 10;
  fx = await setupDrivesFixture('guest-lead-ends', { routes: [
    { path: '/api/members', app: memberRoutes }, { path: '/api/projects', app: projectRoutes },
    { path: '/api/tasks', app: taskRoutes }, { path: '/api/teams', app: teamRoutes },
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

let numbers = 0;
async function project(leadId: string | null, set: { archived?: boolean; deleted?: boolean; org?: string } = {}) {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted, task_counter) VALUES ($1, $2, $3, $4, $5, $6, $7, 10)`,
    [id, set.org ?? fx.orgId, `Project ${numbers += 1}`, `P${id.slice(0, 6).toUpperCase()}`, leadId, Boolean(set.archived), Boolean(set.deleted)]);
  return id;
}
async function task(projectId: string, assigneeId: string | null) {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, assignee_id) VALUES ($1, $2, $3, $4, 'A task', $5, 'todo', $6)`,
    [id, fx.orgId, projectId, numbers += 1, fx.people.owner, assigneeId]);
  return id;
}
async function team(leadId: string | null, members: Array<[string, 'lead' | 'member']> = [], org = fx.orgId, name = 'Team') {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO teams (id, org_id, name, handle, visibility, lead_user_id) VALUES ($1, $2, $5, $3, 'private', $4)`, [id, org, `t-${id.slice(0, 8)}`, leadId, name]);
  for (const [userId, role] of members) {
    await fx.client.query('INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), org, id, userId, role]);
  }
  return id;
}
const leadOf = async (id: string) => (await fx.client.query('SELECT lead_id FROM projects WHERE id = $1', [id])).rows[0].lead_id as string | null;
const teamLeadOf = async (id: string) => (await fx.client.query('SELECT lead_user_id FROM teams WHERE id = $1', [id])).rows[0].lead_user_id as string | null;
const teamRoles = async (id: string) => Object.fromEntries((await fx.client.query('SELECT user_id, role FROM team_members WHERE team_id = $1', [id])).rows.map((row) => [row.user_id, row.role]));
const roleOf = async (id: string) => (await fx.client.query('SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2', [fx.orgId, id])).rows[0].role as string;
const makeRole = (id: string, role: string, by = fx.people.owner) => fx.request(by, 'PATCH', `/api/members/${id}`, { role });
const status = async (id: string, path: string) => (await fx.request(id, 'GET', path)).status;

test('a lead who is made a guest leads no project any more, and sees one only through what still names them', { skip }, async () => {
  const lead = await fx.addPerson(), other = await fx.addPerson();
  const quiet = await project(lead), named = await project(lead), kept = await project(other);
  const unseen = await task(quiet, null), theirs = await task(named, lead), beside = await task(named, null);
  assert.deepEqual([await status(lead, `/api/projects/${quiet}`), await status(lead, `/api/tasks/${unseen}`)], [200, 200]);

  assert.equal((await makeRole(lead, 'guest')).status, 200);
  assert.deepEqual([await leadOf(quiet), await leadOf(named), await leadOf(kept)], [null, null, other]);
  assert.deepEqual([await status(lead, `/api/projects/${quiet}`), await status(lead, `/api/tasks/${unseen}`)], [404, 404], 'nothing shows it to them now');
  assert.deepEqual([await status(lead, `/api/tasks/${theirs}`), await status(lead, `/api/tasks/${beside}`)], [200, 404], 'the task that names them stays theirs');
  assert.equal((await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [theirs])).rows[0].assignee_id, lead);
});

test('the lead of an archived or deleted project ends too, so that bringing it back brings no lead back', { skip }, async () => {
  const lead = await fx.addPerson({ role: 'admin' });
  const archived = await project(lead, { archived: true }), deleted = await project(lead, { deleted: true });
  assert.equal((await makeRole(lead, 'guest')).status, 200);
  assert.deepEqual([await leadOf(archived), await leadOf(deleted)], [null, null]);
});

test('a team lead who is made a guest stays in the team as a member and cannot change it', { skip }, async () => {
  const lead = await fx.addPerson(), second = await fx.addPerson();
  const both = await team(lead, [[lead, 'lead'], [second, 'lead']]);
  const byRole = await team(second, [[lead, 'lead'], [second, 'lead']]);
  const byName = await team(lead);
  assert.equal((await fx.request(lead, 'PATCH', `/api/teams/${byRole}`, { description: 'before' })).status, 200);

  assert.equal((await makeRole(lead, 'guest')).status, 200);
  assert.deepEqual([await teamLeadOf(both), await teamLeadOf(byRole), await teamLeadOf(byName)], [null, second, null]);
  for (const id of [both, byRole]) assert.deepEqual(await teamRoles(id), { [lead]: 'member', [second]: 'lead' });
  for (const id of [both, byRole]) assert.equal((await fx.request(lead, 'PATCH', `/api/teams/${id}`, { description: 'after' })).status, 403);
  assert.equal(await status(lead, `/api/teams/${byName}`), 404, 'only the lead showed them this one');
});

test('a lead in another workspace stays', { skip }, async () => {
  const lead = await fx.addPerson();
  const here = await project(lead), there = await project(lead, { org: fx.otherOrgId });
  const teamThere = await team(lead, [[lead, 'lead']], fx.otherOrgId);
  assert.equal((await makeRole(lead, 'guest')).status, 200);
  assert.deepEqual([await leadOf(here), await leadOf(there), await teamLeadOf(teamThere)], [null, lead, lead]);
  assert.deepEqual(await teamRoles(teamThere), { [lead]: 'lead' });
});

test('any other role change, and one that is refused, ends no lead', { skip }, async () => {
  const lead = await fx.addPerson(), ordinary = await fx.addPerson();
  const led = await project(lead), ledTeam = await team(lead, [[lead, 'lead']]);
  const still = async (why: string) => {
    assert.deepEqual([await leadOf(led), await teamLeadOf(ledTeam)], [lead, lead], why);
    assert.deepEqual(await teamRoles(ledTeam), { [lead]: 'lead' }, why);
  };
  assert.equal((await makeRole(lead, 'admin')).status, 200);
  await still('made an admin');
  assert.equal((await makeRole(lead, 'member')).status, 200);
  await still('made a member again');
  assert.equal((await makeRole(lead, 'guest', ordinary)).status, 403);
  assert.equal((await makeRole(lead, 'visitor')).status, 400);
  assert.equal(await roleOf(lead), 'member');
  await still('refused');
});

test('a change that fails later in the same step ends no lead', { skip }, async () => {
  const lead = await fx.addPerson();
  const led = await project(lead), ledTeam = await team(lead);
  await fx.client.query('BEGIN');
  try {
    // Somebody holds the team: the change has ended the project's lead, waits, then loses its connection.
    await fx.client.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [ledTeam]);
    const answer = makeRole(lead, 'guest');
    await waitForBlocked();
    await fx.client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
    assert.equal((await answer).status, 500);
  } finally {
    await fx.client.query('ROLLBACK');
  }
  assert.deepEqual([await roleOf(lead), await leadOf(led), await teamLeadOf(ledTeam)], ['member', lead, lead]);
});

test('a guest an owner names as lead on purpose stays it when saved as a guest again, and until somebody else is named', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' });
  const led = await project(null);
  assert.equal((await fx.request(fx.people.owner, 'PATCH', `/api/projects/${led}`, { lead_id: guest })).status, 200);
  assert.equal((await makeRole(guest, 'guest')).status, 200);
  assert.equal(await leadOf(led), guest);
  assert.equal(await status(guest, `/api/projects/${led}`), 200);
});

test('a new lead named just before the role change is kept', { skip }, async () => {
  const lead = await fx.addPerson(), next = await fx.addPerson();
  const changed = await project(lead), untouched = await project(lead);
  await fx.client.query('BEGIN');
  // The role change waits for the new lead and then leaves them alone.
  await fx.client.query('UPDATE projects SET lead_id = $2 WHERE id = $1', [changed, next]);
  const answer = makeRole(lead, 'guest');
  await waitForBlocked();
  await fx.client.query('COMMIT');
  assert.equal((await answer).status, 200);
  assert.deepEqual([await leadOf(changed), await leadOf(untouched)], [next, null]);
});

test('a new lead named during the role change is asked for again, and nobody is left as lead by accident', { skip }, async () => {
  const lead = await fx.addPerson(), next = await fx.addPerson();
  const led = await project(lead), ledTeam = await team(lead);
  const name = () => fx.request(fx.people.owner, 'PATCH', `/api/projects/${led}`, { lead_id: next });
  await fx.client.query('BEGIN');
  await fx.client.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [ledTeam]);
  const answer = makeRole(lead, 'guest');
  await waitForBlocked();
  const naming = name();
  await waitForBlocked(2, naming);
  await fx.client.query('COMMIT');
  assert.deepEqual([(await answer).status, (await naming).status], [200, 409]);
  assert.equal(await leadOf(led), null);
  assert.equal((await name()).status, 200);
  assert.equal(await leadOf(led), next);
});

/** `person` is made a guest while `naming` stands still inside its own step, where `trigger` says. Both answers. */
async function guestWhile(naming: () => Promise<Response>, trigger: string, person: string) {
  const hold = `hold_${randomUUID().replaceAll('-', '')}`;
  await fx.client.query(`CREATE FUNCTION ${hold}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${hold}')); RETURN NEW; END $$`);
  try {
    await fx.client.query(`CREATE TRIGGER ${hold} BEFORE ${trigger} EXECUTE FUNCTION ${hold}()`);
    await fx.client.query('BEGIN');
    await fx.client.query(`SELECT pg_advisory_xact_lock(hashtext('${hold}'))`);
    const named = naming();
    await waitForBlocked();
    const answer = makeRole(person, 'guest');
    await waitForBlocked(2, answer);
    // Longer than the database lets a deadlock stand: the role change has looked for one, so it would be the naming that ends.
    await fx.client.query('SELECT pg_sleep(1.3)');
    await fx.client.query('COMMIT');
    return [(await named).status, (await answer).status];
  } finally {
    await fx.client.query('ROLLBACK');
    await fx.client.query(`DROP FUNCTION ${hold}() CASCADE`);
  }
}

test('a team that is edited at the same moment does not make the guest its lead again', { skip }, async () => {
  const lead = await fx.addPerson();
  const edited = await team(lead, [[lead, 'lead']]);
  // The edit names the lead once more, and stands between the team and that lead's place in it.
  assert.deepEqual(await guestWhile(() => fx.request(fx.people.owner, 'PATCH', `/api/teams/${edited}`, { description: 'New words', lead_user_id: lead }),
    `INSERT ON team_members FOR EACH ROW WHEN (NEW.team_id = '${edited}')`, lead), [200, 200]);
  assert.equal(await teamLeadOf(edited), null);
  assert.deepEqual(await teamRoles(edited), { [lead]: 'member' });
  assert.equal((await fx.request(lead, 'PATCH', `/api/teams/${edited}`, { description: 'Mine' })).status, 403);
});

test('naming a lead and making them a guest never wait for each other', { skip }, async () => {
  const other = await fx.addPerson(), byRole = await fx.addPerson(), byName = await fx.addPerson();
  // One leads by their role only, and is named in the list; the other has no place in the team yet, and the edit names them.
  const first = await team(other, [[other, 'lead'], [byRole, 'lead']]), second = await team(byName);
  assert.deepEqual(await guestWhile(() => fx.request(fx.people.owner, 'PATCH', `/api/teams/${first}/members/${byRole}`, { role: 'lead' }),
    `UPDATE ON teams FOR EACH ROW WHEN (NEW.id = '${first}')`, byRole), [200, 200], 'in the list');
  assert.deepEqual(await guestWhile(() => fx.request(fx.people.owner, 'PATCH', `/api/teams/${second}`, { lead_user_id: byName }),
    `INSERT ON team_members FOR EACH ROW WHEN (NEW.team_id = '${second}')`, byName), [200, 200], 'in the edit');
  assert.deepEqual([await teamLeadOf(first), await teamLeadOf(second)], [null, null]);
  assert.deepEqual([await teamRoles(first), await teamRoles(second)], [{ [other]: 'lead', [byRole]: 'member' }, { [byName]: 'member' }]);
});

/**
 * `person` is named in every way of `namings` while they are being made a guest (or while `change` goes on): it holds
 * their account and is not done yet, so each naming was asked while it was still allowed. The status of each answer.
 */
async function namesDuring(person: string, namings: Array<() => Promise<{ status: number }>>, change = () => makeRole(person, 'guest')) {
  const hold = `hold_${randomUUID().replaceAll('-', '')}`;
  await fx.client.query(`CREATE FUNCTION ${hold}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${hold}')); RETURN NEW; END $$`);
  try {
    await fx.client.query(`CREATE TRIGGER ${hold} BEFORE UPDATE ON org_members FOR EACH ROW WHEN (NEW.user_id = '${person}') EXECUTE FUNCTION ${hold}()`);
    await fx.client.query('BEGIN');
    await fx.client.query(`SELECT pg_advisory_xact_lock(hashtext('${hold}'))`);
    const answer = change();
    await waitForBlocked();
    const named = Promise.all(namings.map((naming) => naming()));
    await waitForBlocked(1 + namings.length, named);
    await fx.client.query('COMMIT');
    assert.equal((await answer).status, 200);
    return (await named).map((one) => one.status);
  } finally {
    await fx.client.query('ROLLBACK');
    await fx.client.query(`DROP FUNCTION ${hold}() CASCADE`);
  }
}
const ledBy = async (id: string) => (await fx.client.query(`SELECT (SELECT count(*) FROM projects WHERE lead_id = $1)
  + (SELECT count(*) FROM teams WHERE lead_user_id = $1) + (SELECT count(*) FROM team_members WHERE user_id = $1 AND role = 'lead') AS led`, [id])).rows[0].led as string;

test('whoever names themselves while they are made a guest leads nothing afterwards', { skip }, async () => {
  const self = await fx.addPerson({ role: 'admin' }), other = await fx.addPerson();
  const [edited, joined, listed] = [await team(null), await team(null), await team(other, [[other, 'lead'], [self, 'member']])];
  const handle = `t-${randomUUID().slice(0, 8)}`;
  assert.deepEqual(await namesDuring(self, [
    () => fx.request(self, 'PATCH', `/api/teams/${edited}`, { lead_user_id: self }),
    () => fx.request(self, 'POST', `/api/teams/${joined}/members`, { user_id: self, role: 'lead' }),
    () => fx.request(self, 'PATCH', `/api/teams/${listed}/members/${self}`, { role: 'lead' }),
    () => fx.request(self, 'POST', '/api/teams', { name: 'Mine', handle, lead_user_id: self }),
  ]), [403, 403, 403, 403]);
  assert.equal(await ledBy(self), '0');
  assert.deepEqual([await teamRoles(edited), await teamRoles(joined), await teamRoles(listed)], [{}, {}, { [other]: 'lead', [self]: 'member' }]);
  assert.equal(await teamLeadOf(listed), other);
  assert.equal((await fx.client.query('SELECT 1 FROM teams WHERE handle = $1', [handle])).rowCount, 0);
});

test('a team lead who names themselves again while they are made a guest leads it no more', { skip }, async () => {
  const lead = await fx.addPerson(), other = await fx.addPerson();
  const byName = await team(lead, [[lead, 'lead']]), byPlace = await team(null, [[lead, 'lead'], [other, 'member']]);
  assert.deepEqual(await namesDuring(lead, [
    () => fx.request(lead, 'PATCH', `/api/teams/${byName}`, { lead_user_id: lead }),
    () => fx.request(lead, 'POST', `/api/teams/${byPlace}/members`, { user_id: lead, role: 'lead' }),
    () => fx.request(lead, 'DELETE', `/api/teams/${byPlace}/members/${lead}`),
    () => fx.request(lead, 'PATCH', `/api/teams/${byPlace}/members/${other}`, { role: 'viewer' }),
  ]), [403, 403, 403, 403]);
  assert.equal(await ledBy(lead), '0');
  assert.deepEqual([await teamRoles(byName), await teamRoles(byPlace)], [{ [lead]: 'member' }, { [lead]: 'member', [other]: 'member' }]);
});

test('the same holds for a project, new or not, in the app and through a tool', { skip }, async () => {
  const self = await fx.addPerson({ role: 'admin' });
  const [edited, told] = [await project(null), await project(null)];
  const prefixes = [0, 1].map(() => `N${randomUUID().slice(0, 5).toUpperCase()}`);
  const ctx = { org_id: fx.orgId, user_id: self, role: 'admin', client_id: randomUUID(), scopes: ['read:workspace', 'write:workspace'] };
  // Their own tool waits a step earlier, at the note it keeps of each call: by then the project is hidden from the guest they are.
  const tool = (answer: ReturnType<typeof humanProjectUpdate>) => answer.then((result) => ({ status: result.isError && /^Project not found$|"FORBIDDEN"/.test(result.content[0]!.text!) ? 403 : 200 }));
  assert.deepEqual(await namesDuring(self, [
    () => fx.request(self, 'PATCH', `/api/projects/${edited}`, { lead_id: self }),
    () => fx.request(self, 'POST', '/api/projects', { name: 'Mine', prefix: prefixes[0], lead_id: self }),
    () => tool(humanProjectUpdate({ project_id: told, lead_id: self }, ctx)),
    () => tool(humanProjectCreate({ name: 'Mine', prefix: prefixes[1], lead_id: self }, ctx)),
  ]), [403, 403, 403, 403]);
  assert.equal(await ledBy(self), '0');
  assert.equal((await fx.client.query('SELECT 1 FROM projects WHERE org_id = $1 AND prefix = ANY($2::text[])', [fx.orgId, prefixes])).rowCount, 0);
});

test('an admin who is made a guest takes over nothing from somebody they remove at that moment', { skip }, async () => {
  const self = await fx.addPerson({ role: 'admin' }), leaving = await fx.addPerson();
  const led = await project(leaving), ledTeam = await team(leaving);
  assert.deepEqual(await namesDuring(self, [() => fx.request(self, 'DELETE', `/api/members/${leaving}`, { replacement_user_id: self })]), [403]);
  assert.deepEqual([await leadOf(led), await teamLeadOf(ledTeam), await roleOf(self)], [leaving, leaving, 'guest']);
  assert.equal((await fx.client.query('SELECT is_active FROM org_members WHERE user_id = $1', [leaving])).rows[0].is_active, true);
});

test('somebody who is removed at that moment is in no team and leads no project afterwards', { skip }, async () => {
  const leaving = await fx.addPerson();
  const [edited, joined, led, told] = [await team(null), await team(null), await project(null), await project(null)];
  const handle = `t-${randomUUID().slice(0, 8)}`, prefix = `N${randomUUID().slice(0, 5).toUpperCase()}`;
  const { owner } = fx.people;
  const ctx = { org_id: fx.orgId, user_id: owner, role: 'owner', client_id: randomUUID(), scopes: ['read:workspace', 'write:workspace'] };
  let said = '';
  assert.deepEqual(await namesDuring(leaving, [
    () => fx.request(owner, 'PATCH', `/api/teams/${edited}`, { lead_user_id: leaving }),
    () => fx.request(owner, 'POST', `/api/teams/${joined}/members`, { user_id: leaving }),
    () => fx.request(owner, 'POST', '/api/teams', { name: 'New', handle, member_ids: [leaving] }),
    () => fx.request(owner, 'PATCH', `/api/projects/${led}`, { lead_id: leaving }).then(async (res) => { said = (await res.json()).code; return res; }),
    () => fx.request(owner, 'POST', '/api/projects', { name: 'New', prefix, lead_id: leaving }),
    () => humanProjectUpdate({ project_id: told, lead_id: leaving }, ctx).then((result) => ({ status: result.isError && /must be an active member/.test(result.content[0]!.text!) ? 400 : 200 })),
  ], () => fx.request(owner, 'DELETE', `/api/members/${leaving}`)), [400, 400, 400, 400, 400, 400]);
  assert.equal(said, 'VALIDATION_ERROR');
  assert.equal(await ledBy(leaving), '0');
  assert.equal((await fx.client.query('SELECT 1 FROM team_members WHERE user_id = $1', [leaving])).rowCount, 0);
});

test('a lead who is taken out of the team at that moment does not put themselves back, and changes nothing in it', { skip }, async () => {
  const other = await fx.addPerson();
  const changes: Array<(id: string, lead: string) => Parameters<typeof fx.request>> = [
    (id, lead) => [lead, 'POST', `/api/teams/${id}/members`, { user_id: lead, role: 'lead' }],
    (id, lead) => [lead, 'POST', `/api/teams/${id}/members`, { user_id: lead, role: 'member' }],
    (id, lead) => [lead, 'PATCH', `/api/teams/${id}/members/${other}`, { role: 'member' }],
    (id, lead) => [lead, 'DELETE', `/api/teams/${id}/members/${other}`],
    (id, lead) => [lead, 'PATCH', `/api/teams/${id}`, { description: 'Mine' }],
    (id, lead) => [lead, 'POST', `/api/teams/${id}/archive`],
  ];
  for (const [index, change] of changes.entries()) {
    const lead = await fx.addPerson(), id = await team(lead, [[lead, 'lead'], [other, 'lead']]);
    await fx.client.query('BEGIN');
    await fx.client.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [id]);
    const out = fx.request(fx.people.owner, 'DELETE', `/api/teams/${id}/members/${lead}`);
    await waitForBlocked();
    const late = fx.request(...change(id, lead));
    await waitForBlocked(2, late);
    await fx.client.query('COMMIT');
    assert.deepEqual([(await out).status, (await late).status], [200, 403], `change ${index}`);
    assert.deepEqual([await teamLeadOf(id), await teamRoles(id)], [null, { [other]: 'lead' }], `change ${index}`);
    const { rows: [kept] } = await fx.client.query('SELECT description, is_archived FROM teams WHERE id = $1', [id]);
    assert.deepEqual({ ...kept }, { description: null, is_archived: false }, `change ${index}`);
  }
});

test('whoever takes over from somebody who is removed gets no team that has another lead by then', { skip }, async () => {
  const leaving = await fx.addPerson(), next = await fx.addPerson(), other = await fx.addPerson();
  const theirs = await team(leaving), changed = await team(leaving);
  await fx.client.query('BEGIN');
  await fx.client.query('UPDATE teams SET lead_user_id = $2 WHERE id = $1', [changed, other]);
  const answer = fx.request(fx.people.owner, 'DELETE', `/api/members/${leaving}`, { replacement_user_id: next });
  await waitForBlocked();
  await fx.client.query('COMMIT');
  assert.equal((await answer).status, 200);
  assert.deepEqual([await teamLeadOf(theirs), await teamLeadOf(changed)], [next, other]);
  assert.deepEqual([await teamRoles(theirs), await teamRoles(changed)], [{ [next]: 'lead' }, {}]);
});

test('somebody named in the list of a team while they are made a guest leads it in both places or in neither', { skip }, async () => {
  for (const place of ['added', 'changed'] as const) {
    const named = await fx.addPerson(), before = await fx.addPerson();
    const id = await team(before, [[before, 'lead'], [named, 'member']]);
    await fx.client.query('BEGIN');
    await fx.client.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [id]);
    const naming = place === 'added' ? fx.request(fx.people.owner, 'POST', `/api/teams/${id}/members`, { user_id: named, role: 'lead' })
      : fx.request(fx.people.owner, 'PATCH', `/api/teams/${id}/members/${named}`, { role: 'lead' });
    await waitForBlocked();
    const answer = makeRole(named, 'guest');
    await waitForBlocked(2, answer);
    await fx.client.query('COMMIT');
    assert.deepEqual([(await answer).status, (await naming).status], [200, place === 'added' ? 201 : 200]);
    const leads = (await teamLeadOf(id)) === named;
    assert.equal((await teamRoles(id))[named], leads ? 'lead' : 'member', place);
  }
});

test('the admin is told of every team that ends, however many others there are', { skip }, async () => {
  const lead = await fx.addPerson(), other = await fx.addPerson();
  const told = async () => (await fx.request(fx.people.owner, 'GET', `/api/members/${lead}/offboarding-preview`)).json().then((preview) => preview.stops_leading_teams);
  assert.deepEqual(await told(), { names: [], count: 0 });
  for (let i = 0; i < 13; i += 1) await team(other, [[lead, 'member']], fx.orgId, `Any ${i}`);
  await team(other, [[lead, 'lead'], [other, 'lead']], fx.orgId, 'By role');
  assert.deepEqual(await told(), { names: ['By role'], count: 1 });
  await team(lead, [], fx.orgId, 'By name');
  await team(lead, [[lead, 'lead']], fx.orgId, 'Both');
  await team(lead, [[lead, 'lead']], fx.orgId, 'Workshop');
  await team(lead, [[lead, 'lead']], fx.otherOrgId, 'Elsewhere');
  assert.deepEqual(await told(), { names: ['Both', 'By name', 'By role'], count: 4 });
});

test('the admin is told of an archived team and of a project in the trash too, after the others', { skip }, async () => {
  const lead = await fx.addPerson();
  const told = async () => {
    const preview = await (await fx.request(fx.people.owner, 'GET', `/api/members/${lead}/offboarding-preview`)).json();
    return [preview.stops_leading_projects, preview.stops_leading_teams];
  };
  assert.deepEqual(await told(), [{ names: [], count: 0 }, { names: [], count: 0 }]);
  const [gone, live, binned] = [await project(lead, { deleted: true }), await project(lead), await project(lead, { deleted: true })];
  for (const [id, name, ago] of [[gone, 'Gone', '8 days'], [live, 'Live', null], [binned, 'Binned', '1 day']] as const) {
    await fx.client.query(`UPDATE projects SET name = $2, deleted_at = now() - $3::interval WHERE id = $1`, [id, name, ago]);
  }
  const old = await team(lead, [[lead, 'lead']], fx.orgId, 'An old one');
  await team(lead, [[lead, 'lead']], fx.orgId, 'Press');
  await fx.client.query('UPDATE teams SET is_archived = true WHERE id = $1', [old]);
  assert.deepEqual(await told(), [{ names: ['Live', 'Binned (in the trash)'], count: 2 }, { names: ['Press', 'An old one (archived)'], count: 2 }]);
});

test('a team that is edited or archived after its lead has left does not take them back in', { skip }, async () => {
  const lead = await fx.addPerson(), next = await fx.addPerson();
  const edited = await team(lead, [[lead, 'lead'], [next, 'member']]), archived = await team(lead, [[lead, 'lead']]);
  assert.equal((await fx.request(fx.people.owner, 'DELETE', `/api/members/${lead}`, {})).status, 200);
  assert.deepEqual([await teamLeadOf(edited), await teamLeadOf(archived)], [lead, lead], 'the name stays while they are away');

  assert.equal((await fx.request(fx.people.owner, 'PATCH', `/api/teams/${edited}`, { description: 'New words' })).status, 200);
  assert.equal((await fx.request(fx.people.owner, 'POST', `/api/teams/${archived}/archive`)).status, 200);
  assert.deepEqual([await teamRoles(edited), await teamRoles(archived)], [{ [next]: 'member' }, {}]);

  assert.equal((await fx.request(fx.people.owner, 'PATCH', `/api/teams/${edited}`, { lead_user_id: next })).status, 200);
  assert.deepEqual([await teamLeadOf(edited), await teamRoles(edited)], [next, { [next]: 'lead' }], 'a new lead is in it as one');
});

/** Until this many connections wait, the first for this one, or `done` has its answer; for ten seconds at most. */
async function waitForBlocked(count = 1, done?: Promise<unknown>) {
  let answered = false;
  void done?.finally(() => { answered = true; });
  const watcher = new pg.Client({ connectionString: url! });
  await watcher.connect();
  try {
    const { rows: [own] } = await fx.client.query('SELECT pg_backend_pid() AS pid');
    for (let tries = 0; tries < 200; tries += 1) {
      const { rows } = await watcher.query(`WITH RECURSIVE waits AS (
          SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
          UNION SELECT later.pid FROM pg_stat_activity later, waits WHERE waits.pid = ANY(pg_blocking_pids(later.pid)))
        SELECT pid FROM waits`, [own.pid]);
      if (rows.length >= count || answered) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('the role change never waited');
  } finally {
    await watcher.end();
  }
}

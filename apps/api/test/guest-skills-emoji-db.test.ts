// The skills and custom emoji a guest is given by name (lib/guest-names.ts):
// built-in skills, and those the workspace wrote when an agent in one of their
// rooms has them. By name or id another one answers like one that does not
// exist. Custom emoji belong to no room, so the list is empty for a guest.
// Owners, admins and members get everything, as before.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { emojiRoutes } from '../src/routes/emoji.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const org = id(), otherOrg = id();
const owner = id(), admin = id(), member = id(), guest = id();
const roomA = id(), roomB = id();
/** Agents: one in each room, one in the guest's room of another workspace. */
const A = { a: id(), b: id(), elsewhere: id() };
const employee = { a: id(), b: id(), elsewhere: id() };
const S = { a: id(), both: id(), b: id(), nobody: id(), shadow: id(), builtIn: id(), elsewhere: id() };
type Skill = keyof typeof S;
const slug = (key: Skill) => (key === 'shadow' ? slug('builtIn') : `gse-${key.toLowerCase()}-${run}`);

before(async () => {
  if (skip) return;
  await c.connect();
  const q = (text: string, values: unknown[]) => c.query(text, values);
  for (const [one, name] of [[org, 'Guest Skills'], [otherOrg, 'Guest Skills Two']]) await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [one, name, `gse-${one}`]);
  for (const [person, role, kind, where] of [
    [owner, 'owner', 'human', org], [admin, 'admin', 'human', org], [member, 'member', 'human', org], [guest, 'guest', 'human', org],
    [A.a, 'member', 'agent', org], [A.b, 'member', 'agent', org], [A.elsewhere, 'member', 'agent', otherOrg],
  ] as const) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [person, `gse-${person}@test.local`, `gse ${role}`, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [where, person, role]);
  }
  for (const room of [roomA, roomB]) await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'gse room', 'private', $3)`, [room, org, owner]);
  for (const [room, person] of [[roomA, guest], [roomA, A.a], [roomB, A.b], [roomB, member]]) {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, person]);
  }
  for (const key of ['a', 'b', 'elsewhere'] as const) {
    await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_active, created_by) VALUES ($1, $2, $3, 'gse agent', $4, 'custom', 'x', true, $5)`,
      [employee[key], key === 'elsewhere' ? otherOrg : org, A[key], `gse-${key}-${run}`, owner]);
  }
  for (const key of Object.keys(S) as Skill[]) {
    await q(`INSERT INTO skills (id, org_id, name, slug, source, description, agent_config) VALUES ($1, $2, $3, $4, $5, 'What it is for', '{}')`,
      [S[key], key === 'builtIn' ? null : key === 'elsewhere' ? otherOrg : org, `Skill ${key}`, slug(key), key === 'builtIn' ? 'bundled' : 'org']);
  }
  for (const [agent, skill] of [[employee.a, S.a], [employee.a, S.both], [employee.b, S.both], [employee.b, S.b], [employee.a, S.builtIn], [employee.b, S.builtIn], [employee.elsewhere, S.builtIn], [employee.elsewhere, S.elsewhere]]) {
    await q(`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version) VALUES ($1, $2, '1.0.0')`, [agent, skill]);
  }
  await q(`INSERT INTO custom_emoji (id, org_id, name, image_url, uploaded_by) VALUES (gen_random_uuid()::text, $1, 'party', '/party.png', $2)`, [org, member]);
});

after(async () => {
  if (skip) return;
  const orgs = [org, otherOrg];
  for (const [text, values] of [
    ['DELETE FROM agent_employee_skills WHERE agent_employee_id = ANY($1)', [Object.values(employee)]], ['DELETE FROM skills WHERE id = ANY($1)', [Object.values(S)]],
    ['DELETE FROM custom_emoji WHERE org_id = ANY($1)', [orgs]], ['DELETE FROM agent_employees WHERE org_id = ANY($1)', [orgs]],
    ['DELETE FROM space_members WHERE space_id = ANY($1)', [[roomA, roomB]]], ['DELETE FROM spaces WHERE org_id = ANY($1)', [orgs]],
    ['DELETE FROM org_members WHERE org_id = ANY($1)', [orgs]], ['DELETE FROM users WHERE id = ANY($1)', [[owner, admin, member, guest, ...Object.values(A)]]],
    ['DELETE FROM orgs WHERE id = ANY($1)', [orgs]],
  ] as Array<[string, unknown[]]>) await c.query(text, values).catch(() => {});
  await c.end();
  await closeDb();
});

async function get(person: string, path: string, method = 'GET') {
  const app = new Hono();
  // The session claims 'member': only org_members says who is a guest.
  app.use('*', async (ctx, next) => { ctx.set('user', { id: person, org_id: org, email: 'x@test.local', sid: 's', role: 'member' } as never); await next(); });
  app.route('/api/skills', skillsRoutes);
  app.route('/api/emoji', emojiRoutes);
  const response = await app.request(path, { method });
  return { status: response.status, body: await response.json() as any };
}
const listed = async (person: string, query = '') => {
  const { body } = await get(person, `/api/skills${query}`);
  return (Object.keys(S) as Skill[]).filter((key) => body.some((row: { id: string }) => row.id === S[key])).sort();
};

test('a guest is given the built-in skills and those of the agents in their rooms', { skip }, async () => {
  assert.deepEqual(await listed(guest), ['a', 'both', 'builtIn']);
  assert.deepEqual([await listed(guest, '?source=org'), await listed(guest, '?source=bundled')], [['a', 'both'], ['builtIn']]);
  for (const person of [owner, admin, member]) assert.deepEqual(await listed(person), ['a', 'b', 'both', 'builtIn', 'nobody', 'shadow'], person);
});

test('another skill answers a guest like one that does not exist, by address and by number', { skip }, async () => {
  for (const end of ['', '/stats']) {
    const missing = await get(guest, `/api/skills/gse-none-${run}${end}`);
    assert.equal(missing.status, 404);
    for (const key of ['b', 'nobody', 'elsewhere'] as const) {
      for (const by of [slug(key), S[key]]) assert.deepEqual(await get(guest, `/api/skills/${by}${end}`), missing, `${key} ${end}`);
    }
    for (const key of ['a', 'both', 'builtIn'] as const) assert.equal((await get(guest, `/api/skills/${slug(key)}${end}`)).status, 200, key);
    for (const key of ['a', 'b', 'nobody'] as const) assert.equal((await get(member, `/api/skills/${slug(key)}${end}`)).status, 200, key);
  }
  // A workspace skill with a built-in one's address: the guest gets the built-in one.
  assert.deepEqual([(await get(guest, `/api/skills/${slug('builtIn')}`)).body.id, (await get(member, `/api/skills/${slug('builtIn')}`)).body.id], [S.builtIn, S.shadow]);
});

test('how many agents have a skill counts those of this workspace, for a guest those they see', { skip }, async () => {
  const count = async (person: string, key: Skill) => (await get(person, `/api/skills/${S[key]}/stats`)).body.installed_on_agents;
  assert.deepEqual([await count(guest, 'both'), await count(guest, 'builtIn')], [1, 1]);
  assert.deepEqual([await count(member, 'both'), await count(member, 'builtIn'), await count(member, 'nobody')], [2, 2, 0]);
  await c.query('UPDATE agent_employees SET is_deleted = true WHERE id = $1', [employee.a]);
  try {
    assert.deepEqual([await count(guest, 'builtIn'), await count(member, 'both')], [0, 1], 'a deleted agent is not counted');
  } finally { await c.query('UPDATE agent_employees SET is_deleted = false WHERE id = $1', [employee.a]); }
});

test('custom emoji are listed for everyone but a guest', { skip }, async () => {
  assert.deepEqual(await get(guest, '/api/emoji'), { status: 200, body: [] });
  for (const person of [owner, admin, member]) assert.deepEqual((await get(person, '/api/emoji')).body.map((row: { name: string }) => row.name), ['party'], person);
  // Nor does deleting one by its number say that there is one.
  const { rows: [{ id: party }] } = await c.query('SELECT id FROM custom_emoji WHERE org_id = $1', [org]);
  assert.deepEqual(await get(guest, `/api/emoji/${party}`, 'DELETE'), await get(guest, `/api/emoji/${id()}`, 'DELETE'));
});

test('when the agent leaves the room, or is deleted, its skill goes', { skip }, async () => {
  const without = ['builtIn'];
  await c.query('UPDATE agent_employees SET is_deleted = true WHERE id = $1', [employee.a]);
  assert.deepEqual(await listed(guest), without);
  await c.query('UPDATE agent_employees SET is_deleted = false WHERE id = $1', [employee.a]);
  assert.deepEqual(await listed(guest), ['a', 'both', 'builtIn']);
  await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [roomA, A.a]);
  assert.deepEqual(await listed(guest), without);
  assert.equal((await get(guest, `/api/skills/${slug('a')}`)).status, 404);
});

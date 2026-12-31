// The skills and custom emoji a guest is given by name (lib/guest-names.ts):
// built-in skills, and none the workspace wrote, also when an agent in one of
// their rooms has it. By name or id such a one answers like one that does not
// exist. Custom emoji belong to no room, so the list is empty for a guest.
// Owners, admins and members get everything, as before.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { emojiFiles } from '../src/lib/uploaded-media.js';
import { emojiFileRoutes, emojiRoutes } from '../src/routes/emoji.js';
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
const slug = (key: Skill): string => (key === 'shadow' ? slug('builtIn') : `gse-${key.toLowerCase()}-${run}`);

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

async function requestRawAs(person: string, path: string, options: { method?: string; orgId?: string; body?: BodyInit } = {}) {
  const app = new Hono();
  // The session claims 'member': only org_members says who is a guest.
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: person, org_id: options.orgId ?? org, email: 'x@test.local', sid: 's', role: 'member' } as never);
    await next();
  });
  app.route('/api/skills', skillsRoutes);
  app.route('/api/emoji', emojiRoutes);
  app.route('/api/files/emoji', emojiFileRoutes);
  return app.request(path, { method: options.method ?? 'GET', body: options.body });
}
async function requestAs(person: string, path: string, options: { method?: string; orgId?: string; body?: BodyInit } = {}) {
  const response = await requestRawAs(person, path, options);
  return { status: response.status, body: await response.json() as any };
}
const get = (person: string, path: string, method = 'GET') => requestAs(person, path, { method });
const listed = async (person: string, query = '') => {
  const { body } = await get(person, `/api/skills${query}`);
  return (Object.keys(S) as Skill[]).filter((key) => body.some((row: { id: string }) => row.id === S[key])).sort();
};

test('a guest is given the built-in skills only, also when an agent in their rooms has others', { skip }, async () => {
  assert.deepEqual(await listed(guest), ['builtIn']);
  assert.deepEqual([await listed(guest, '?source=org'), await listed(guest, '?source=bundled')], [[], ['builtIn']]);
  for (const person of [owner, admin, member]) assert.deepEqual(await listed(person), ['a', 'b', 'both', 'builtIn', 'nobody', 'shadow'], person);
});

test('another skill answers a guest like one that does not exist, by address and by number', { skip }, async () => {
  for (const end of ['', '/stats']) {
    const missing = await get(guest, `/api/skills/gse-none-${run}${end}`);
    assert.equal(missing.status, 404);
    for (const key of ['a', 'both', 'b', 'nobody', 'elsewhere', 'shadow'] as const) {
      if (key === 'shadow') { assert.deepEqual(await get(guest, `/api/skills/${S[key]}${end}`), missing, `${key} ${end}`); continue; }
      for (const by of [slug(key), S[key]]) assert.deepEqual(await get(guest, `/api/skills/${by}${end}`), missing, `${key} ${end}`);
    }
    assert.equal((await get(guest, `/api/skills/${slug('builtIn')}${end}`)).status, 200);
    for (const key of ['a', 'b', 'nobody'] as const) assert.equal((await get(member, `/api/skills/${slug(key)}${end}`)).status, 200, key);
  }
  // A workspace skill with a built-in one's address: the guest gets the built-in one.
  assert.deepEqual([(await get(guest, `/api/skills/${slug('builtIn')}`)).body.id, (await get(member, `/api/skills/${slug('builtIn')}`)).body.id], [S.builtIn, S.shadow]);
});

test('how many agents have a skill counts those of this workspace, for a guest those they see', { skip }, async () => {
  const count = async (person: string, key: Skill) => (await get(person, `/api/skills/${S[key]}/stats`)).body.installed_on_agents;
  assert.equal(await count(guest, 'builtIn'), 1);
  assert.deepEqual([await count(member, 'both'), await count(member, 'builtIn'), await count(member, 'nobody')], [2, 2, 0]);
  await c.query('UPDATE agent_employees SET is_deleted = true WHERE id = $1', [employee.a]);
  try {
    assert.deepEqual([await count(guest, 'builtIn'), await count(member, 'both')], [0, 1], 'a deleted agent is not counted');
  } finally { await c.query('UPDATE agent_employees SET is_deleted = false WHERE id = $1', [employee.a]); }
  await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [roomA, A.a]);
  try {
    assert.equal(await count(guest, 'builtIn'), 0, 'nor one that left the guest\'s room');
  } finally { await c.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [id(), roomA, A.a]); }
});

test('custom emoji are listed for everyone but a guest', { skip }, async () => {
  assert.deepEqual(await get(guest, '/api/emoji'), { status: 200, body: [] });
  for (const person of [owner, admin, member]) assert.deepEqual((await get(person, '/api/emoji')).body.map((row: { name: string }) => row.name), ['party'], person);
  // Nor does deleting one by its number say that there is one.
  const { rows: [{ id: party }] } = await c.query('SELECT id FROM custom_emoji WHERE org_id = $1', [org]);
  assert.deepEqual(await get(guest, `/api/emoji/${party}`, 'DELETE'), await get(guest, `/api/emoji/${id()}`, 'DELETE'));
});

test('guest POST /api/emoji returns 403 and creates no row', { skip }, async () => {
  const name = `guest_fox_${run}`;
  const body = new FormData();
  body.set('name', name);
  body.set('file', new Blob([new Uint8Array(Buffer.from('89504e470d0a1a0a', 'hex'))], { type: 'image/png' }), 'fox.png');
  try {
    const res = await requestAs(guest, '/api/emoji', { method: 'POST', body });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'FORBIDDEN');
    const { rows } = await c.query('SELECT id FROM custom_emoji WHERE org_id = $1 AND name = $2', [org, name]);
    assert.equal(rows.length, 0);
  } finally {
    await c.query('DELETE FROM custom_emoji WHERE org_id = $1 AND name = $2', [org, name]).catch(() => {});
  }
});

test('custom emoji files deny guests and immediately deny demoted members with private no-store headers', { skip }, async () => {
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const emojiId = id();
  const filename = `${randomUUID()}.png`;
  const imageUrl = `/api/files/emoji/${filename}`;
  await emojiFiles.put(filename, validPng);
  await c.query(
    `INSERT INTO custom_emoji (id, org_id, name, image_url, uploaded_by) VALUES ($1, $2, $3, $4, $5)`,
    [emojiId, org, `file_check_${run}`, imageUrl, member],
  );
  try {
    const guestListRes = await requestRawAs(guest, '/api/emoji');
    assert.equal(guestListRes.status, 200);
    assert.equal(guestListRes.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await guestListRes.json(), []);

    const missingFileRes = await requestRawAs(member, `/api/files/emoji/${randomUUID()}.png`);
    assert.equal(missingFileRes.status, 404);
    assert.equal(missingFileRes.headers.get('cache-control'), 'private, no-store');
    const missingFileBody = await missingFileRes.json();

    const guestFileRes = await requestRawAs(guest, imageUrl);
    assert.equal(guestFileRes.status, 404);
    assert.equal(guestFileRes.headers.get('cache-control'), missingFileRes.headers.get('cache-control'));
    assert.deepEqual(await guestFileRes.json(), missingFileBody);

    const memberFileRes = await requestRawAs(member, imageUrl);
    assert.equal(memberFileRes.status, 200);
    assert.equal(memberFileRes.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await memberFileRes.arrayBuffer()), validPng);

    // Demote member in org_members while session still claims 'member': delivery and list drop immediately.
    await c.query(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [org, member]);
    try {
      const demotedFileRes = await requestRawAs(member, imageUrl);
      assert.equal(demotedFileRes.status, 404);
      assert.equal(demotedFileRes.headers.get('cache-control'), missingFileRes.headers.get('cache-control'));
      assert.deepEqual(await demotedFileRes.json(), missingFileBody);

      const demotedListRes = await requestRawAs(member, '/api/emoji');
      assert.equal(demotedListRes.status, 200);
      assert.equal(demotedListRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await demotedListRes.json(), []);
    } finally {
      await c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, member]);
    }
  } finally {
    await c.query('DELETE FROM custom_emoji WHERE id = $1', [emojiId]).catch(() => {});
    await emojiFiles.delete(filename).catch(() => {});
  }
});

test('custom emoji enforces two-org isolation and member-vs-creator/admin/owner delete permissions', { skip }, async () => {
  const secondMember = id();
  const otherOrgMember = id();
  const e1 = id(), e2 = id(), e3 = id(), otherEmoji = id();
  const createdEmojiIds = [e1, e2, e3, otherEmoji];
  const createdUserIds = [secondMember, otherOrgMember];
  try {
    for (const [person, where] of [[secondMember, org], [otherOrgMember, otherOrg]] as const) {
      await c.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'gse extra member', 'human', false)`, [person, `gse-${person}@test.local`]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [where, person]);
    }
    for (const [emojiId, where, name, uploader] of [
      [e1, org, `m_del_${run}`, member],
      [e2, org, `a_del_${run}`, member],
      [e3, org, `o_del_${run}`, member],
      [otherEmoji, otherOrg, `other_org_${run}`, otherOrgMember],
    ] as const) {
      await c.query(`INSERT INTO custom_emoji (id, org_id, name, image_url, uploaded_by) VALUES ($1, $2, $3, '/fixture.png', $4)`, [emojiId, where, name, uploader]);
    }

    // Two-org isolation: otherOrg cannot list org emoji or delete org emoji by ID.
    const otherList = await requestAs(otherOrgMember, '/api/emoji', { orgId: otherOrg });
    assert.equal(otherList.status, 200);
    assert.deepEqual(otherList.body.map((row: { id: string }) => row.id), [otherEmoji]);
    const crossOrgDelete = await requestAs(otherOrgMember, `/api/emoji/${e1}`, { method: 'DELETE', orgId: otherOrg });
    assert.equal(crossOrgDelete.status, 404);

    // Non-creator member receives 403 and row stays intact.
    const memberDenied = await requestAs(secondMember, `/api/emoji/${e1}`, { method: 'DELETE', orgId: org });
    assert.equal(memberDenied.status, 403);
    assert.equal(memberDenied.body.code, 'FORBIDDEN');
    assert.equal((await c.query('SELECT id FROM custom_emoji WHERE id = $1', [e1])).rows.length, 1);

    // Creator, admin, and owner can delete.
    for (const [actor, target] of [[member, e1], [admin, e2], [owner, e3]] as const) {
      const deleted = await requestAs(actor, `/api/emoji/${target}`, { method: 'DELETE', orgId: org });
      assert.equal(deleted.status, 200);
      assert.deepEqual(deleted.body, { success: true });
      assert.equal((await c.query('SELECT id FROM custom_emoji WHERE id = $1', [target])).rows.length, 0);
    }
  } finally {
    await c.query('DELETE FROM custom_emoji WHERE id = ANY($1)', [createdEmojiIds]).catch(() => {});
    await c.query('DELETE FROM org_members WHERE user_id = ANY($1)', [createdUserIds]).catch(() => {});
    await c.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]).catch(() => {});
  }
});

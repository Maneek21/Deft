/**
 * Organisation skills are written by the workspace's people, never its
 * guests: a guest cannot create, edit or delete one, and reads only those of
 * the agents in their rooms (guest-skills-emoji-db.test.ts). Owners, admins and
 * members keep the access they had (the docs set no narrower rule).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
if (!DATABASE_URL || !/(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('Skill write proof requires a disposable DEFT_TEST_DATABASE_URL');
}

const ORG_ID = randomUUID();
const MEMBER_ID = randomUUID();
const GUEST_ID = randomUUID();
const ROLES: Record<string, string> = { [MEMBER_ID]: 'member', [GUEST_ID]: 'guest' };

let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let skillsRoutes: typeof import('../src/routes/skills.js').skillsRoutes;
let sql: typeof import('drizzle-orm').sql;

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ skillsRoutes } = await import('../src/routes/skills.js'));
  ({ sql } = await import('drizzle-orm'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG_ID}, 'Skills Org', ${'skills-' + ORG_ID.slice(0, 8)})`);
  for (const [id, role] of Object.entries(ROLES)) {
    await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${id}, ${id + '@test.local'}, ${'Person ' + role})`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${id}, ${role}, true)`);
  }
});

after(async () => {
  await db.execute(sql`DELETE FROM skills WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${ORG_ID}`);
  for (const id of Object.keys(ROLES)) await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${ORG_ID}`);
  await closeDb?.();
});

function call(userId: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: userId + '@test.local', role: ROLES[userId] } as any);
    await next();
  });
  app.route('/api/skills', skillsRoutes);
  return app.request(`/api/skills${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function skillCount(): Promise<number> {
  const rows = await db.execute(sql`SELECT count(*)::int AS n FROM skills WHERE org_id = ${ORG_ID} AND is_deleted = false`);
  return Number((((rows as any).rows ?? rows) as Array<{ n: number }>)[0]?.n ?? 0);
}

test('a guest cannot create an organisation skill; a member still can', async () => {
  const guest = await call(GUEST_ID, 'POST', '', { name: 'Guest skill', slug: 'guest-skill' });
  assert.equal(guest.status, 403, await guest.clone().text());
  assert.equal((await guest.json() as { code: string }).code, 'FORBIDDEN');
  assert.equal(await skillCount(), 0);

  const member = await call(MEMBER_ID, 'POST', '', { name: 'Member skill', slug: 'member-skill' });
  assert.equal(member.status, 201, await member.clone().text());
  assert.equal(await skillCount(), 1);
});

test('a guest cannot edit or delete an organisation skill', async () => {
  const created = await call(MEMBER_ID, 'POST', '', { name: 'Shared skill', slug: 'shared-skill', description: 'before' });
  assert.equal(created.status, 201);
  const skill = await created.json() as { id: string };

  const edit = await call(GUEST_ID, 'PATCH', `/${skill.id}`, { description: 'changed by a guest' });
  assert.equal(edit.status, 403, await edit.clone().text());
  const remove = await call(GUEST_ID, 'DELETE', `/${skill.id}`);
  assert.equal(remove.status, 403, await remove.clone().text());

  const rows = await db.execute(sql`SELECT description, is_deleted FROM skills WHERE id = ${skill.id}`);
  assert.deepEqual((((rows as any).rows ?? rows) as Array<Record<string, unknown>>)[0], { description: 'before', is_deleted: false });

  const memberEdit = await call(MEMBER_ID, 'PATCH', `/${skill.id}`, { description: 'after' });
  assert.equal(memberEdit.status, 200);
});

test('a guest reads the bundled skills, never the text of an organisation skill that no agent in their rooms has', async () => {
  const bundledId = randomUUID();
  const bundledSlug = `bundled-${bundledId.slice(0, 8)}`;
  await db.execute(sql`INSERT INTO skills (id, org_id, slug, name, source) VALUES (${bundledId}, NULL, ${bundledSlug}, 'Bundled skill', 'bundled')`);
  try {
    const created = await call(MEMBER_ID, 'POST', '', { name: 'Team skill', slug: 'team-skill', description: 'how the team works' });
    assert.equal(created.status, 201);
    const { id } = await created.json() as { id: string };

    for (const path of [`/${id}`, '/team-skill', `/${id}/stats`, '/team-skill/stats']) {
      const guest = await call(GUEST_ID, 'GET', path);
      assert.equal(guest.status, 404, path);
      assert.doesNotMatch(await guest.text(), /how the team works/);
      assert.equal((await call(MEMBER_ID, 'GET', path)).status, 200, path);
    }
    const slugs = async (user: string, query = '') => (await (await call(user, 'GET', query)).json() as Array<{ slug: string }>).map((skill) => skill.slug);
    const forGuest = await slugs(GUEST_ID);
    assert.ok(forGuest.includes(bundledSlug));
    assert.ok(!forGuest.includes('team-skill'));
    assert.deepEqual(await slugs(GUEST_ID, '?source=org'), []);
    assert.ok((await slugs(MEMBER_ID)).includes('team-skill'));
    assert.equal((await call(GUEST_ID, 'GET', `/${bundledSlug}`)).status, 200);
  } finally {
    await db.execute(sql`DELETE FROM skills WHERE id = ${bundledId}`);
  }
});

/**
 * GET /api/spaces says who may take people out of a conversation, and nothing
 * about who made it: `can_remove_members` is true only for the creator of a
 * channel or a group message. A direct message of two has no such action.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/space-remove-members-flag-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const ORG = `srmf-org-${stamp}`;
const MAKER = `srmf-maker-${stamp}`;
const OTHER = `srmf-other-${stamp}`;
const THIRD = `srmf-third-${stamp}`;
const PEOPLE = [MAKER, OTHER, THIRD];
const TYPES = ['public', 'private', 'group_dm', 'dm'] as const;
const spaceId = (type: string) => `srmf-${type}-${stamp}`;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(() => withClient(async (c) => {
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [ORG]);
  for (const id of PEOPLE) {
    await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false)`, [id, `${id}@test.local`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [ORG, id]);
  }
  for (const type of TYPES) {
    await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $1, $3, $4)`, [spaceId(type), ORG, type, MAKER]);
    for (const id of type === 'dm' ? [MAKER, OTHER] : PEOPLE) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [spaceId(type), id]);
  }
}));

after(async () => {
  await withClient(async (c) => {
    await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [ORG]).catch(() => undefined);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [ORG]).catch(() => undefined);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [ORG]).catch(() => undefined);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [PEOPLE]).catch(() => undefined);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [ORG]).catch(() => undefined);
  });
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

async function call(actor: string, method: string, path: string) {
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: actor, org_id: ORG, email: `${actor}@test.local`, sid: `srmf-sid-${stamp}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/spaces', spaceRoutes);
  return app.request(path, { method });
}

test('only who made a channel or a group message may remove people from it, and the list does not say who made it', async () => {
  for (const [actor, made] of [[MAKER, true], [OTHER, false]] as const) {
    const answer = await call(actor, 'GET', '/api/spaces');
    assert.equal(answer.status, 200);
    const listed = await answer.json() as Array<Record<string, unknown>>;
    const flags = Object.fromEntries(TYPES.map((type) => [type, listed.find((space) => space.id === spaceId(type))?.can_remove_members]));
    assert.deepEqual(flags, { public: made, private: made, group_dm: made, dm: false }, actor);
    for (const space of listed) assert.equal('created_by' in space, false);
  }
});

test('the flag says what the server does: the creator of a group message removes someone, another member may not', async () => {
  const path = `/api/spaces/${spaceId('group_dm')}/members/${THIRD}`;
  assert.equal((await call(OTHER, 'DELETE', path)).status, 403);
  assert.equal((await call(MAKER, 'DELETE', path)).status, 200);
});

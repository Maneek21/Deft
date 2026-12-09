// GET /api/huddles/ice-servers: signed-in members only, never cached by a
// browser or proxy, and STUN only when no TURN key is set.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { huddleRoutes } from '../src/routes/huddles.js';
import { DEFAULT_STUN_SERVERS } from '../src/lib/huddle-ice-servers.js';

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/huddles', huddleRoutes);

let orgId = '';
const people: Record<'member' | 'guest' | 'removed', { id: string; email: string; token: string }> = {
  member: { id: '', email: '', token: '' },
  guest: { id: '', email: '', token: '' },
  removed: { id: '', email: '', token: '' },
};

const get = (token?: string) => app.request('/api/huddles/ice-servers', { headers: token ? { authorization: `Bearer ${token}` } : {} });

before(async () => {
  delete process.env.CLOUDFLARE_TURN_KEY_ID;
  delete process.env.CLOUDFLARE_TURN_KEY_API_TOKEN;
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const [org] = await db.insert(orgs).values({ name: `Ice ${stamp}`, slug: `ice-${stamp}` }).returning();
  orgId = org!.id;
  for (const [key, role] of [['member', 'member'], ['guest', 'guest'], ['removed', 'member']] as const) {
    const email = `ice-${key}-${stamp}@example.test`;
    const [user] = await db.insert(users).values({ email, name: `Ice ${key}`, kind: 'human' }).returning();
    await db.insert(orgMembers).values({ org_id: orgId, user_id: user!.id, role });
    const session = await createWebSession({ id: user!.id, org_id: orgId, email });
    people[key] = { id: user!.id, email, token: session.accessToken };
  }
  await db.update(orgMembers).set({ is_active: false }).where(eq(orgMembers.user_id, people.removed.id));
});

after(async () => {
  const ids = Object.values(people).map((person) => person.id).filter(Boolean);
  if (orgId) await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  if (ids.length) await db.delete(users).where(inArray(users.id, ids)).catch(() => {});
  if (orgId) await db.delete(orgs).where(eq(orgs.id, orgId)).catch(() => {});
});

test('a member and a guest get the call servers, marked never to be stored', async () => {
  for (const key of ['member', 'guest'] as const) {
    const response = await get(people[key].token);
    assert.equal(response.status, 200, key);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ice_servers: DEFAULT_STUN_SERVERS });
  }
});

test('no sign-in, a bad token or a removed member gets no servers', async () => {
  assert.equal((await get()).status, 401);
  assert.equal((await get('not-a-token')).status, 401);
  const removed = await get(people.removed.token);
  assert.ok([401, 403].includes(removed.status), `a removed member answered ${removed.status}`);
});

/**
 * The handles of mention groups and teams: @here and @all are no group's, and two people who save the same handle at the
 * same moment are answered one after the other.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/shared-handles-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { orgMembers, orgs, teams, userGroups, users } from '@deft/db/schema';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';
import { closeDb, db } from '../src/lib/db.js';
import { groupRoutes } from '../src/routes/groups.js';
import { teamRoutes } from '../src/routes/teams.js';

const enabled = Boolean(isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL));
const [orgId, adminId] = [randomUUID(), randomUUID()];
const app = new Hono();
app.use('*', async (c, next) => { c.set('user', { id: adminId, org_id: orgId, email: 'handles@example.test', role: 'admin' } as never); await next(); });
app.route('/groups', groupRoutes);
app.route('/teams', teamRoutes);
const send = async (method: string, path: string, body: unknown) => {
  const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
};

before(async () => {
  if (!enabled) return;
  await db.insert(orgs).values({ id: orgId, name: 'Handles', slug: `handles-${orgId}` });
  await db.insert(users).values({ id: adminId, name: 'Hana Admin', email: `${adminId}@example.test` });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: adminId, role: 'admin' });
});
after(async () => {
  try {
    if (!enabled) return;
    await db.delete(userGroups).where(eq(userGroups.org_id, orgId));
    await db.delete(teams).where(eq(teams.org_id, orgId));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(users).where(eq(users.id, adminId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
  } finally { await closeDb(); }
});

test('a mention group cannot take the handle all or here, and one that has it stays and can be renamed', { skip: !enabled }, async () => {
  const words = '@here and @all already tell everyone in a channel. Choose another handle.';
  for (const handle of ['all', ' Here ']) {
    const { status, json } = await send('POST', '/groups', { name: 'Everyone', handle });
    assert.deepEqual([status, json.code, json.error], [400, 'VALIDATION_ERROR', words]);
  }
  const { json: crew } = await send('POST', '/groups', { name: 'Crew', handle: 'crew' });
  const taken = await send('PATCH', `/groups/${crew.id}`, { handle: 'here' });
  assert.deepEqual([taken.status, taken.json.code, taken.json.error], [400, 'VALIDATION_ERROR', words]);

  const id = randomUUID();
  await db.insert(userGroups).values({ id, org_id: orgId, name: 'Older', handle: 'all', created_by: adminId });
  const named = await send('PATCH', `/groups/${id}`, { name: 'Older crew', handle: 'all' });
  assert.deepEqual([named.status, named.json.name, named.json.handle], [200, 'Older crew', 'all']);
  assert.equal((await send('PATCH', `/groups/${crew.id}`, { handle: 'all' })).status, 400);
  assert.equal((await send('PATCH', `/groups/${id}`, { handle: 'older-crew' })).json.handle, 'older-crew');
});

for (const [what, table, path] of [['mention groups', userGroups, '/groups'], ['teams', teams, '/teams']] as const) {
  test(`${what}: the second of two people who save the same handle at once is told that it is taken`, { skip: !enabled }, async () => {
    const { json: mine } = await send('POST', path, { name: 'Mine', handle: 'mine' });
    for (const [method, at, handle] of [['PATCH', `${path}/${mine.id}`, 'wanted'], ['POST', path, 'wanted-too']] as const) {
      let second!: ReturnType<typeof send>;
      await db.transaction(async (tx) => {
        await tx.insert(table).values({ org_id: orgId, name: 'First', handle, created_by: adminId });
        second = send(method, at, { name: 'Second', handle });
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      const { status, json } = await second;
      assert.deepEqual([status, json.code], [409, 'HANDLE_TAKEN'], method);
    }
  });
}

/**
 * Whoever made a room renames it, takes people out of it and closes it. A guest does so only while they are in it.
 *
 * Run: pnpm --filter @deft/api test test/room-maker-rights-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { generalGuestsFor } from '../src/lib/general-guests.js';
import { memberRoutes } from '../src/routes/members.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Room makers');
  owner = await ws.person('Olive', 'owner');
});
after(async () => {
  if (ws) await ws.drop();
  await closeDb();
});

async function as(id: string, method: string, path: string, body: object = {}) {
  const [{ role }] = (await ws.run(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${id}`)).rows as Array<{ role: string }>;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id, email: `${id}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role } as never);
    await next();
  });
  app.route('/members', memberRoutes).route('/spaces', spaceRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const remove = async (id: string) => assert.equal((await as(owner, 'DELETE', `/members/${id}`)).status, 200);
/** Removed from the workspace, and in it again as a guest. */
async function backAsGuest(id: string) {
  await remove(id);
  await ws.run(sql`UPDATE org_members SET role = 'guest', is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${id}`);
}
const room = async (id: string) => (await ws.run(sql`SELECT name, topic, is_archived, (SELECT count(*)::int FROM space_members WHERE space_id = spaces.id) AS people
  FROM spaces WHERE id = ${id}`)).rows[0];
const listed = async (who: string, id: string) => ((await as(who, 'GET', '/spaces')).body as unknown as Array<Record<string, unknown>>).find((one) => one.id === id);
/** Everything a room's maker may do in it, one after the other; closing it last. */
const everything = (id: string, member: string): Array<[string, string, object?]> => [
  ['GET', `/spaces/${id}/members/${member}/still-named`], ['PATCH', `/spaces/${id}`, { name: 'Renamed', topic: 'New' }], ['DELETE', `/spaces/${id}/members/${member}`], ['DELETE', `/spaces/${id}`],
];

for (const type of ['private', 'group_dm'] as const) {
  test(`a guest who made a ${type} room and is not in it any more is answered like any other guest`, options, async () => {
    const [mira, theo, stranger] = [await ws.person('Mira'), await ws.person('Theo'), await ws.person('Gus', 'guest')];
    const id = await ws.room(type, [mira, owner, theo]);
    await backAsGuest(mira);
    const before = await room(id);
    assert.deepEqual([before!.people, await listed(mira, id)], [2, undefined]);
    for (const [method, path, body] of everything(id, theo)) {
      const answer = await as(mira, method, path, body);
      assert.equal(answer.status, 403, `${method} ${path}`);
      assert.deepEqual(answer, await as(stranger, method, path, body), `${method} ${path}`);
    }
    assert.deepEqual(await room(id), before);

    // Let in again, it is theirs again, and the list says so.
    await ws.join(id, mira);
    const row = await listed(mira, id);
    assert.deepEqual([row!.can_rename, row!.can_remove_members], [type === 'private', true]);
    for (const [method, path, body] of everything(id, theo)) {
      const expectedStatus = type === 'group_dm' && method === 'PATCH' ? 403 : 200;
      assert.equal((await as(mira, method, path, body)).status, expectedStatus, `${method} ${path}`);
    }
    assert.deepEqual(
      await room(id),
      type === 'private'
        ? { name: 'Renamed', topic: 'New', is_archived: true, people: 2 }
        : { name: before!.name, topic: before!.topic, is_archived: true, people: 2 },
    );
  });
}

test('somebody made a guest who stays in the room they made goes on managing it', options, async () => {
  const [mira, theo] = [await ws.person('Mira'), await ws.person('Theo')];
  const id = await ws.room('private', [mira, theo]);
  assert.equal((await as(owner, 'PATCH', `/members/${mira}`, { role: 'guest' })).status, 200);
  const row = await listed(mira, id);
  assert.deepEqual([row!.can_rename, row!.can_remove_members], [true, true]);
  for (const [method, path, body] of everything(id, theo)) assert.equal((await as(mira, method, path, body)).status, 200, `${method} ${path}`);
});

test('a member who made a room and left it goes on managing it', options, async () => {
  const [mira, theo] = [await ws.person('Mira'), await ws.person('Theo')];
  const id = await ws.room('private', [mira, theo]);
  assert.equal((await as(mira, 'DELETE', `/spaces/${id}/members/me`)).status, 200);
  for (const [method, path, body] of everything(id, theo)) assert.equal((await as(mira, method, path, body)).status, 200, `${method} ${path}`);
});

test('where the maker of the general room is a guest who is not in it, the owners take guests out', options, async () => {
  const [mira, gus] = [await ws.person('Mira'), await ws.person('Gus', 'guest')];
  const id = await ws.room('public', [mira, owner, gus]);
  await ws.run(sql`UPDATE spaces SET is_default = true WHERE id = ${id}`);
  assert.deepEqual([(await as(owner, 'DELETE', `/spaces/${id}/members/${gus}`)).status, (await generalGuestsFor(ws.orgId, owner)).can_remove], [403, false]);
  await backAsGuest(mira);
  assert.equal((await as(mira, 'DELETE', `/spaces/${id}/members/${gus}`)).status, 403);
  const { guests, can_remove } = await generalGuestsFor(ws.orgId, owner);
  assert.deepEqual([guests.map((guest) => guest.id), can_remove], [[gus], true]);
  assert.equal((await as(owner, 'DELETE', `/spaces/${id}/members/${gus}`)).status, 200);
});

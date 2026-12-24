/**
 * Owners and admins see which guests are in the workspace's general room, once:
 * they take people out with the room's own route, or keep them.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/general-room-guests-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
type Role = 'owner' | 'admin' | 'member' | 'guest';

test('guests in the general room', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 180_000 }, async (t) => {
  const { db, closeDb } = await import('../src/lib/db.js');
  const { attentionItems, notifications, orgs, orgMembers, spaceMembers, spaces, users } = await import('@deft/db/schema');
  const { memberRoutes } = await import('../src/routes/members.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const { notifyOwnersOfGeneralGuests } = await import('../src/lib/general-guests.js');
  t.after(() => closeDb());

  const workspace = async () => {
    const orgId = randomUUID();
    await db.insert(orgs).values({ id: orgId, name: 'Northwind', slug: `general-${orgId}` });
    const person = async (name: string, role: Role, active = true) => {
      const id = randomUUID();
      await db.insert(users).values({ id, name, email: `${id}@test.local`, email_verified: true });
      await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role, is_active: active });
      return id;
    };
    const ownerId = await person('Olga Owner', 'owner');
    const adminId = await person('Leo Admin', 'admin');
    const memberId = await person('Priya Member', 'member');
    const generalId = randomUUID();
    await db.insert(spaces).values({ id: generalId, org_id: orgId, name: 'general', type: 'public', is_default: true, created_by: ownerId });
    const seat = (userId: string, spaceId = generalId) => db.insert(spaceMembers).values({ space_id: spaceId, user_id: userId });
    for (const id of [ownerId, adminId, memberId]) await seat(id);
    const guest = async (name: string) => { const id = await person(name, 'guest'); await seat(id); return id; };
    return { orgId, ownerId, adminId, memberId, generalId, person, guest, seat };
  };
  type Workspace = Awaited<ReturnType<typeof workspace>>;

  const ask = async (org: { orgId: string }, userId: string, method: string, path: string, body?: unknown) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: org.orgId, sid: userId, email: 'x@test.local' } as never); await next(); });
    app.route('/api/members', memberRoutes);
    app.route('/api/spaces', spaceRoutes);
    const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const read = (org: Workspace, userId: string) => ask(org, userId, 'GET', '/api/members/general-guests');
  const names = async (org: Workspace, userId = org.ownerId) => (await read(org, userId)).json.guests.map((guest: { name: string }) => guest.name);
  const keep = (org: Workspace, userId: string, guestIds: string[], roomId = org.generalId) =>
    ask(org, userId, 'POST', '/api/members/general-guests/keep', { room_id: roomId, guest_ids: guestIds });
  const notices = (org: Workspace) => db.select().from(notifications).where(eq(notifications.org_id, org.orgId));

  await t.test('owner and admin see the guests by name; a member and a guest are refused', async () => {
    const org = await workspace();
    const [ben, ana] = [await org.guest('Ben Guest'), await org.guest('Ana Guest')];
    const owner = await read(org, org.ownerId);
    assert.equal(owner.status, 200);
    assert.deepEqual(owner.json, {
      room: { id: org.generalId, name: 'general' },
      guests: [{ id: ana, name: 'Ana Guest', avatar_url: null }, { id: ben, name: 'Ben Guest', avatar_url: null }],
      can_remove: true, remover_name: null,
    });
    const admin = await read(org, org.adminId);
    assert.deepEqual([admin.json.guests.length, admin.json.can_remove, admin.json.remover_name], [2, false, 'Olga Owner']);
    for (const id of [org.memberId, ben]) {
      const refused = await read(org, id);
      assert.deepEqual([refused.status, refused.json.code, refused.json.guests], [403, 'FORBIDDEN', undefined]);
      assert.equal((await keep(org, id, [ben, ana])).status, 403);
    }
    assert.equal((await names(org)).length, 2, 'a refused choice changes nothing');
  });

  await t.test('keeping them ends it for everybody, and a guest not decided on brings it back', async () => {
    const org = await workspace();
    const ana = await org.guest('Ana Guest');
    const late = await org.guest('Late Guest');
    // Only the people who were shown are decided on.
    assert.equal((await keep(org, org.adminId, [ana])).status, 200);
    assert.deepEqual([await names(org), await names(org, org.adminId)], [['Late Guest'], ['Late Guest']]);
    await Promise.all([keep(org, org.adminId, [late]), keep(org, org.ownerId, [late])]);
    assert.deepEqual([await names(org), await names(org, org.adminId)], [[], []]);
    await org.guest('New Guest');
    assert.deepEqual(await names(org), ['New Guest']);
    const seats = await db.select().from(spaceMembers).where(and(eq(spaceMembers.space_id, org.generalId), inArray(spaceMembers.user_id, [ana, late])));
    assert.equal(seats.length, 2, 'nobody was taken out');
  });

  await t.test('removing uses the room\'s route: its creator may, another admin may not', async () => {
    const org = await workspace();
    const [ana, ben] = [await org.guest('Ana Guest'), await org.guest('Ben Guest')];
    const path = (id: string) => `/api/spaces/${org.generalId}/members/${id}`;
    assert.equal((await ask(org, org.adminId, 'DELETE', path(ana))).status, 403);
    assert.equal((await ask(org, org.ownerId, 'DELETE', path(ana))).status, 200);
    assert.deepEqual(await names(org), ['Ben Guest']);
    assert.deepEqual((await ask(org, ana, 'GET', '/api/spaces')).json, [], 'the room is gone for the guest');
    assert.equal((await ask(org, ana, 'GET', `/api/spaces/${org.generalId}`)).status, 403);
    assert.equal((await ask(org, ben, 'GET', `/api/spaces/${org.generalId}`)).status, 200);
  });

  await t.test('a guest someone adds to the room counts as decided', async () => {
    const org = await workspace();
    const id = await org.person('Asked In', 'guest');
    assert.equal((await ask(org, org.memberId, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: id })).status, 201);
    assert.deepEqual(await names(org), []);
    // Another room says nothing about the general one.
    const other = randomUUID();
    await db.insert(spaces).values({ id: other, org_id: org.orgId, name: 'client room', type: 'public', created_by: org.ownerId });
    await org.seat(org.ownerId, other);
    const elsewhere = await org.guest('Elsewhere Guest');
    assert.equal((await ask(org, org.ownerId, 'POST', `/api/spaces/${other}/members`, { user_id: elsewhere })).status, 201);
    assert.deepEqual(await names(org), ['Elsewhere Guest']);
  });

  await t.test('another workspace is neither seen nor changed', async () => {
    const [org, other] = [await workspace(), await workspace()];
    const theirs = await other.guest('Their Guest');
    assert.deepEqual(await names(org), []);
    assert.equal((await keep(org, org.ownerId, [theirs], other.generalId)).status, 409);
    assert.equal((await keep(org, org.ownerId, [theirs])).status, 200);
    assert.deepEqual(await names(other), ['Their Guest']);
    // The same person is a guest in both: a choice counts where it was made.
    await db.insert(orgMembers).values({ org_id: org.orgId, user_id: theirs, role: 'guest' });
    await org.seat(theirs);
    await keep(org, org.ownerId, [theirs]);
    assert.deepEqual([await names(org), await names(other)], [[], ['Their Guest']]);
  });

  await t.test('a renamed general room keeps its name; an archived one, members and people who left say nothing', async () => {
    const org = await workspace();
    await org.guest('Ana Guest');
    await org.seat(await org.person('Gone Guest', 'guest', false));
    await db.update(spaces).set({ name: 'town hall' }).where(eq(spaces.id, org.generalId));
    assert.deepEqual([(await read(org, org.ownerId)).json.room.name, await names(org)], ['town hall', ['Ana Guest']]);
    await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, org.generalId));
    assert.deepEqual((await read(org, org.ownerId)).json, { room: null, guests: [], can_remove: false, remover_name: null });
    await notifyOwnersOfGeneralGuests();
    assert.equal((await notices(org)).length, 0);
  });

  await t.test('wrong input is refused', async () => {
    const org = await workspace();
    for (const body of [{}, { room_id: org.generalId }, { room_id: org.generalId, guest_ids: 'all' }, { room_id: org.generalId, guest_ids: [] }]) {
      const answer = await ask(org, org.ownerId, 'POST', '/api/members/general-guests/keep', body);
      assert.deepEqual([answer.status, answer.json.code], [400, 'VALIDATION_ERROR'], JSON.stringify(body));
    }
  });

  await t.test('each owner is told once: not again after a restart, by two servers, or for a later guest', async () => {
    const [org, quiet, decided] = [await workspace(), await workspace(), await workspace()];
    const second = await org.person('Omar Owner', 'owner');
    await org.guest('Ana Guest');
    await org.guest('Ben Guest');
    await keep(decided, decided.ownerId, [await decided.guest('Kept Guest')]);
    await Promise.all([notifyOwnersOfGeneralGuests(), notifyOwnersOfGeneralGuests()]);
    await notifyOwnersOfGeneralGuests();
    const told = await notices(org);
    assert.deepEqual(told.map((row) => row.user_id).sort(), [org.ownerId, second].sort());
    for (const row of told) {
      assert.deepEqual([row.type, row.title, row.link], ['system', '2 guests can read #general', '/settings/members']);
    }
    assert.equal((await db.select().from(attentionItems).where(eq(attentionItems.org_id, org.orgId))).length, 2, 'in the Inbox too');
    await db.delete(attentionItems).where(eq(attentionItems.org_id, org.orgId)).catch(() => {});
    await db.delete(notifications).where(eq(notifications.org_id, org.orgId));
    await org.guest('Late Guest');
    await org.person('Third Owner', 'owner');
    await notifyOwnersOfGeneralGuests();
    assert.equal((await notices(org)).length, 0);
    assert.deepEqual([(await notices(quiet)).length, (await notices(decided)).length], [0, 0]);
  });
});

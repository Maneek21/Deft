/**
 * Owners and admins see which guests are in the workspace's general room, once:
 * they take people out with the room's own route, or keep them. A member or
 * admin who is made a guest leaves it by themselves.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/general-room-guests-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
type Role = 'owner' | 'admin' | 'member' | 'guest';

test('guests in the general room', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 180_000 }, async (t) => {
  const { db, closeDb } = await import('../src/lib/db.js');
  const { attentionItems, notifications, orgs, orgMembers, scheduledMessages, spaceMembers, spaces, users } = await import('@deft/db/schema');
  // The real Inbox, except that it cannot be reached for the people named here.
  const unreachable = new Set<string>();
  const attention = await import('../src/lib/attention.js');
  mock.module(new URL('../src/lib/attention.ts', import.meta.url).href, { namedExports: {
    ...attention,
    syncNotificationToAttention: async (...args: Parameters<typeof attention.syncNotificationToAttention>) => {
      if (unreachable.has(args[0].user_id)) throw new Error('unreachable');
      return attention.syncNotificationToAttention(...args);
    },
  } });
  const { memberRoutes } = await import('../src/routes/members.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const { notifyOwnersOfGeneralGuests } = await import('../src/lib/general-guests.js');
  const { lockRoomAccessChange } = await import('../src/lib/room-access-lock.js');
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

  const ask = async (org: { orgId: string }, userId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: org.orgId, sid: userId, email: 'x@test.local' } as never); await next(); });
    app.route('/api/members', memberRoutes);
    app.route('/api/spaces', spaceRoutes);
    const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const read = (org: Workspace, userId: string) => ask(org, userId, 'GET', '/api/members/general-guests');
  const names = async (org: Workspace, userId = org.ownerId) => (await read(org, userId)).json.guests.map((guest: { name: string }) => guest.name);
  const keep = (org: Workspace, userId: string, guestIds: string[], roomId = org.generalId) =>
    ask(org, userId, 'POST', '/api/members/general-guests/keep', { room_id: roomId, guest_ids: guestIds });
  const notices = (org: Workspace) => db.select().from(notifications).where(eq(notifications.org_id, org.orgId));

  /** The answer, or null when it does not come while something is held. */
  const inTime = <T>(answer: Promise<T>) => Promise.race([answer, new Promise<null>((resolve) => { setTimeout(resolve, 4_000, null); })]);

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

  await t.test('a photo comes as its short address to a client that asks for addresses, as in every list of people', async () => {
    const org = await workspace();
    const ana = await org.guest('Ana Guest');
    const photo = 'data:image/png;base64,iVBORw0KGgo=';
    await db.update(users).set({ avatar_url: photo }).where(eq(users.id, ana));
    assert.equal((await read(org, org.ownerId)).json.guests[0].avatar_url, photo);
    const short = await ask(org, org.ownerId, 'GET', '/api/members/general-guests', undefined, { Accept: 'application/json;avatars=address, */*' });
    assert.match(short.json.guests[0].avatar_url, new RegExp(`^/api/avatars/${ana}/[0-9a-f]{64}$`));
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

  await t.test('a guest another guest adds is still to be decided on', async () => {
    const org = await workspace();
    const [ana, asked] = [await org.guest('Ana Guest'), await org.person('Asked In', 'guest')];
    // A guest adds only people they already share a room with.
    const other = randomUUID();
    await db.insert(spaces).values({ id: other, org_id: org.orgId, name: 'client room', type: 'public', created_by: org.ownerId });
    await org.seat(ana, other);
    await org.seat(asked, other);
    const add = (actor: string) => ask(org, actor, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: asked });
    assert.equal((await add(ana)).status, 201);
    assert.deepEqual(await names(org), ['Ana Guest', 'Asked In']);
    assert.equal((await ask(org, org.ownerId, 'DELETE', `/api/spaces/${org.generalId}/members/${asked}`)).status, 200);
    assert.equal((await add(org.adminId)).status, 201);
    assert.deepEqual(await names(org), ['Ana Guest'], 'an admin who adds them decides');
  });

  await t.test('adding someone who is not a guest does not read the choices', async () => {
    const org = await workspace();
    const newcomer = await org.person('New Member', 'member');
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE`);
      const added = await inTime(ask(org, org.ownerId, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: newcomer }));
      assert.equal(added?.status, 201, 'it does not wait for the audit log');
    });
  });

  const setRole = (org: Workspace, userId: string, role: Role) => ask(org, org.ownerId, 'PATCH', `/api/members/${userId}`, { role });
  const roomsOf = async (org: Workspace, userId: string) => (await db.select({ name: spaces.name }).from(spaceMembers)
    .innerJoin(spaces, and(eq(spaces.id, spaceMembers.space_id), eq(spaces.org_id, org.orgId)))
    .where(eq(spaceMembers.user_id, userId)).orderBy(spaces.name)).map((row) => row.name);
  const leaves = async (org: Workspace, userId: string) =>
    (await ask(org, org.ownerId, 'GET', `/api/members/${userId}/offboarding-preview`)).json.leaves_as_guest;

  await t.test('a member or an admin made a guest leaves the general room, and only that one', async () => {
    const org = await workspace();
    const [news, client] = [randomUUID(), randomUUID()];
    await db.insert(spaces).values([
      { id: news, org_id: org.orgId, name: 'news', type: 'public', is_default: true, created_by: org.ownerId },
      { id: client, org_id: org.orgId, name: 'client room', type: 'private', created_by: org.ownerId },
    ]);
    for (const id of [org.memberId, org.adminId]) {
      for (const room of [news, client]) await org.seat(id, room);
      const later = await db.insert(scheduledMessages).values([org.generalId, client].map((spaceId) => (
        { org_id: org.orgId, space_id: spaceId, user_id: id, content: 'Later', scheduled_for: new Date(Date.now() + 86_400_000) }
      ))).returning({ id: scheduledMessages.id });
      assert.equal(await leaves(org, id), 'general', 'the question names the room');
      assert.equal((await setRole(org, id, 'guest')).status, 200);
      assert.deepEqual(await roomsOf(org, id), ['client room', 'news']);
      assert.equal((await ask(org, id, 'GET', `/api/spaces/${org.generalId}`)).status, 403);
      assert.equal((await ask(org, id, 'POST', `/api/spaces/${org.generalId}/join`)).status, 403);
      const states = await db.select({ id: scheduledMessages.id, status: scheduledMessages.status }).from(scheduledMessages).where(eq(scheduledMessages.user_id, id));
      assert.deepEqual(later.map((row) => states.find((state) => state.id === row.id)?.status), ['cancelled', 'pending'], 'what they had scheduled for it');
    }
    assert.deepEqual([await names(org), await leaves(org, org.memberId)], [[], null], 'nobody to decide on');
    await notifyOwnersOfGeneralGuests();
    assert.equal((await notices(org)).length, 0);
  });

  await t.test('someone who puts them back decides: they stay, and leave again with the next change to guest', async () => {
    const org = await workspace();
    assert.equal((await setRole(org, org.memberId, 'guest')).status, 200);
    assert.equal((await ask(org, org.adminId, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: org.memberId })).status, 201);
    assert.equal((await setRole(org, org.memberId, 'guest')).status, 200, 'the role they have');
    assert.deepEqual([await roomsOf(org, org.memberId), await names(org)], [['general'], []]);
    assert.equal((await setRole(org, org.memberId, 'member')).status, 200);
    assert.equal((await setRole(org, org.memberId, 'guest')).status, 200);
    assert.deepEqual(await roomsOf(org, org.memberId), [], 'an earlier choice was about an earlier guest');
    assert.equal((await setRole(org, org.memberId, 'member')).status, 200);
    assert.deepEqual(await roomsOf(org, org.memberId), ['general'], 'a member belongs in it');
  });

  await t.test('a guest who is in it already stays, and someone who is not in it just changes role', async () => {
    const org = await workspace();
    const [ana, away] = [await org.guest('Ana Guest'), await org.person('Away Member', 'member')];
    assert.equal((await setRole(org, ana, 'guest')).status, 200);
    assert.equal(await leaves(org, away), null);
    assert.equal((await setRole(org, away, 'guest')).status, 200);
    assert.deepEqual([await roomsOf(org, ana), await roomsOf(org, away), await names(org)], [['general'], [], ['Ana Guest']]);
  });

  await t.test('joining at the moment the role changes leaves no guest inside', async () => {
    const org = await workspace();
    for (let round = 0; round < 6; round += 1) {
      const id = await org.person(`Joiner ${round}`, 'member');
      const [, change] = await Promise.all([ask(org, id, 'POST', `/api/spaces/${org.generalId}/join`), setRole(org, id, 'guest')]);
      assert.equal(change.status, 200);
      assert.deepEqual(await roomsOf(org, id), [], `round ${round}`);
    }
  });

  await t.test('someone added while their change to guest waits is added as a guest, and that is a choice', async () => {
    const org = await workspace();
    const id = await org.person('Between Roles', 'member');
    const waits = (answer: Promise<unknown>) => Promise.race([answer, new Promise((resolve) => { setTimeout(resolve, 700, 'waits'); })]);
    const { change, added } = await db.transaction(async (tx) => {
      await lockRoomAccessChange(tx, org.orgId, id);
      const change = setRole(org, id, 'guest');
      assert.equal(await waits(change), 'waits');
      const added = ask(org, org.adminId, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: id });
      assert.equal(await waits(added), 'waits');
      return { change, added };
    });
    assert.deepEqual([(await change).status, (await added).status], [200, 201]);
    assert.deepEqual([await roomsOf(org, id), await names(org)], [['general'], []]);
  });

  await t.test('while the maker of the room is gone, an owner takes guests out of it, and nobody else does', async () => {
    const org = await workspace();
    const second = await org.person('Omar Owner', 'owner'); // not in the room
    const [ana, ben] = [await org.guest('Ana Guest'), await org.guest('Ben Guest')];
    const other = randomUUID();
    await db.insert(spaces).values({ id: other, org_id: org.orgId, name: 'client room', type: 'public', created_by: org.ownerId });
    for (const id of [second, ana]) await org.seat(id, other);
    const remove = async (actor: string, target: string, roomId = org.generalId) => {
      const answer = await ask(org, actor, 'DELETE', `/api/spaces/${roomId}/members/${target}`);
      return [answer.status, answer.json.code];
    };
    const removers = async (id: string) => { const { json } = await read(org, id); return [json.can_remove, json.remover_name]; };
    const FORBIDDEN = [403, 'FORBIDDEN'];

    // The maker is here: only they can.
    assert.deepEqual([await remove(second, ana), await removers(second)], [FORBIDDEN, [false, 'Olga Owner']]);

    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, org.orgId), eq(orgMembers.user_id, org.ownerId)));
    assert.deepEqual([await removers(second), await removers(org.adminId)], [[true, null], [false, null]]);
    for (const [actor, target, roomId, why] of [
      [org.adminId, ana, org.generalId, 'an admin'], [org.memberId, ana, org.generalId, 'a member'], [ben, ana, org.generalId, 'a guest'],
      [second, org.memberId, org.generalId, 'someone who is not a guest'], [second, org.adminId, org.generalId, 'an admin as target'],
      [second, ana, other, 'another room'],
    ] as const) assert.deepEqual(await remove(actor, target, roomId), FORBIDDEN, why);

    // An owner elsewhere, with a general room in the same state.
    const elsewhere = await workspace();
    const theirs = await elsewhere.guest('Their Guest');
    await db.update(spaces).set({ created_by: null }).where(eq(spaces.id, elsewhere.generalId));
    assert.deepEqual(await remove(second, theirs, elsewhere.generalId), FORBIDDEN);
    assert.equal((await ask(elsewhere, elsewhere.ownerId, 'DELETE', `/api/spaces/${org.generalId}/members/${ana}`)).status, 403);

    assert.deepEqual(await names(org, second), ['Ana Guest', 'Ben Guest'], 'nobody left by a refused try');
    assert.deepEqual(await remove(second, ana), [200, undefined]);
    assert.deepEqual(await names(org, second), ['Ben Guest']);
    assert.deepEqual(await remove(second, ana), [404, 'NOT_FOUND']);

    // A room that names nobody is the same.
    await db.update(spaces).set({ created_by: null }).where(eq(spaces.id, org.generalId));
    assert.deepEqual(await removers(second), [true, null]);
    assert.deepEqual(await remove(second, ben), [200, undefined]);

    // The maker is back: it is theirs again.
    await db.update(orgMembers).set({ is_active: true }).where(and(eq(orgMembers.org_id, org.orgId), eq(orgMembers.user_id, org.ownerId)));
    await db.update(spaces).set({ created_by: org.ownerId }).where(eq(spaces.id, org.generalId));
    const cleo = await org.guest('Cleo Guest');
    assert.deepEqual([await remove(second, cleo), await remove(org.ownerId, cleo)], [FORBIDDEN, [200, undefined]]);
  });

  await t.test('with other default rooms, only the general one counts, and the others keep nobody waiting', async () => {
    const org = await workspace();
    const room = async (name: string, values: Partial<typeof spaces.$inferInsert>) => {
      const id = randomUUID();
      await db.insert(spaces).values({ id, org_id: org.orgId, name, type: 'public', is_default: true, created_by: null, ...values });
      return id;
    };
    const news = await room('news', {});
    const board = await room('board', { type: 'private', created_at: new Date(Date.now() - 86_400_000) });
    const ana = await org.person('Ana Guest', 'guest');
    for (const id of [news, board]) await org.seat(ana, id);
    assert.deepEqual((await read(org, org.ownerId)).json.guests, []);
    for (const id of [news, board]) assert.equal((await ask(org, org.ownerId, 'DELETE', `/api/spaces/${id}/members/${ana}`)).status, 403);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`deft-general-guests:${org.orgId}`}, 0))`);
      assert.equal(await inTime(notifyOwnersOfGeneralGuests().then(() => 'done')), 'done', 'it does not ask for the workspace\'s lock');
    });
    assert.equal((await notices(org)).length, 0);
    await org.seat(ana);
    await notifyOwnersOfGeneralGuests();
    assert.deepEqual([(await notices(org)).map((row) => row.title), (await read(org, org.ownerId)).json.room.name], [['1 guest can read #general'], 'general']);
  });

  await t.test('a room made by an agent or a system account is the owners\' to look after', async () => {
    for (const kind of ['agent', 'system'] as const) {
      const org = await workspace();
      const maker = await org.person('Room Maker', 'admin');
      await db.update(users).set({ kind }).where(eq(users.id, maker));
      await db.update(spaces).set({ created_by: maker }).where(eq(spaces.id, org.generalId));
      const ana = await org.guest('Ana Guest');
      const [owner, admin] = [await read(org, org.ownerId), await read(org, org.adminId)];
      assert.deepEqual([owner.json.can_remove, owner.json.remover_name, admin.json.can_remove, admin.json.remover_name], [true, null, false, null], kind);
      const path = `/api/spaces/${org.generalId}/members/${ana}`;
      assert.equal((await ask(org, org.adminId, 'DELETE', path)).status, 403, kind);
      assert.equal((await ask(org, org.ownerId, 'DELETE', path)).status, 200, kind);
    }
  });

  await t.test('a guest an agent adds is still to be decided on', async () => {
    const org = await workspace();
    const helper = await org.person('Helper', 'member');
    await db.update(users).set({ kind: 'agent' }).where(eq(users.id, helper));
    await org.seat(helper);
    const asked = await org.person('Asked In', 'guest');
    assert.equal((await ask(org, helper, 'POST', `/api/spaces/${org.generalId}/members`, { user_id: asked })).status, 201);
    assert.deepEqual(await names(org), ['Asked In']);
  });

  await t.test('an agent with the role guest is not a guest here', async () => {
    const org = await workspace();
    const helper = await org.guest('Helper');
    await db.update(users).set({ kind: 'agent' }).where(eq(users.id, helper));
    await db.update(spaces).set({ created_by: null }).where(eq(spaces.id, org.generalId));
    assert.deepEqual(await names(org), []);
    const answer = await ask(org, org.ownerId, 'DELETE', `/api/spaces/${org.generalId}/members/${helper}`);
    assert.deepEqual([answer.status, answer.json.code], [403, 'FORBIDDEN']);
    assert.equal((await db.select().from(spaceMembers).where(and(eq(spaceMembers.space_id, org.generalId), eq(spaceMembers.user_id, helper)))).length, 1);
  });

  await t.test('a refused caller is answered at once, and a hidden room as one that does not exist', async () => {
    const org = await workspace();
    const second = await org.person('Omar Owner', 'owner');
    await org.seat(second);
    const ana = await org.guest('Ana Guest');
    const hidden = randomUUID();
    await db.insert(spaces).values({ id: hidden, org_id: org.orgId, name: 'quiet room', type: 'private', created_by: org.ownerId });
    await org.seat(ana, hidden);
    const remove = (actor: string, roomId = org.generalId, target = ana) => ask(org, actor, 'DELETE', `/api/spaces/${roomId}/members/${target}`);
    await db.transaction(async (tx) => {
      await lockRoomAccessChange(tx, org.orgId, ana);
      for (const actor of [org.adminId, org.memberId, second]) {
        const answer = await inTime(remove(actor));
        assert.deepEqual([answer?.status, answer?.json.code], [403, 'FORBIDDEN'], 'it does not wait for the lock');
      }
      const [unseen, missing] = [await inTime(remove(second, hidden)), await inTime(remove(second, randomUUID()))];
      assert.equal(unseen?.status, 403);
      assert.deepEqual(unseen, missing);
    });
  });

  await t.test('an owner whose role changes while the removal waits is refused', async () => {
    const org = await workspace();
    const second = await org.person('Omar Owner', 'owner');
    await org.seat(second);
    const ana = await org.guest('Ana Guest');
    await db.update(spaces).set({ created_by: null }).where(eq(spaces.id, org.generalId));
    const removal = await db.transaction(async (tx) => {
      await lockRoomAccessChange(tx, org.orgId, ana);
      const answer = ask(org, second, 'DELETE', `/api/spaces/${org.generalId}/members/${ana}`);
      assert.equal(await Promise.race([answer, new Promise((resolve) => { setTimeout(resolve, 1_000, 'waits'); })]), 'waits');
      await tx.update(orgMembers).set({ role: 'member' }).where(and(eq(orgMembers.org_id, org.orgId), eq(orgMembers.user_id, second)));
      return { answer };
    });
    const { status, json } = await removal.answer;
    assert.deepEqual([status, json.code], [403, 'FORBIDDEN']);
    assert.deepEqual(await names(org), ['Ana Guest']);
  });

  await t.test('a notice that cannot be passed on does not stop the others', async () => {
    const org = await workspace();
    const second = await org.person('Omar Owner', 'owner');
    await org.guest('Ana Guest');
    unreachable.add(org.ownerId);
    await notifyOwnersOfGeneralGuests();
    const items = await db.select().from(attentionItems).where(eq(attentionItems.org_id, org.orgId));
    assert.deepEqual(items.map((item) => item.user_id), [second]);
    assert.equal((await notices(org)).length, 2);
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

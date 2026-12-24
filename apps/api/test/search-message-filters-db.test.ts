/**
 * Message search with filters: a person, a room, and days in the reader's time
 * zone, with or without words, and the suggestions behind them.
 *
 * A filter never widens what is readable, and one that names a room or a
 * person the reader can't see answers exactly like one that doesn't exist.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/search-message-filters-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { startOfDay } from '../src/lib/message-search-filters.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
const rooms = { dm: randomUUID(), open: randomUUID(), elsewhere: randomUUID() };
const extra = { twinA: '', twinB: '', stranger: '', left: '', removed: '' };

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const sit = (space: string, user: string) => q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, user]);

async function say(space: string, user: string, content: string, at = '2026-05-10 12:00:00', i: { parent?: string; deleted?: boolean; org?: string } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, parent_id, is_deleted) VALUES ($1, $2, $3, $4, $5, $6::timestamp, $7, $8)`,
    [id, i.org ?? fx.orgId, space, user, content, at, i.parent ?? null, i.deleted === true]);
  return id;
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('message-filters', { routes: [{ path: '/api/search', app: searchRoutes }] });
  const { member, member2, owner, outsider } = fx.people;
  await q("UPDATE spaces SET name = 'team room' WHERE id = $1", [fx.spaces.team]);
  await q("UPDATE spaces SET name = 'other room' WHERE id = $1", [fx.spaces.other]);
  for (const [id, name, type, org] of [[rooms.dm, 'DM', 'dm', fx.orgId], [rooms.open, 'open room', 'public', fx.orgId], [rooms.elsewhere, 'elsewhere room', 'public', fx.otherOrgId]]) {
    await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, org, name, type, owner]);
  }
  await sit(rooms.dm, member); await sit(rooms.dm, member2); await sit(rooms.elsewhere, outsider);
  for (const key of ['twinA', 'twinB', 'stranger', 'left', 'removed'] as const) extra[key] = await fx.addPerson();
  await q("UPDATE users SET name = 'Asha Rao' WHERE id = ANY($1::text[])", [[extra.twinA, extra.twinB]]);
  await q("UPDATE users SET name = 'Strange Person' WHERE id = $1", [extra.stranger]);
  await q("UPDATE users SET name = 'Lefty Person' WHERE id = $1", [extra.left]);
  await q("UPDATE users SET name = 'Removed Person' WHERE id = $1", [extra.removed]);
  await q('UPDATE org_members SET is_active = false WHERE user_id = $1', [extra.removed]);
  await sit(fx.spaces.team, extra.twinA);
});

after(async () => {
  try {
    if (fx) {
      await q('DELETE FROM messages WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
      await fx.teardown();
    }
  } finally {
    await closeDb();
  }
});

async function get(userId: string, path: string, status = 200): Promise<any> {
  const res = await fx.request(userId, 'GET', path);
  const text = await res.text();
  assert.equal(res.status, status, `${path}: ${text}`);
  return JSON.parse(text);
}
const params = (p: Record<string, string>) => new URLSearchParams(p).toString();
const list = async (userId: string, p: Record<string, string>) => (await get(userId, `/api/search/messages?${params(p)}`)).messages.map((m: { id: string }) => m.id);
const suggest = async (userId: string, kind: 'from' | 'in', text = '') => (await get(userId, `/api/search/suggestions?${params({ kind, q: text })}`)).items as
  Array<{ id: string; name: string; kind: string; detail: string | null; match: string }>;

test('filters without words list matching messages, newest first, threads and direct messages included', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  const root = await say(fx.spaces.team, member, 'first point', '2026-05-01 09:00:00');
  const reply = await say(fx.spaces.team, member2, 'a reply', '2026-05-01 10:00:00', { parent: root });
  const direct = await say(rooms.dm, member2, 'just us', '2026-05-01 11:00:00');
  await say(fx.spaces.team, member2, 'taken back', '2026-05-01 12:00:00', { deleted: true });
  const hidden = await say(fx.spaces.other, member2, 'behind the door', '2026-05-01 13:00:00');

  assert.deepEqual(await list(member, { author_id: member2 }), [direct, reply]);
  assert.deepEqual(await list(member2, { author_id: member2 }), [hidden, direct, reply]);
  assert.deepEqual(await list(guest, { author_id: member2 }), [reply], 'never someone else’s direct messages');
  assert.deepEqual(await list(member, { space_id: fx.spaces.team }), [reply, root]);
  assert.deepEqual(await list(member, { space_id: fx.spaces.team, author_id: member }), [root]);
  assert.deepEqual(await list(member, { q: 'REPLY', author_id: member2 }), [reply]);
  assert.deepEqual(await list(member, { q: '   ', author_id: member2 }), [direct, reply], 'spaces are no words');

  const all = await get(member, `/api/search?${params({ author_id: member2 })}`);
  assert.deepEqual(all.messages.map((m: { id: string }) => m.id), [direct, reply]);
  await q("UPDATE spaces SET name = 'reply room' WHERE id = $1", [rooms.open]);
  const worded = await get(member, `/api/search?${params({ q: 'reply', author_id: member2 })}`);
  assert.deepEqual(worded.messages.map((m: { id: string }) => m.id), [reply]);
  assert.ok((await get(member, '/api/search?q=reply')).spaces.length > 0, 'without a filter the room is found');
  for (const [group, rows] of Object.entries(worded)) if (Array.isArray(rows) && group !== 'messages') assert.deepEqual(rows, [], `only messages: ${group}`);
  await q("UPDATE spaces SET name = 'open room' WHERE id = $1", [rooms.open]);
});

test('spaces around the words are no part of them', { skip }, async () => {
  const { member } = fx.people;
  const ready = await say(fx.spaces.team, member, 'Ready for launch', '2026-04-01 09:00:00');
  const loud = await say(fx.spaces.team, member, 'launch!', '2026-04-01 10:00:00');
  const ids = async (p: Record<string, string>) => (await get(member, `/api/search?${params(p)}`)).messages.map((m: { id: string }) => m.id);
  for (const q of ['launch', 'launch ', '  launch  ']) {
    assert.deepEqual(await list(member, { q }), [loud, ready], JSON.stringify(q));
    assert.deepEqual(await list(member, { q, author_id: member }), [loud, ready], JSON.stringify(q));
    assert.deepEqual(await ids({ q }), [loud, ready], JSON.stringify(q));
    assert.deepEqual(await ids({ q, author_id: member }), [loud, ready], JSON.stringify(q));
  }
  assert.deepEqual(await list(member, { q: 'for launch ' }), [ready], 'a space between words still counts');
});

test('more results keep the filters', { skip }, async () => {
  const { member, member2 } = fx.people;
  const mine: string[] = [];
  for (let i = 0; i < 13; i += 1) {
    mine.unshift(await say(fx.spaces.team, member, `page ${i}`, `2026-06-01 10:${String(i).padStart(2, '0')}:00`));
    await say(fx.spaces.team, member2, `page ${i}`, `2026-06-01 10:${String(i).padStart(2, '0')}:30`);
  }
  const base = params({ author_id: member, space_id: fx.spaces.team, after: '2026-06-01', before: '2026-06-01', tz: 'UTC' });
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await get(member, `/api/search/messages?${base}&limit=5${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...page.messages.map((m: { id: string }) => m.id));
    cursor = page.next_cursor;
  } while (cursor);
  assert.deepEqual(seen, mine);
  const first = await get(member, `/api/search?${base}`);
  assert.deepEqual(first.messages.map((m: { id: string }) => m.id), mine.slice(0, 10));
  assert.equal(typeof first.messages_next_cursor, 'string');
});

test('before and after hold both days whole, in the reader’s time zone', { skip }, async () => {
  const { member } = fx.people;
  const at = (time: string) => say(rooms.dm, member, 'clock', time);
  // 10 July in Kolkata (UTC+5:30) runs from 18:30 on the 9th to 18:30 on the 10th, UTC.
  const early = await at('2026-07-09 18:29:59.999999');
  const first = await at('2026-07-09 18:30:00');
  const last = await at('2026-07-10 18:29:59.999999');
  const late = await at('2026-07-10 18:30:00');
  const day = (p: Record<string, string>) => list(member, { space_id: rooms.dm, q: 'clock', ...p });
  assert.deepEqual(await day({ after: '2026-07-10', before: '2026-07-10', tz: 'Asia/Kolkata' }), [last, first]);
  assert.deepEqual(await day({ after: '2026-07-10', tz: 'Asia/Kolkata' }), [late, last, first]);
  assert.deepEqual(await day({ before: '2026-07-10', tz: 'Asia/Kolkata' }), [last, first, early]);
  assert.deepEqual(await day({ after: '2026-07-10', before: '2026-07-10', tz: 'UTC' }), [late, last]);
  assert.deepEqual(await day({ after: '2026-07-11', before: '2026-07-10', tz: 'UTC' }), []);
  await q("UPDATE users SET timezone = 'Asia/Kolkata' WHERE id = $1", [member]);
  assert.deepEqual(await day({ after: '2026-07-10', before: '2026-07-10' }), [last, first], 'the zone of the account when none is given');
});

test('the start of a day, clock changes included', () => {
  const start = (day: string, zone: string) => startOfDay(day, zone).toISOString();
  assert.equal(start('2026-07-10', 'UTC'), '2026-07-10T00:00:00.000Z');
  assert.equal(start('2026-03-08', 'America/New_York'), '2026-03-08T05:00:00.000Z');
  assert.equal(start('2026-03-09', 'America/New_York'), '2026-03-09T04:00:00.000Z', 'a day of 23 hours');
  assert.equal(start('2026-11-02', 'America/New_York'), '2026-11-02T05:00:00.000Z', 'after a day of 25 hours');
  assert.equal(start('2018-11-04', 'America/Sao_Paulo'), '2018-11-04T03:00:00.000Z', 'a day that starts at 01:00');
  assert.equal(start('2026-01-01', 'Pacific/Kiritimati'), '2025-12-31T10:00:00.000Z');
  assert.equal(start('2026-01-01', 'Etc/GMT+12'), '2026-01-01T12:00:00.000Z');
});

test('a room or person the reader can’t see answers like one that doesn’t exist', { skip }, async () => {
  const { member, member2, guest, outsider, owner } = fx.people;
  await say(fx.spaces.other, member2, 'sealed', '2026-08-01 10:00:00');
  await say(rooms.open, member2, 'open to members', '2026-08-01 10:00:00');
  await say(rooms.elsewhere, outsider, 'far away', '2026-08-01 10:00:00', { org: fx.otherOrgId });
  // The stranger wrote in the guest's room and left it: the guest reads the message, but no longer sees them.
  await sit(fx.spaces.team, extra.left);
  const old = await say(fx.spaces.team, extra.left, 'goodbye', '2026-08-01 10:00:00');
  assert.deepEqual(await list(guest, { author_id: extra.left }), [old]);
  await fx.removeSpaceMember(fx.spaces.team, extra.left);

  const same = async (person: string, over: Record<string, string>) => {
    const key = Object.keys(over)[0]!;
    for (const words of [{}, { q: 'e' }] as Array<Record<string, string>>) for (const route of ['/api/search/messages', '/api/search']) {
      const answer = await get(person, `${route}?${params({ ...words, ...over })}`);
      assert.deepEqual(answer, await get(person, `${route}?${params({ ...words, [key]: randomUUID() })}`), `${route} ${key}`);
    }
  };
  for (const person of [member, owner, fx.people.admin, guest]) await same(person, { space_id: fx.spaces.other });
  for (const person of [member, guest]) await same(person, { space_id: rooms.elsewhere });
  await same(guest, { space_id: rooms.open });
  await same(owner, { space_id: rooms.dm });
  await same(guest, { author_id: extra.left });
  await same(guest, { author_id: extra.stranger });
  await same(member, { author_id: outsider });
  await same(outsider, { author_id: member2 });
  assert.equal((await list(member, { space_id: rooms.open })).length, 1, 'a member reads a public room before joining');
  assert.deepEqual(await list(member, { author_id: extra.left }), [old]);

  assert.ok((await list(guest, { space_id: fx.spaces.team })).length > 0);
  await fx.removeSpaceMember(fx.spaces.team, guest);
  await same(guest, { space_id: fx.spaces.team });
  await sit(fx.spaces.team, guest);
});

test('filters that are not valid are the caller’s error', { skip }, async () => {
  const { member } = fx.people;
  for (const bad of ['after=2026-02-30', 'before=2026-2-3', 'after=yesterday', 'after=0000-01-01', 'before=9999-12-31', 'after=', 'after=2026-01-01&tz=Mars/Base',
    'author_id=a%00b', `space_id=${'x'.repeat(300)}`, 'date_from=never', 'date_to=never',
    'date_from=0000-06-01', 'date_to=-000100-01-01T00:00:00Z', 'date_from=%2B010000-01-01T00:00:00Z', 'date_to=%2B275760-09-13T00:00:00Z', 'date_from=0999-12-31T23:59:59Z', 'date_to=3000-01-01']) {
    for (const route of ['/api/search/messages', '/api/search']) {
      const answer = await get(member, `${route}?q=x&${bad}`, 400);
      assert.equal(answer.code, 'VALIDATION_ERROR', bad);
      assert.equal(typeof answer.error, 'string');
    }
  }
  for (const good of ['date_from=1000-01-01T00:00:00Z', 'date_to=2999-12-31T23:59:59Z', 'date_from=2026-05-01']) {
    await get(member, `/api/search/messages?q=x&${good}`);
  }
  assert.deepEqual(await get(member, '/api/search/messages?q=&tz=UTC'), { messages: [], next_cursor: null }, 'a time zone is not a filter');
});

test('people are suggested only to someone who can see them, and namesakes are told apart', { skip }, async () => {
  const { member, guest, owner, admin, outsider } = fx.people;
  for (const person of [owner, admin, member]) {
    const twins = await suggest(person, 'from', 'asha rao');
    assert.deepEqual(twins.map((t) => t.id).sort(), [extra.twinA, extra.twinB].sort());
    assert.ok(twins.every((t) => t.match === 'exact' && /@/.test(t.detail!)));
    assert.notEqual(twins[0]!.detail, twins[1]!.detail);
    assert.equal((await suggest(person, 'from', 'strange'))[0]!.id, extra.stranger);
  }
  assert.equal((await suggest(member, 'from', 'rao'))[0]!.match, 'word');
  assert.equal((await suggest(member, 'from', 'ash'))[0]!.match, 'part');
  assert.equal((await suggest(member, 'from', '@Asha Rao'))[0]!.match, 'exact');
  assert.deepEqual(await suggest(member, 'from', 'Removed Person'), [], 'nobody removed from the workspace');
  assert.deepEqual(await suggest(member, 'from', '%'), []);
  const agent = (await suggest(member, 'from', 'agentUser'))[0]!;
  assert.equal(agent.kind, 'agent');
  assert.ok(!/@.*\./.test(agent.detail ?? ''), 'no address for an agent');

  const seen = await suggest(guest, 'from', 'asha rao');
  assert.deepEqual(seen.map((s) => [s.id, s.detail]), [[extra.twinA, 'In #team room']], 'by a room they share, never by address');
  for (const text of ['strange', 'lefty', 'drives.test']) assert.deepEqual(await suggest(guest, 'from', text), [], text);
  for (const name of ['Asha', 'member']) assert.deepEqual((await suggest(outsider, 'from', name)).filter((s) => s.id !== outsider), []);
  assert.ok((await suggest(member, 'from')).length > 0, 'some people before anything is typed');
  assert.ok((await suggest(member, 'from')).length <= 8);
});

test('rooms are suggested only to someone who can read them', { skip }, async () => {
  const { member, member2, guest, owner, admin, outsider } = fx.people;
  const names = async (person: string, text = 'room') => (await suggest(person, 'in', text)).map((s) => s.name);
  assert.deepEqual(await names(member), ['open room', 'team room']);
  assert.deepEqual(await names(member2), ['open room', 'other room', 'team room']);
  for (const person of [owner, admin]) assert.deepEqual(await names(person), ['open room', 'team room'], 'a private room only to those in it');
  assert.deepEqual(await names(guest), ['team room']);
  assert.deepEqual(await names(outsider), ['elsewhere room']);
  assert.deepEqual(await names(member, 'DM'), [], 'direct messages are not rooms');
  assert.equal((await suggest(member, 'in', '#Team Room'))[0]!.match, 'exact');
  const twin = randomUUID();
  await q("INSERT INTO spaces (id, org_id, name, type, created_by, created_at) VALUES ($1, $2, 'open room', 'public', $3, '2020-01-02')", [twin, fx.orgId, owner]);
  const same = await suggest(member, 'in', 'open room');
  assert.equal(same.length, 2);
  assert.notEqual(same[0]!.detail, same[1]!.detail);
  await q('UPDATE spaces SET is_archived = true WHERE id = $1', [twin]);
  assert.equal((await suggest(member, 'in', 'open room')).length, 1);
  await get(member, '/api/search/suggestions?kind=has&q=x', 400);
  await get(member, '/api/search/suggestions?q=x', 400);
  await get(member, '/api/search/suggestions?kind=in&q=%00', 400);
  await get(member, `/api/search/suggestions?kind=in&q=${'x'.repeat(500)}`, 400);
});

test('a paused agent is in neither a name’s details nor a room’s count', { skip }, async () => {
  const { member, member2, owner } = fx.people;
  const [paused, working] = [randomUUID(), randomUUID()];
  const sleeper = await fx.addPerson({ kind: 'agent', agentEmployeeId: paused });
  const helper = await fx.addPerson({ kind: 'agent', agentEmployeeId: working });
  await q("UPDATE users SET name = 'Helper Robot' WHERE id = $1", [helper]);
  await q("UPDATE agent_employees SET slug = 'helper-now' WHERE id = $1", [working]);
  await q("UPDATE agent_employees SET is_active = false, slug = 'helper-before' WHERE id = $1", [paused]);
  const room = randomUUID();
  await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'robot workshop', 'private', $3)", [room, fx.orgId, owner]);
  for (const user of [member, member2, sleeper, helper, extra.removed]) await sit(room, user);

  assert.deepEqual((await suggest(member, 'in', 'robot workshop')).map((s) => s.detail), ['Private · 3 members']);
  assert.deepEqual((await suggest(member, 'from', 'helper robot')).map((s) => [s.id, s.detail]), [[helper, '@helper-now']]);
  // The same agent with an earlier, paused setup: only the working one is named.
  await q('UPDATE agent_employees SET user_id = $1 WHERE id = $2', [helper, paused]);
  await q("UPDATE agent_employees SET slug = 'helper-today' WHERE id = $1", [working]);
  assert.deepEqual((await suggest(member, 'from', 'helper robot')).map((s) => [s.id, s.detail]), [[helper, '@helper-today']]);
});

test('an agent’s key opens none of the search routes', { skip }, async () => {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/search', searchRoutes);
  for (const path of ['/api/search?q=x', '/api/search/messages?q=x', '/api/search/suggestions?kind=from']) {
    const res = await app.request(path, { headers: { authorization: 'Bearer deft_agent_0123456789abcdef' } });
    assert.equal(res.status, 401, path);
  }
});

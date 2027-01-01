/**
 * The Inbox list's page (GET /api/attention, routes/attention.ts):
 *
 * - Over both lanes (the rows sorted first, the rule run on them until the
 *   page is full) and in one lane, it holds the rows, order and cursors of the
 *   statement with the rule in its WHERE, for a guest, a member, an admin and
 *   the owner, across every cursor.
 * - Its one kept re-read checks the page rows, and the cursor names only a
 *   row it kept. It resolves only page rows hydration kept, as before: an
 *   approval hydration dropped is checked, never written. The lookahead row
 *   only tells whether there is a next page; it is never written.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-page-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { attentionItems } from '@deft/db/schema';
import { closeDb } from '../src/lib/db.js';
import { readAttentionWithSourceTypes, visibleAttentionCondition } from '../src/lib/attention.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), guest: randomUUID() };
const roles: Record<string, string> = { [people.owner]: 'owner', [people.admin]: 'admin', [people.member]: 'member', [people.guest]: 'guest' };
const rooms = { pub: randomUUID(), priv: randomUUID(), guestRoom: randomUUID() };
const roomMembers: Record<string, string[]> = {
  [rooms.pub]: [people.owner, people.member],
  [rooms.priv]: [people.admin, people.member, people.guest],
  [rooms.guestRoom]: [people.owner, people.guest],
};
const messageIn: Record<string, string> = {};
let goneMessage = '';
const drives = { open: randomUUID(), private: randomUUID() };
const docs = { open: randomUUID(), private: randomUUID(), guestShared: randomUUID() };
let client: pg.Client | undefined;
let seeded = false;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const OPEN = ['open_unseen', 'open_seen', 'acknowledged'];
const STATES = ['open_unseen', 'open_seen', 'acknowledged', 'snoozed', 'resolved'];
const LANES = ['needs_you', 'updates'];

/** One Hono app per viewer, as the API mounts the route. */
async function requestPage(userId: string, path: string) {
  const { attentionRoutes } = await import('../src/routes/attention.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: userId, org_id: orgId, role: roles[userId] });
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  return app.request(path);
}

async function get(userId: string, path = '/api/attention?limit=50') {
  const response = await requestPage(userId, path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as {
    items: Array<{ id: string }>; counts: Record<string, { count: number; unseen: number }>; next_cursor: string | null;
  };
}

/** The page statement the route ran before (the rule in its WHERE), as ids, and its cursor rule. */
async function previousPage(userId: string, limit: number, states: string[], cursor: { at: Date; id: string } | null, lane?: string) {
  const pageWhere = and(
    eq(attentionItems.org_id, orgId), eq(attentionItems.user_id, userId), inArray(attentionItems.state, states),
    lane ? eq(attentionItems.lane, lane) : sql`true`,
    cursor ? sql`(${attentionItems.last_event_at}, ${attentionItems.id}) < (${cursor.at}, ${cursor.id})` : sql`true`,
  );
  const rows = await readAttentionWithSourceTypes(pageWhere, (tx, sourceTypes) => tx.select().from(attentionItems)
    .where(and(pageWhere, visibleAttentionCondition(userId, sourceTypes)))
    .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(limit + 1));
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    ids: page.map((row) => row.id),
    next: rows.length > limit && last
      ? Buffer.from(JSON.stringify({ at: last.last_event_at.toISOString(), id: last.id })).toString('base64url') : null,
  };
}

/**
 * While `run` runs, right after the first statement the app sends that matches
 * `match` returns (and before the app sees its rows), `action` runs on this
 * file's own client and commits: a second connection's change landing between
 * two of the app's statements.
 */
async function afterStatement(match: RegExp, action: () => Promise<unknown>, run: () => Promise<unknown>) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  let fired = false;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : first?.text ?? '';
    if (this === client || fired || !match.test(text)) return original.apply(this, args);
    fired = true;
    const last = args.at(-1);
    if (typeof last === 'function') {
      const callback = last as (error: unknown, result?: unknown) => void;
      args[args.length - 1] = (error: unknown, result: unknown) => {
        action().then(() => callback(error, result), (failure: unknown) => callback(failure));
      };
      return original.apply(this, args);
    }
    return (original.apply(this, args) as Promise<unknown>).then(async (result) => {
      await action();
      return result;
    });
  };
  try { await run(); } finally { proto.query = original; }
  assert.ok(fired, `a statement matching ${match} ran`);
}

let itemCounter = 0;
async function item(userId: string, sourceType: string, sourceId: string, metadata: Record<string, unknown> = {}, options: { lane?: string; state?: string; at?: Date | string } = {}) {
  const id = randomUUID();
  itemCounter += 1;
  const state = options.state ?? STATES[itemCounter % STATES.length]!;
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title,metadata,last_event_at)
    VALUES($1,$2,$3,'test',$4,$5,$1,$6,$7,'item',$8::jsonb,$9)`,
  [id, orgId, userId, options.lane ?? LANES[itemCounter % 2], state, sourceType, sourceId, JSON.stringify(metadata),
    // Some items share a time, so the id breaks the tie in the page's order.
    options.at ?? new Date(Date.UTC(2026, 11, 1) + Math.floor(itemCounter / 3) * 60_000)]);
  return id;
}

/** A member with nothing in the Inbox yet, for one test. */
async function newMember(name: string) {
  const id = randomUUID();
  roles[id] = 'member';
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), orgId, id]);
  return id;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Inbox page', `inbox-page-${orgId}`]);
  seeded = true;
  for (const [name, id] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, roles[id]]);
  }
  for (const [name, id] of Object.entries(rooms)) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `room-${name}`, name === 'pub' ? 'public' : 'private', people.owner]);
    for (const member of roomMembers[id]!) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
    messageIn[id] = randomUUID();
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [messageIn[id], orgId, id, roomMembers[id]![0]]);
  }
  goneMessage = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted) VALUES($1,$2,$3,$4,'gone',true)", [goneMessage, orgId, rooms.priv, people.member]);
  await q(`INSERT INTO drives(id,org_id,name,kind,default_role,created_by) VALUES($1,$3,'Open','open','view',$4),($2,$3,'Private','private',NULL,$4)`,
    [drives.open, drives.private, orgId, people.owner]);
  for (const [id, drive] of [[docs.open, drives.open], [docs.private, drives.private], [docs.guestShared, drives.private]]) {
    await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,size_bytes,created_by)
      VALUES($1,$2,$3,'doc','{"type":"doc","content":[]}'::jsonb,'',0,$4)`, [id, orgId, drive, people.owner]);
  }
  await q(`INSERT INTO document_shares(id,org_id,document_id,principal_type,principal_id,role,shared_by) VALUES($1,$2,$3,'user',$4,'view',$5)`,
    [randomUUID(), orgId, docs.guestShared, people.guest, people.owner]);

  // Every person gets items naming every room's message, the deleted one, every document, and notices
  // naming rooms and documents; repeated so both lanes and every state hold some, visible and hidden.
  for (const person of Object.values(people)) {
    for (let round = 0; round < 3; round += 1) {
      for (const room of Object.values(rooms)) {
        await item(person, 'message', messageIn[room]!);
        await item(person, 'notification', randomUUID(), { legacy_notification_id: randomUUID(), space_id: room });
        await item(person, 'task', randomUUID(), { legacy_notification_id: randomUUID(), message_id: messageIn[room] });
      }
      await item(person, 'message', goneMessage);
      for (const document of Object.values(docs)) {
        await item(person, 'document', document);
        await item(person, 'notification', randomUUID(), { legacy_notification_id: randomUUID(), document_id: document });
      }
      await item(person, 'calendar', randomUUID());
    }
    // One open item no rule hides, for the resolve step.
    await item(person, 'calendar', randomUUID(), {}, { state: 'open_seen' });
  }
});

after(async () => {
  try {
    if (seeded && client) {
      for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'agent_action_approvers', 'agent_actions', 'notifications', 'messages', 'document_shares', 'documents', 'drive_members', 'drives']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      }
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
      for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      await q('DELETE FROM orgs WHERE id=$1', [orgId]);
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.keys(roles)]);
    }
  } finally {
    await client?.end().catch(() => undefined);
    await closeDb();
  }
});

test('the page over both lanes holds the rows, order and cursors of the statement with the rule in its WHERE', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const walk = async (viewer: string, state: string, states: readonly string[], limit: number, lane?: string) => {
    let cursor: string | null = null;
    let decoded: { at: Date; id: string } | null = null;
    const name = `${roles[viewer]} ${lane ?? 'both lanes'} ${state} limit ${limit}`;
    for (let page = 0; page < 40; page += 1) {
      const served = await get(viewer, `/api/attention?limit=${limit}&state=${state}${lane ? `&lane=${lane}` : ''}${cursor ? `&cursor=${cursor}` : ''}`);
      const expected = await previousPage(viewer, limit, [...states], decoded, lane);
      assert.deepEqual(served.items.map((row) => row.id), expected.ids, `${name} page ${page}`);
      assert.equal(served.next_cursor, expected.next, `${name} page ${page}: cursor`);
      if (!served.next_cursor) return;
      cursor = served.next_cursor;
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { at: string; id: string };
      decoded = { at: new Date(parsed.at), id: parsed.id };
    }
    assert.fail(`${name}: ended within 40 pages`);
  };
  for (const viewer of [people.guest, people.member, people.owner, people.admin]) {
    for (const [state, states] of [['open', OPEN], ['all', [...STATES, 'expired', 'superseded']], ['resolved,snoozed', ['resolved', 'snoozed']]] as const) {
      for (const limit of [1, 4, 50]) await walk(viewer, state, states, limit);
    }
    // One lane: the statement with the rule in its WHERE, in the lane index's order.
    await walk(viewer, 'open', OPEN, 4, 'needs_you');
  }
});

test('the page re-read resolves only page rows hydration kept, never the lookahead row, and its cursor names only a row it kept', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  const stored = async (id: string) => (await q('SELECT state, resolution FROM attention_items WHERE id=$1', [id])).rows[0];
  const cases: Array<[string, number[]]> = [
    ['(a) the page row A loses access', [0]],
    ['(b) only the lookahead row B loses access', [1]],
    ['(c) both lose access', [0, 1]],
  ];
  for (const [name, lose] of cases) {
    // A (newer) then B, each a message in its own private room.
    const person = await newMember(`walker ${name}`);
    const at = [new Date(Date.UTC(2026, 10, 2)), new Date(Date.UTC(2026, 10, 1))];
    const roomsOf: string[] = [];
    const items: string[] = [];
    for (const [index, when] of at.entries()) {
      const room = randomUUID();
      roomsOf.push(room);
      await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [room, orgId, `walk-${index}-${room}`, person]);
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, person]);
      const message = randomUUID();
      await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [message, orgId, room, person]);
      items.push(await item(person, 'message', message, {}, { lane: 'updates', state: 'open_unseen', at: when }));
    }
    const [a, b] = items as [string, string];
    // The access goes between the page statement and the re-read. The page statement (both lanes) is the one
    // whose fenced subquery of sorted rows ends `offset 0) "attention_items"`; the rule's own subqueries end in OFFSET 0 too.
    let served!: Awaited<ReturnType<typeof get>>;
    await afterStatement(/offset 0\)\s*"attention_items"/,
      () => q('DELETE FROM space_members WHERE user_id=$1 AND space_id = ANY($2::text[])', [person, lose.map((index) => roomsOf[index])]),
      async () => { served = await get(person, '/api/attention?limit=1'); });
    assert.deepEqual(served.items.map((row) => row.id), lose.includes(0) ? [] : [a], `${name}: shown`);
    assert.ok(served.next_cursor, `${name}: the page statement found a row after the page, so the walk goes on`);
    assert.deepEqual(decode(served.next_cursor!), lose.includes(0)
      ? { retry: 1 }
      : { at: at[0]!.toISOString(), id: a }, `${name}: the cursor`);
    // The page row A is resolved when it lost access, as at the base; the lookahead B is not re-read, never written.
    for (const [index, id] of items.entries()) {
      assert.deepEqual({ ...await stored(id) }, index === 0 && lose.includes(0)
        ? { state: 'resolved', resolution: 'source_access_removed' }
        : { state: 'open_unseen', resolution: null }, `${name}: ${index === 0 ? 'A' : 'B'} as stored`);
    }
    // The walk goes on from there, shows every row still visible, and ends.
    const next = await get(person, `/api/attention?limit=1&cursor=${served.next_cursor}`);
    assert.deepEqual(next.items.map((row) => row.id), lose.includes(1) ? [] : [b], `${name}: the next page`);
    assert.equal(next.next_cursor, null, `${name}: the walk ends`);
  }
});

test('an approval hydration drops (its action deleted, or its reviewer no longer in the room) is checked for the cursor only: never shown, never written', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  const stored = async (id: string) => ({
    ...(await q('SELECT state, resolution, version FROM attention_items WHERE id=$1', [id])).rows[0],
    events: (await q('SELECT count(*)::int AS n FROM attention_events WHERE attention_item_id=$1', [id])).rows[0]!.n as number,
  });
  type Setup = { person: string; action: string; anchor: string };
  const cases: Array<[string, (setup: Setup) => Promise<unknown>]> = [
    ['(a) its action is deleted', ({ action }) => q('DELETE FROM agent_actions WHERE id=$1', [action])],
    ['(b) its reviewer leaves the room the action is anchored in; the action stays',
      ({ anchor, person }) => q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [anchor, person])],
  ];
  for (const [name, revoke] of cases) {
    const person = await newMember(`reviewer ${name}`);
    const room = async (content: string) => {
      const id = randomUUID();
      await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [id, orgId, `room-${id}`, person]);
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, person]);
      const message = randomUUID();
      await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [message, orgId, id, person, content]);
      return { id, message };
    };
    // An action this person asked for, anchored in a private room they are in: theirs to review.
    const anchor = await room('@Defty please');
    const action = randomUUID();
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source,message_id)
      VALUES($1,$2,$3,'create_task','{"title":"Hidden approval"}'::jsonb,'quick','pending','mention',$4)`, [action, orgId, person, anchor.message]);
    // An older message item in another room: the lookahead row behind the approval.
    const other = await room('hello');
    const older = await item(person, 'message', other.message, {}, { lane: 'updates', state: 'open_unseen', at: new Date(Date.UTC(2026, 10, 1)) });
    // The back-fill raises the approval item; it is shown while it is theirs.
    await get(person);
    const raised = (await q(`SELECT id FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_type='agent_action' AND source_id=$3`,
      [orgId, person, action])).rows;
    assert.equal(raised.length, 1, `${name}: the back-fill raised one approval item`);
    const approval = raised[0]!.id as string;
    assert.deepEqual((await get(person, '/api/attention?limit=1')).items.map((row) => row.id), [approval], `${name}: shown while theirs`);
    const before = await stored(approval);

    // The change lands between the page statement and hydration: hydration drops the approval, and the re-read checks it.
    let served!: Awaited<ReturnType<typeof get>>;
    await afterStatement(/offset 0\)\s*"attention_items"/, () => revoke({ person, action, anchor: anchor.id }),
      async () => { served = await get(person, '/api/attention?limit=1'); });
    assert.deepEqual(served.items.map((row) => row.id), [], `${name}: not shown`);
    assert.equal(JSON.stringify(served).includes(action), false, `${name}: the action is not named`);
    assert.deepEqual(decode(served.next_cursor!), { retry: 1 }, `${name}: the cursor names no row the re-read dropped`);
    assert.deepEqual(await stored(approval), before, `${name}: not resolved, no event`);

    // Read again, twice: the same answer each time, the approval never shown nor written; the walk shows the older row and ends.
    const again = await get(person, '/api/attention?limit=1');
    const third = await get(person, '/api/attention?limit=1');
    assert.deepEqual(again.items.map((row) => row.id), [older], `${name}: the repeat read`);
    assert.equal(again.next_cursor, null, `${name}: the walk ends`);
    assert.deepEqual({ ids: third.items.map((row) => row.id), next: third.next_cursor }, { ids: [older], next: null }, `${name}: the same again`);
    assert.equal(JSON.stringify([again, third]).includes(action), false, `${name}: never named`);
    assert.deepEqual(await stored(approval), before, `${name}: still not resolved, no event`);
  }
});

const cursorValue = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
const cursorData = (value: string) => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
const pageItem = (reader: string, at: string, lane = 'needs_you') =>
  item(reader, 'calendar', randomUUID(), {}, { state: 'open_unseen', lane, at });

test('ordinary Inbox cursors keep their UTC position and millisecond format in either lane', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const reader = await newMember('Page reader');
  const first = await pageItem(reader, '2026-06-15T10:00:00.500');
  const middle = await pageItem(reader, '2026-06-15T09:00:00.500', 'updates');
  const last = await pageItem(reader, '2026-06-15T08:00:00.500');
  const previousTz = process.env.TZ;
  try {
    for (const zone of ['UTC', 'America/Los_Angeles']) {
      process.env.TZ = zone;
      for (const lane of ['', '&lane=needs_you']) {
        const expected = lane ? [first, last] : [first, middle, last];
        let cursor: string | null = null;
        for (const id of expected) {
          const page = await get(reader, `/api/attention?limit=1${lane}${cursor ? '&cursor=' + cursor : ''}`);
          assert.deepEqual(page.items.map((row) => row.id), [id], zone + lane);
          assert.equal('cursor_at' in page.items[0]!, false);
          cursor = page.next_cursor;
          if (id === first) assert.equal(cursor, cursorValue({ at: '2026-06-15T10:00:00.500Z', id }));
          if (id !== last) assert.ok(cursor);
        }
        assert.equal(cursor, null);
      }
      const legacy = cursorValue({ at: '2026-06-15T03:00:00.500-07:00', id: first });
      const next = await get(reader, `/api/attention?limit=1&cursor=${legacy}`);
      assert.deepEqual(next.items.map((row) => row.id), [middle]);
    }
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
});

test('a microsecond cursor survives deletion or movement of its row', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const lane of ['', '&lane=needs_you']) {
    const reader = await newMember('Neighbor reader');
    const anchor = await pageItem(reader, '2026-06-15T10:00:00.500900');
    const neighbor = await pageItem(reader, '2026-06-15T10:00:00.500200');
    const path = `/api/attention?limit=1${lane}`;
    const page = await get(reader, path);
    assert.deepEqual(page.items.map((row) => row.id), [anchor]);
    assert.ok(page.next_cursor);
    assert.deepEqual(cursorData(page.next_cursor), { at: '2026-06-15T10:00:00.500900Z', id: anchor });
    if (lane) {
      await q("UPDATE attention_items SET last_event_at='2026-06-15T12:00:00' WHERE org_id=$1 AND id=$2", [orgId, anchor]);
    } else {
      await q('DELETE FROM attention_items WHERE org_id=$1 AND id=$2', [orgId, anchor]);
    }
    for (const cursor of [page.next_cursor, cursorValue({ at: '2026-06-15T03:00:00.500900-07:00', id: anchor })]) {
      const next = await get(reader, `${path}&cursor=${cursor}`);
      assert.deepEqual(next.items.map((row) => row.id), [neighbor]);
      assert.equal(next.next_cursor, null);
    }
  }
});

test('a visibility retry keeps the full timestamp of the previous page', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const reader = await newMember('Retry reader');
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.priv, reader]);
  const anchor = await pageItem(reader, '2026-06-15T10:00:00.500900');
  await item(reader, 'message', messageIn[rooms.priv]!, {}, {
    lane: 'updates', state: 'open_unseen', at: '2026-06-15T10:00:00.500600',
  });
  const neighbor = await pageItem(reader, '2026-06-15T10:00:00.500200');
  const start = await get(reader, '/api/attention?limit=1');
  assert.deepEqual(start.items.map((row) => row.id), [anchor]);
  assert.ok(start.next_cursor);
  let retry!: Awaited<ReturnType<typeof get>>;
  await afterStatement(/offset 0\)\s*"attention_items"/,
    () => q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.priv, reader]),
    async () => { retry = await get(reader, `/api/attention?limit=1&cursor=${start.next_cursor}`); });
  assert.deepEqual(retry.items, []);
  assert.ok(retry.next_cursor);
  assert.deepEqual(cursorData(retry.next_cursor), { at: '2026-06-15T10:00:00.500900Z', id: anchor, retry: 1 });
  const resumed = await get(reader, `/api/attention?limit=1&cursor=${retry.next_cursor}`);
  assert.deepEqual(resumed.items.map((row) => row.id), [neighbor]);
  assert.equal(resumed.next_cursor, null);
});

test('Inbox cursors accept valid year boundaries and reject invalid timestamps even on retry', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const reader = await newMember('Bounds reader');
  const itemId = await pageItem(reader, '2026-06-15T10:00:00.000');
  const rejectedCursors: Array<[string, unknown]> = [
    ['extended negative year', { at: '-100000-01-01T00:00:00.000Z', id: 'row-1' }],
    ['extended negative year retry', { at: '-100000-01-01T00:00:00.000Z', id: 'row-1', retry: 1 }],
    ['year zero', { at: '0000-01-01T00:00:00.000Z', id: 'row-1' }],
    ['year zero retry', { at: '0000-12-31T23:59:59.999Z', id: 'row-1', retry: 2 }],
    ['year above 9999', { at: '+010000-01-01T00:00:00.000Z', id: 'row-1' }],
    ['year above 9999 retry', { at: '+100000-01-01T00:00:00.000Z', id: 'row-1', retry: 1 }],
    ['impossible calendar date', { at: '2026-02-30T00:00:00.500900Z', id: 'row-1' }],
    ['invalid date with offset', { at: '2026-02-30T00:00:00.500900+02:00', id: 'row-1' }],
    ['offset before year one', { at: '0001-01-01T00:00:00+02:00', id: 'row-1' }],
    ['retry zero without position', { retry: 0 }],
    ['position missing id', { at: '2026-06-15T10:00:00.000Z', retry: 1 }],
  ];
  for (const [label, payload] of rejectedCursors) {
    const response = await requestPage(reader, `/api/attention?limit=1&cursor=${cursorValue(payload)}`);
    assert.equal(response.status, 400, label);
    const body = await response.json() as { error: string; code: string };
    assert.equal(body.code, 'VALIDATION_ERROR', label);
    assert.equal(typeof body.error, 'string', label);
  }

  const acceptedCursors: Array<[string, unknown, string[]]> = [
    ['lower year boundary', { at: '0001-01-01T00:00:00.000Z', id: 'row-1' }, []],
    ['lower year boundary retry', { at: '0001-01-01T00:00:00.000001Z', id: 'row-1', retry: 1 }, []],
    ['upper year boundary', { at: '9999-12-31T23:59:59.999999Z', id: 'row-1' }, [itemId]],
    ['upper year boundary retry', { at: '9999-12-31T23:59:59.999999Z', id: 'row-1', retry: 1 }, [itemId]],
    ['retry-only cursor', { retry: 1 }, [itemId]],
  ];
  for (const [label, payload, expectedIds] of acceptedCursors) {
    const response = await requestPage(reader, `/api/attention?limit=1&cursor=${cursorValue(payload)}`);
    assert.equal(response.status, 200, label);
    const body = await response.json() as { items: Array<{ id: string }>; next_cursor: string | null };
    assert.deepEqual(body.items.map((item) => item.id), expectedIds, label);
    assert.equal(body.next_cursor, null, label);
  }
});

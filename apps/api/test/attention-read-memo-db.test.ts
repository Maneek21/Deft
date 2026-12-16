/**
 * The Inbox list (GET /api/attention) does less work per poll and answers the
 * same (lib/attention-read-memo.ts, routes/attention.ts):
 *
 * - Its open counts per lane equal the counts of the statement it ran before
 *   (visibleAttentionCondition over the open items, on one snapshot), for a
 *   guest, a member and an admin, on every poll: when nothing changed (served
 *   from the memo), and at once after a change to an input of the rule, made
 *   by any writer (here a plain SQL client, outside the app): a guest removed
 *   from a room, a message deleted, a document's sharing narrowed, an item
 *   resolved.
 * - Its back-fill still projects a notice that arrived unprojected on the next
 *   poll, and skips (no notification read at all) when nothing committed since
 *   a back-fill that changed nothing.
 * - Its page over both lanes (the rule run on the rows sorted first) holds the
 *   same rows, order and cursors as the statement with the rule in its WHERE.
 * - The rule reads no clock, so an unchanged database answers it the same.
 * - On a standby (in recovery) the memo holds no state: nothing is served or
 *   kept, and the back-fill always runs.
 * - A notice committed while a back-fill runs, after its unread read, is
 *   projected on the next poll (the run is not remembered as quiet).
 * - The page's one kept re-read checks the whole limit+1 set (the page and
 *   the lookahead row), and the cursor names only a row it kept. It resolves
 *   only page rows hydration kept, as before: the lookahead and an approval
 *   hydration dropped are checked, never written.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-read-memo-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { attentionItems } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { readAttentionWithSourceTypes, visibleAttentionCondition } from '../src/lib/attention.js';
import {
  ATTENTION_READ_MEMO_MAX_ENTRIES, attentionReadMemoStats, attentionReadState, attentionRuleKey, backfillQuietAt, currentDatabaseSnapshot,
  memoizedAttentionCounts, rememberAttentionCounts, rememberQuietBackfill, resetAttentionReadMemo,
} from '../src/lib/attention-read-memo.js';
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
async function get(userId: string, path = '/api/attention?limit=50') {
  const { attentionRoutes } = await import('../src/routes/attention.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: userId, org_id: orgId, role: roles[userId] });
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  const response = await app.request(path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as {
    items: Array<{ id: string }>; counts: Record<string, { count: number; unseen: number }>; next_cursor: string | null;
  };
}

/** The counts statement the route ran before the memo (release 170 at 85688a3d3), on its own snapshot. */
async function previousCounts(userId: string) {
  const openWhere = and(eq(attentionItems.org_id, orgId), eq(attentionItems.user_id, userId), inArray(attentionItems.state, OPEN));
  const rows = await readAttentionWithSourceTypes(openWhere, (tx, sourceTypes) => tx
    .select({
      lane: attentionItems.lane,
      count: sql<number>`count(*)::int`,
      unseen: sql<number>`count(*) FILTER (WHERE ${attentionItems.state} = 'open_unseen')::int`,
    })
    .from(attentionItems)
    .where(and(openWhere, visibleAttentionCondition(userId, sourceTypes)))
    .groupBy(attentionItems.lane));
  const byLane = Object.fromEntries(rows.map((row) => [row.lane, { count: Number(row.count), unseen: Number(row.unseen) }]));
  return { needs_you: byLane.needs_you ?? { count: 0, unseen: 0 }, updates: byLane.updates ?? { count: 0, unseen: 0 } };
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

/** Statements the app sends to Postgres while `run` runs (not this file's own client). */
async function statements(run: () => Promise<unknown>) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const seen: string[] = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this !== client) {
      const first = args[0] as string | { text?: string };
      seen.push(typeof first === 'string' ? first : first?.text ?? '');
    }
    return original.apply(this, args);
  };
  try { await run(); } finally { proto.query = original; }
  return seen;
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
async function item(userId: string, sourceType: string, sourceId: string, metadata: Record<string, unknown> = {}, options: { lane?: string; state?: string; at?: Date } = {}) {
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
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Read memo', `read-memo-${orgId}`]);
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

test('the memo is bounded, least recently used first out, and keyed by workspace and person', () => {
  resetAttentionReadMemo();
  const counts = { needs_you: { count: 1, unseen: 1 }, updates: { count: 0, unseen: 0 } };
  for (let i = 0; i <= ATTENTION_READ_MEMO_MAX_ENTRIES; i += 1) rememberAttentionCounts('org', `person-${i}`, 's', counts);
  assert.equal(attentionReadMemoStats().entries, ATTENTION_READ_MEMO_MAX_ENTRIES);
  assert.equal(memoizedAttentionCounts('org', 'person-0', 's'), null, 'the oldest entry went first');
  assert.deepEqual(memoizedAttentionCounts('org', `person-${ATTENTION_READ_MEMO_MAX_ENTRIES}`, 's'), counts);
  assert.equal(memoizedAttentionCounts('other-org', `person-${ATTENTION_READ_MEMO_MAX_ENTRIES}`, 's'), null, 'another workspace');
  assert.equal(memoizedAttentionCounts('org', `person-${ATTENTION_READ_MEMO_MAX_ENTRIES}`, 'another snapshot'), null);
  resetAttentionReadMemo();
});

test('a read moves an entry to the back: after filling, touching person-0 and adding one, person-1 went and person-0 stayed', () => {
  resetAttentionReadMemo();
  const counts = { needs_you: { count: 1, unseen: 1 }, updates: { count: 0, unseen: 0 } };
  for (let i = 0; i < ATTENTION_READ_MEMO_MAX_ENTRIES; i += 1) rememberAttentionCounts('org', `person-${i}`, 's', counts);
  assert.equal(attentionReadMemoStats().entries, ATTENTION_READ_MEMO_MAX_ENTRIES, 'full');
  assert.deepEqual(memoizedAttentionCounts('org', 'person-0', 's'), counts, 'person-0 read');
  rememberAttentionCounts('org', `person-${ATTENTION_READ_MEMO_MAX_ENTRIES}`, 's', counts);
  assert.equal(attentionReadMemoStats().entries, ATTENTION_READ_MEMO_MAX_ENTRIES);
  assert.equal(memoizedAttentionCounts('org', 'person-1', 's'), null, 'person-1, now the least recently used, went');
  assert.deepEqual(memoizedAttentionCounts('org', 'person-0', 's'), counts, 'person-0 stayed');
  resetAttentionReadMemo();
});

test('the counts kept are a frozen copy: neither the caller nor a reader can change the kept answer', () => {
  resetAttentionReadMemo();
  const counts = { needs_you: { count: 2, unseen: 1 }, updates: { count: 3, unseen: 0 } };
  rememberAttentionCounts('org', 'person', 's', counts);
  counts.needs_you.count = 99;
  const served = memoizedAttentionCounts('org', 'person', 's')!;
  assert.deepEqual(served, { needs_you: { count: 2, unseen: 1 }, updates: { count: 3, unseen: 0 } }, 'the caller\'s later change is not kept');
  assert.throws(() => { (served.needs_you as { count: number }).count = 5; }, TypeError);
  assert.throws(() => { (served as { updates: unknown }).updates = { count: 0, unseen: 0 }; }, TypeError);
  assert.equal(memoizedAttentionCounts('org', 'person', 's')!.needs_you.count, 2);
  resetAttentionReadMemo();
});

test('in recovery (a standby) there is no state: nothing is served or kept, and the back-fill always runs', async () => {
  resetAttentionReadMemo();
  // The snapshot and the recovery flag come back from one statement.
  const reporting = (recovery: boolean) => {
    const sent: string[] = [];
    const executor = {
      execute: (async (query: unknown) => {
        sent.push(new PgDialect().sqlToQuery(query as Parameters<PgDialect['sqlToQuery']>[0]).sql);
        return { rows: [{ snapshot: '100:105:101,103', recovery }] };
      }) as unknown as typeof db.execute,
    };
    return { executor, sent };
  };
  const primary = reporting(false);
  assert.equal(await attentionReadState('rule', primary.executor), 'rule 100:105:101,103');
  assert.equal(primary.sent.length, 1);
  assert.match(primary.sent[0]!, /pg_current_snapshot\(\).*pg_is_in_recovery\(\)/s, 'one statement reads both');
  const standby = reporting(true);
  assert.equal(await currentDatabaseSnapshot(standby.executor), null);
  const state = await attentionReadState('rule', standby.executor);
  assert.equal(state, null, 'no state in recovery');
  const counts = { needs_you: { count: 1, unseen: 0 }, updates: { count: 0, unseen: 0 } };
  rememberAttentionCounts('org', 'person', state, counts);
  assert.equal(memoizedAttentionCounts('org', 'person', state), null, 'never a hit');
  rememberQuietBackfill('org', 'person', state);
  assert.equal(attentionReadMemoStats().entries, 0, 'never stored');
  assert.equal(backfillQuietAt('org', 'person', state), false, 'the back-fill runs');
  assert.equal(backfillQuietAt('org', 'person', state), false, 'and runs again');
  resetAttentionReadMemo();
});

test('the Inbox rule reads no clock: an unchanged database answers it the same at any time', () => {
  const rendered = new PgDialect().sqlToQuery(visibleAttentionCondition(people.member, 'all'));
  assert.ok(rendered.sql.length > 1_000);
  assert.deepEqual(rendered.sql.match(
    /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|random)\s*\(|\b(current_timestamp|current_date|current_time|localtimestamp|localtime)\b/gi), null);
  assert.deepEqual(rendered.params.filter((param) => param instanceof Date), []);
});

test('a setting outside the database that changes the rule (the Spreadsheets switch) changes the rule key the memo is kept with', () => {
  const saved = process.env.DEFT_SHEETS_ENABLED;
  try {
    process.env.DEFT_SHEETS_ENABLED = 'true';
    const on = attentionRuleKey();
    assert.equal(attentionRuleKey(), on, 'stable while nothing changes');
    process.env.DEFT_SHEETS_ENABLED = 'false';
    assert.notEqual(attentionRuleKey(), on);
  } finally {
    if (saved === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = saved;
  }
});

test('the counts equal the previous statement\'s for a guest, a member, an admin and the owner, from the memo and at once after any change', async (t) => {
  if (unavailable) return t.skip(unavailable);
  resetAttentionReadMemo();
  const viewers = [people.guest, people.member, people.admin, people.owner];
  // The counts do not depend on the page. One row a page: each viewer's newest item, which no step
  // hides, so no poll resolves an item a step hid (re-adding access then brings its count back).
  /** Every viewer's counts equal the previous statement's; returns them. */
  const agree = async (step: string) => {
    const seen: Record<string, unknown> = {};
    for (const viewer of viewers) {
      const served = (await get(viewer, '/api/attention?limit=1')).counts;
      assert.deepEqual(served, await previousCounts(viewer), `${step}: ${roles[viewer]}`);
      seen[viewer] = served;
    }
    return seen;
  };
  /**
   * Polls until every viewer's counts come from the memo, so the change that follows must end a held entry.
   * Any other transaction that writes (an automatic ANALYZE, say) also ends them, so a few rounds may be needed.
   */
  const settle = async (step: string) => {
    await agree(`${step}, first poll`);
    for (let round = 1; ; round += 1) {
      const before = attentionReadMemoStats().countHits;
      const again = await agree(`${step}, from the memo (round ${round})`);
      if (attentionReadMemoStats().countHits - before === viewers.length) return again;
      assert.ok(round < 5, `${step}: every viewer served from the memo within five rounds`);
    }
  };
  const changed = async (step: string, change: () => Promise<unknown>, moved: string) => {
    const held = await settle(`before: ${step}`);
    const reads = attentionReadMemoStats().countReads;
    await change();
    const now = await agree(`after: ${step}`);
    assert.ok(attentionReadMemoStats().countReads - reads >= viewers.length, `${step}: counted again`);
    assert.notDeepEqual(now[moved], held[moved], `${step}: the counts of ${roles[moved]} moved, so the check can fail`);
  };

  await changed('the guest leaves the private room',
    () => q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.priv, people.guest]), people.guest);
  await changed('the guest is added back to the private room',
    () => q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.priv, people.guest]), people.guest);
  await changed('a message is deleted', () => q('UPDATE messages SET is_deleted=true WHERE id=$1', [messageIn[rooms.priv]]), people.member);
  await changed('a document is no longer shared with the guest',
    () => q('DELETE FROM document_shares WHERE document_id=$1 AND principal_id=$2', [docs.guestShared, people.guest]), people.guest);
  const open = (await q(`SELECT id FROM attention_items WHERE org_id=$1 AND user_id=$2 AND state IN ('open_unseen','open_seen','acknowledged')
    AND source_type='calendar' LIMIT 1`,
    [orgId, people.admin])).rows[0]!.id as string;
  await changed('an item is resolved', async () => {
    const { attentionRoutes } = await import('../src/routes/attention.js');
    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: people.admin, org_id: orgId, role: 'admin' });
      await next();
    });
    app.route('/api/attention', attentionRoutes);
    const response = await app.request(`/api/attention/${open}/resolve`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(response.status, 200, await response.text());
  }, people.admin);
  await agree('at the end');
});

test('the back-fill projects a notice that arrived unprojected on the next poll, and skips when nothing committed since a quiet run', async (t) => {
  if (unavailable) return t.skip(unavailable);
  resetAttentionReadMemo();
  const notice = async () => {
    const id = randomUUID();
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,is_read,metadata)
      VALUES($1,$2,$3,'system','Notice','arrived',false,'{}'::jsonb)`, [id, orgId, people.member]);
    return id;
  };
  const projected = async (id: string) => (await q(`SELECT count(*)::int AS n FROM attention_events
    WHERE org_id=$1 AND user_id=$2 AND event_type='source_event' AND source_event_id=$3`, [orgId, people.member, `notification:${id}`])).rows[0]!.n as number;
  const readsNotices = (sent: string[]) => sent.filter((text) => /from\s+"notifications"/i.test(text)).length;

  const first = await notice();
  const projecting = await statements(() => get(people.member));
  assert.equal(await projected(first), 1, 'projected on the poll after it arrived');
  assert.ok(readsNotices(projecting) > 0);
  // That poll wrote, so the next one runs the whole back-fill again, which finds nothing and changes nothing.
  const confirming = await statements(() => get(people.member));
  assert.ok(readsNotices(confirming) > 0, 'a back-fill after a write runs');
  // Any other transaction that writes (an automatic ANALYZE, say) means a run; a few rounds may be needed.
  let quiet: string[] = [];
  for (let round = 1; ; round += 1) {
    const skips = attentionReadMemoStats().backfillSkips;
    quiet = await statements(() => get(people.member));
    if (attentionReadMemoStats().backfillSkips - skips === 1) break;
    assert.ok(round < 5, 'nothing committed since a quiet back-fill: skipped within five polls');
  }
  assert.equal(readsNotices(quiet), 0, 'no notification read when skipped');
  assert.ok(quiet.length < confirming.length, `fewer statements when skipped (${quiet.length} < ${confirming.length})`);

  const second = await notice();
  await get(people.member);
  assert.equal(await projected(second), 1, 'a notice that arrived after a skip is projected on the next poll');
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

test('a notice committed while a back-fill runs, after its unread read, is projected on the next poll', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const person = await newMember('notified');
  let notice = '';
  const projected = async () => (await q(`SELECT count(*)::int AS n FROM attention_events
    WHERE org_id=$1 AND user_id=$2 AND event_type='source_event' AND source_event_id=$3`, [orgId, person, `notification:${notice}`])).rows[0]!.n as number;
  await get(person);
  // The memo is cleared so the next poll runs the back-fill; the notice commits from another
  // connection right after the back-fill read the unread notices, so that run does not see it.
  resetAttentionReadMemo();
  await afterStatement(/from\s+"notifications"/i, async () => {
    notice = randomUUID();
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,is_read,metadata)
      VALUES($1,$2,$3,'system','Notice','arrived',false,'{}'::jsonb)`, [notice, orgId, person]);
  }, () => get(person));
  assert.equal(await projected(), 0, 'the run that was under way did not see it');
  // Something committed during that run, so it is not remembered as quiet: the next poll runs the back-fill.
  await get(person);
  assert.equal(await projected(), 1, 'projected on the next poll');
});

test('the page re-checks the page and the lookahead in its one re-read, resolves only page rows, and its cursor names only a row it kept', async (t) => {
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
    // The page row A is resolved when it lost access, as at the base; the lookahead B is checked only, never written.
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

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
import { closeDb } from '../src/lib/db.js';
import { readAttentionWithSourceTypes, visibleAttentionCondition } from '../src/lib/attention.js';
import {
  ATTENTION_READ_MEMO_MAX_ENTRIES, attentionReadMemoStats, attentionRuleFingerprint, memoizedAttentionCounts, rememberAttentionCounts, resetAttentionReadMemo,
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
async function previousPage(userId: string, limit: number, states: string[], cursor: { at: Date; id: string } | null) {
  const pageWhere = and(
    eq(attentionItems.org_id, orgId), eq(attentionItems.user_id, userId), inArray(attentionItems.state, states),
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

let itemCounter = 0;
async function item(userId: string, sourceType: string, sourceId: string, metadata: Record<string, unknown> = {}, options: { lane?: string; state?: string } = {}) {
  const id = randomUUID();
  itemCounter += 1;
  const state = options.state ?? STATES[itemCounter % STATES.length]!;
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title,metadata,last_event_at)
    VALUES($1,$2,$3,'test',$4,$5,$1,$6,$7,'item',$8::jsonb,$9)`,
  [id, orgId, userId, options.lane ?? LANES[itemCounter % 2], state, sourceType, sourceId, JSON.stringify(metadata),
    // Some items share a time, so the id breaks the tie in the page's order.
    new Date(Date.UTC(2026, 11, 1) + Math.floor(itemCounter / 3) * 60_000)]);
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
      for (const table of ['attention_events', 'attention_items', 'notifications', 'messages', 'document_shares', 'documents', 'drive_members', 'drives']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      }
      await q('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [Object.values(rooms)]);
      for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      await q('DELETE FROM orgs WHERE id=$1', [orgId]);
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(people)]);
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

test('the Inbox rule reads no clock: an unchanged database answers it the same at any time', () => {
  const rendered = new PgDialect().sqlToQuery(visibleAttentionCondition(people.member, 'all'));
  assert.ok(rendered.sql.length > 1_000);
  assert.deepEqual(rendered.sql.match(
    /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|random)\s*\(|\b(current_timestamp|current_date|current_time|localtimestamp|localtime)\b/gi), null);
  assert.deepEqual(rendered.params.filter((param) => param instanceof Date), []);
});

test('a setting outside the database that changes the rule (the Spreadsheets switch) changes the fingerprint the memo is kept with', () => {
  const saved = process.env.DEFT_SHEETS_ENABLED;
  try {
    process.env.DEFT_SHEETS_ENABLED = 'true';
    const on = attentionRuleFingerprint();
    assert.equal(attentionRuleFingerprint(), on, 'stable while nothing changes');
    process.env.DEFT_SHEETS_ENABLED = 'false';
    assert.notEqual(attentionRuleFingerprint(), on);
  } finally {
    if (saved === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = saved;
  }
});

test('the counts equal the previous statement\'s for a guest, a member and an admin, from the memo and at once after any change', async (t) => {
  if (unavailable) return t.skip(unavailable);
  resetAttentionReadMemo();
  const viewers = [people.guest, people.member, people.admin];
  /** Every viewer's counts equal the previous statement's; returns them. */
  const agree = async (step: string) => {
    const seen: Record<string, unknown> = {};
    for (const viewer of viewers) {
      const served = (await get(viewer)).counts;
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
  for (const viewer of [people.guest, people.member, people.owner]) {
    for (const [state, states] of [['open', OPEN], ['all', [...STATES, 'expired', 'superseded']], ['resolved,snoozed', ['resolved', 'snoozed']]] as const) {
      for (const limit of [1, 4, 50]) {
        let cursor: string | null = null;
        let decoded: { at: Date; id: string } | null = null;
        for (let page = 0; page < 40; page += 1) {
          const served = await get(viewer, `/api/attention?limit=${limit}&state=${state}${cursor ? `&cursor=${cursor}` : ''}`);
          const expected = await previousPage(viewer, limit, [...states], decoded);
          assert.deepEqual(served.items.map((row) => row.id), expected.ids, `${roles[viewer]} ${state} limit ${limit} page ${page}`);
          assert.equal(served.next_cursor, expected.next, `${roles[viewer]} ${state} limit ${limit} page ${page}: cursor`);
          if (!served.next_cursor) break;
          cursor = served.next_cursor;
          const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { at: string; id: string };
          decoded = { at: new Date(parsed.at), id: parsed.id };
        }
      }
    }
  }
});

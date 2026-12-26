/**
 * The counts alone (GET /api/attention?count_only=1, routes/attention.ts):
 *
 * - Without a lane they are the list route's two lanes; the badge's address,
 *   which names Needs you, answers that lane as the list does and holds no
 *   other, and so does the address that names Updates. For the owner, an
 *   admin, a member and a guest, over private rooms, a room left, a document
 *   no longer shared, a closed approval that opens again, and more than 250
 *   unread notices of either lane. In each case the badge's address is asked
 *   first for one person and the one without a lane for the next, so what each
 *   answers rests on its own back-fill, not on the list's.
 * - Within a minute the counts rest on one back-fill: only an item still to be
 *   made waits, and the list route makes it at once.
 * - The read right after access ends no longer counts the item.
 * - It answers the counts alone, for fewer statements than the list, and what
 *   the badge's address counts in the database is limited to Needs you there.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-count-only-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { _forgetBadgeBackfillsForTest } from '../src/lib/attention.js';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), guest: randomUUID() };
const roles: Record<string, string> = Object.fromEntries(Object.entries(people).map(([role, id]) => [id, role]));
const everyone = Object.values(people);
const room = randomUUID();
const otherRoom = randomUUID();
const drive = randomUUID();
const document = randomUUID();
const LIST = '/api/attention?lane=needs_you&limit=1';
const BADGE = `${LIST}&count_only=1`;
const COUNT = '/api/attention?limit=1&count_only=1';
const UPDATES = '/api/attention?lane=updates&count_only=1';
type Counts = Record<'needs_you' | 'updates', { count: number; unseen: number }>;
let client: pg.Client | undefined;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function get(userId: string, path: string) {
  const { attentionRoutes } = await import('../src/routes/attention.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, role: roles[userId] } as never);
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  const response = await app.request(path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as { counts: Counts };
}

/** How many times each case was read: the badge's address goes first for the first person, the other for the next. */
const reads = new Map<string, number>();

/** The counts alone, asked before the list; the list route must then say the same. */
async function counts(userId: string, when: string): Promise<Counts> {
  const nth = reads.get(when) ?? 0;
  reads.set(when, nth + 1);
  const answers = new Map<string, { counts: Counts }>();
  for (const path of nth % 2 === 0 ? [BADGE, COUNT] : [COUNT, BADGE]) {
    // As a minute after the last read, when the back-fill runs again.
    _forgetBadgeBackfillsForTest();
    answers.set(path, await get(userId, path));
  }
  const alone = answers.get(COUNT)!;
  const badge = answers.get(BADGE)!;
  const list = (await get(userId, LIST)).counts;
  assert.deepEqual(await get(userId, UPDATES), { counts: { updates: list.updates } }, `${roles[userId]}, ${when}: the Updates lane as the list route, and nothing else`);
  for (const answer of [alone, badge]) assert.deepEqual(Object.keys(answer), ['counts'], `${when}: the counts and nothing else`);
  assert.deepEqual(alone.counts, list, `${roles[userId]}, ${when}: as the list route`);
  assert.deepEqual(badge.counts, { needs_you: list.needs_you }, `${roles[userId]}, ${when}: the badge's lane as the list route, and no other lane`);
  return alone.counts;
}

async function notice(userId: string, type: string, metadata: Record<string, unknown>) {
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata,is_read) VALUES($1,$2,$3,$4,'notice','text',$5,false)`,
    [randomUUID(), orgId, userId, type, JSON.stringify(metadata)]);
}

async function message(space: string, author: string) {
  const id = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [id, orgId, space, author]);
  return id;
}

async function approval(requester: string) {
  const id = randomUUID();
  await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source)
    VALUES($1,$2,$3,'create_task','{"title":"Count crates"}'::jsonb,'quick','pending','mention')`, [id, orgId, requester]);
  return id;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Count only', `count-only-${orgId}`]);
  seeded = true;
  for (const [role, id] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, role]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, role]);
  }
  for (const id of [room, otherRoom]) {
    await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [id, orgId, `room-${id}`, people.owner]);
  }
  // Everybody is in `room`; the member and the guest are not in `otherRoom`.
  for (const id of everyone) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  for (const id of [people.owner, people.admin]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), otherRoom, id]);
  await q("INSERT INTO drives(id,org_id,name,kind,default_role,created_by) VALUES($1,$2,'Private','private',NULL,$3)", [drive, orgId, people.owner]);
  await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,size_bytes,created_by)
    VALUES($1,$2,$3,'doc','{"type":"doc","content":[]}'::jsonb,'',0,$4)`, [document, orgId, drive, people.owner]);
  for (const id of everyone) {
    await q(`INSERT INTO document_shares(id,org_id,document_id,principal_type,principal_id,role,shared_by) VALUES($1,$2,$3,'user',$4,'view',$5)`,
      [randomUUID(), orgId, document, id, people.owner]);
  }
});

after(async () => {
  try {
    if (seeded) {
      for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'agent_action_approvers', 'agent_actions', 'notifications', 'messages', 'document_shares', 'documents', 'drive_members', 'drives']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      }
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
      for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      await q('DELETE FROM orgs WHERE id=$1', [orgId]);
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [everyone]);
    }
  } finally {
    await client?.end().catch(() => undefined);
    await closeDb();
  }
});

test('the counts alone are the list route’s, through every change of access', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const id of everyone) {
    assert.deepEqual(await counts(id, 'with nothing'), { needs_you: { count: 0, unseen: 0 }, updates: { count: 0, unseen: 0 } });
  }

  const inRoom = await message(room, people.owner);
  const inOther = await message(otherRoom, people.owner);
  for (const id of everyone) {
    await notice(id, 'mention', { message_id: inRoom, space_id: room });
    await notice(id, 'message', { message_id: inOther, space_id: otherRoom, is_direct_message: false });
    await notice(id, 'message', { message_id: inOther, space_id: otherRoom, is_direct_message: true, attention_dedupe_key: 'other-direct' });
    await notice(id, 'document_mention', { document_id: document });
  }
  const seen = new Map<string, Counts>();
  for (const id of everyone) seen.set(id, await counts(id, 'with private rooms and a shared document'));
  // The mention and the document for all; the other room's two messages for its members only.
  for (const id of [people.owner, people.admin]) {
    assert.deepEqual(seen.get(id), { needs_you: { count: 3, unseen: 3 }, updates: { count: 1, unseen: 1 } }, roles[id]);
  }
  for (const id of [people.member, people.guest]) {
    assert.deepEqual(seen.get(id), { needs_you: { count: 2, unseen: 2 }, updates: { count: 0, unseen: 0 } }, roles[id]);
  }

  // An approval each person asked for, raised by the read itself. A guest reviews none: the owner and the admin have theirs.
  const actions = new Map<string, string>();
  for (const id of everyone) actions.set(id, await approval(id));
  const reviews = new Map([[people.owner, 2], [people.admin, 2], [people.member, 1], [people.guest, 0]]);
  for (const id of everyone) {
    assert.equal((await counts(id, 'with an approval')).needs_you.count, seen.get(id)!.needs_you.count + reviews.get(id)!, `${roles[id]}: the approvals`);
  }

  // Seen items stay open; the unseen number falls alone.
  await q("UPDATE attention_items SET state='open_seen' WHERE org_id=$1 AND source_type='agent_action'", [orgId]);
  for (const id of everyone) {
    const now = (await counts(id, 'with the approval seen')).needs_you;
    assert.equal(now.unseen, now.count - reviews.get(id)!, roles[id]);
  }

  // The approval was closed when its reviewer lost access, and they review it again: the read opens it.
  await q("UPDATE attention_items SET state='resolved', resolved_at=now(), resolution='source_access_removed' WHERE org_id=$1 AND source_type='agent_action'", [orgId]);
  for (const id of everyone) {
    const now = (await counts(id, 'with a closed approval that opens again')).needs_you;
    // Opened again as unseen, like the rest.
    const all = seen.get(id)!.needs_you.count + reviews.get(id)!;
    assert.deepEqual(now, { count: all, unseen: all }, roles[id]);
  }

  // Access ends: the very next read no longer counts it.
  for (const id of [people.admin, people.member, people.guest]) {
    const before = (await counts(id, 'before leaving')).needs_you.count;
    await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, id]);
    assert.equal((await counts(id, 'after leaving the room')).needs_you.count, before - 1, `${roles[id]}: the room's mention`);
    await q('DELETE FROM document_shares WHERE document_id=$1 AND principal_id=$2', [document, id]);
    assert.equal((await counts(id, 'after the document is no longer shared')).needs_you.count, before - 2, `${roles[id]}: the document's mention`);
    await q("UPDATE agent_actions SET approval_status='rejected' WHERE id=$1", [actions.get(id)]);
    await counts(id, 'after the approval is decided');
  }
});

test('within a minute of a read, an item that has yet to be made waits for the list or the next minute', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = people.owner;
  _forgetBadgeBackfillsForTest();
  const unseen = async (path: string) => (await get(id, path)).counts.needs_you.unseen;
  const before = await unseen(BADGE);
  await notice(id, 'system', { action_required: true, attention_dedupe_key: `later-${randomUUID()}` });
  assert.equal(await unseen(BADGE), before, 'the badge has not made the item yet');
  assert.equal(await unseen(LIST), before + 1, 'the Inbox makes it at once');
  assert.equal(await unseen(BADGE), before + 1, 'and then the badge counts it');
  await q("UPDATE attention_items SET state='open_seen' WHERE org_id=$1 AND user_id=$2", [orgId, id]);
  assert.equal(await unseen(BADGE), 0, 'what was seen no longer counts');
  await notice(id, 'system', { action_required: true, attention_dedupe_key: `later-${randomUUID()}` });
  assert.equal(await unseen(BADGE), 0);
  _forgetBadgeBackfillsForTest();
  assert.equal(await unseen(BADGE), 1, 'a minute later the badge makes it');
});

test('with more than 250 unread notices the counts alone raise the same 250 newest', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The badge's address goes first for the member, the one without a lane for the guest. Notices that land in
  // Updates never show in the badge's answer, so its own back-fill is proved by those that land in Needs you.
  for (const [hours, lane, metadata] of [[0, 'updates', {}], [1, 'needs_you', { action_required: true }]] as const) {
    for (const id of [people.member, people.guest]) {
      const before = await counts(id, `before the notices in ${lane}`);
      // Each round is newer than the one before it, so its notices fill the window of 250.
      await q(`INSERT INTO notifications(id,org_id,user_id,type,title,metadata,is_read,created_at)
        SELECT gen_random_uuid()::text, $1, $2, 'system', 'notice ' || n, $3::jsonb, false, now() + $4 * interval '1 hour' + n * interval '1 second'
        FROM generate_series(1, 300) n`, [orgId, id, JSON.stringify(metadata), hours]);
      const raised = { count: before[lane].count + 250, unseen: before[lane].unseen + 250 };
      assert.deepEqual(await counts(id, `with 300 more in ${lane}`), { ...before, [lane]: raised }, `${roles[id]}, ${lane}`);
    }
  }
});

/** A statement as drizzle hands it to pg: a text or a query object, the values beside it or in it. */
type Statement = { text: string; values: unknown[] };
function statementOf([query, values]: unknown[]): Statement {
  const { text, values: own } = typeof query === 'string' ? { text: query, values: undefined } : query as Partial<Statement>;
  return { text: text ?? '', values: Array.isArray(values) ? values : own ?? [] };
}

/** The statements that list the source types of the open items, and those that count them. */
const listsTypes = ({ text }: Statement) => /^\s*select distinct "source_type".* from "attention_items"/is.test(text);
const countsItems = ({ text }: Statement) => /^\s*select [^;]*?count\(\*\).*? from "attention_items"/is.test(text);

/** The lane a statement is limited to: one of its conditions joined by AND, wherever it stands among them. */
function laneOf({ text, values }: Statement): unknown {
  const placeholder = /(?:\(| and )"attention_items"\."lane" = \$(\d+)(?= and |\))/i.exec(text)?.[1];
  return placeholder === undefined ? null : values[Number(placeholder) - 1];
}

test('the counts alone take fewer statements than the list route', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const id of everyone) await approval(id);
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const statements = async (userId: string, path: string) => {
    // Everything is raised by an earlier read, as in an open tab.
    await get(userId, path);
    const sent: Statement[] = [];
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (this !== client) sent.push(statementOf(args));
      return original.apply(this, args);
    };
    try { await get(userId, path); } finally { proto.query = original; }
    return sent;
  };
  for (const id of everyone) {
    const list = (await statements(id, LIST)).length;
    for (const [name, path, lane] of [['the counts alone', COUNT, null], ['the badge', BADGE, 'needs_you']] as const) {
      const sent = await statements(id, path);
      const alone = sent.length;
      t.diagnostic(`${roles[id]}: ${list} statements for the list, ${alone} for ${name}`);
      assert.ok(alone < list, `${roles[id]}, ${name}: ${alone} against ${list}`);
      // The badge's are limited to its lane; without a lane none is, so the check can tell the two apart.
      for (const [what, matches] of [['lists source types', listsTypes], ['counts', countsItems]] as const) {
        const found = sent.filter(matches);
        assert.ok(found.length > 0, `${roles[id]}, ${name}: a statement that ${what}`);
        for (const statement of found) assert.equal(laneOf(statement), lane, `${roles[id]}, ${name}: the lane of what ${what}: ${statement.text.slice(0, 400)}`);
      }
    }
  }
});

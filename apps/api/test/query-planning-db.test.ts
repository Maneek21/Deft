/**
 * Statements that carry a long access rule are sent only when there is a row to check, and with only the checks those
 * rows need (PostgreSQL plans a whole statement on every call, which took longer than running it). The answers are the
 * ones the whole statements gave: compared here on random data, for an owner, an admin, members, a guest, a removed
 * member, an agent and a person of another workspace, in a public, a private and an archived room.
 *
 * The old statements: fixtures/query-planning-reference.ts and fixtures/attention-rule-170-reference.ts.
 * QUERY_PLANNING_SEED=<n> repeats a run.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/query-planning-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { attentionItems, notifications } from '@deft/db/schema';
import { attentionItemStillVisible, readAttentionWithSourceTypes, visibleAttentionCondition } from '../src/lib/attention.js';
import { markChatMentionsSeen, markDeliveredMentionSeenIfRead } from '../src/lib/chat-mention-seen.js';
import { closeDb, db } from '../src/lib/db.js';
import { messageKnowledgeSources } from '../src/lib/message-knowledge-sources.js';
import {
  EVERY_NOTICE, nativeNotificationAccessSql, noticeShapeOf, notificationShapeColumns, type NoticeShape,
} from '../src/lib/native-mention-visibility.js';
import { emitVisibleNotifications } from '../src/lib/notification-delivery.js';
import { canReadSpace } from '../src/lib/space-membership.js';
import { agentRoutes } from '../src/routes/agent.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import {
  nativeNotificationAccessSql as wholeNoticeRule, visibleAttentionCondition as wholeAttentionRule,
} from './fixtures/attention-rule-170-reference.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import * as reference from './fixtures/query-planning-reference.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const seed = Number(process.env.QUERY_PLANNING_SEED ?? randomInt(1, 2 ** 31));
let state = seed;
/** mulberry32 */
const next = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
const chance = (share: number) => next() < share;
const some = <T,>(list: readonly T[], share: number) => list.filter(() => chance(share));

let fx: DrivesFixture;
const removed = randomUUID();
const archivedRoom = randomUUID(), quietRoom = randomUUID(), foreignRoom = randomUUID();
let readers: Record<string, string> = {};
let rooms: string[] = [];
const roots: Array<{ id: string; room: string }> = [];
const replies: Array<{ id: string; room: string; root: string }> = [];
const noticeIds: string[] = [];
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const sorted = (ids: Iterable<string>) => [...ids].sort();
const orgOf = (person: string) => (person === fx.people.outsider ? fx.otherOrgId : fx.orgId);

before(async () => {
  if (skip) return;
  console.log(`# QUERY_PLANNING_SEED=${seed}`);
  fx = await setupDrivesFixture('query-planning', {
    routes: [{ path: '/api/notifications', app: notificationRoutes }, { path: '/api/agent', app: agentRoutes }],
  });
  const { people, spaces, orgId, otherOrgId } = fx;
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Removed','human',false)", [removed, `${removed}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',false)", [randomUUID(), orgId, removed]);
  readers = { owner: people.owner, admin: people.admin, member: people.member, member2: people.member2, guest: people.guest,
    removed, agent: people.agentUser, outsider: people.outsider };
  for (const [id, org, type, archived, members] of [
    [archivedRoom, orgId, 'public', true, [people.member, people.guest]],
    [quietRoom, orgId, 'public', false, Object.values(readers).filter((id) => id !== people.outsider)],
    [foreignRoom, otherOrgId, 'public', false, [people.outsider]],
  ] as const) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)',
      [id, org, `room-${id.slice(0, 8)}`, type, people.owner, archived]);
    for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  }
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaces.team, removed]);
  rooms = [spaces.team, spaces.other, archivedRoom, foreignRoom];
  for (let at = 0; at < 60; at += 1) {
    const room = pick(rooms), root = { id: randomUUID(), room };
    const org = room === foreignRoom ? otherOrgId : orgId;
    const add = (id: string, parent: string | null) => q(
      `INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,is_deleted,created_at) VALUES($1,$2,$3,$4,'hello',$5,$6, now() - make_interval(mins => $7))`,
      [id, org, room, room === foreignRoom ? people.outsider : people.member2, parent, chance(0.15), Math.floor(next() * 100)]);
    await add(root.id, null);
    roots.push(root);
    if (chance(0.4)) {
      const reply = { id: randomUUID(), room, root: root.id };
      await add(reply.id, root.id);
      replies.push(reply);
    }
  }
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    for (const table of ['attention_events', 'attention_items', 'notifications', 'native_mention_deliveries', 'native_reference_states', 'action_receipts',
      'agent_action_approvers', 'agent_actions', 'work_intents', 'wiki_citations', 'wiki_pages', 'document_access_requests', 'document_shares', 'job_queue']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await q('DELETE FROM thread_reads WHERE parent_message_id = ANY($1::text[])', [roots.map((root) => root.id)]);
    await q('DELETE FROM messages WHERE org_id = ANY($1::text[]) AND parent_id IS NOT NULL', [orgs]);
    await q('DELETE FROM messages WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [orgs]);
    for (const table of ['tasks', 'projects']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    await fx.teardown();
    await q('DELETE FROM users WHERE id = $1', [removed]).catch(() => undefined);
  }
  await closeDb();
});

/** What the API sends to the database while `run` runs. */
async function statementsOf<T>(run: () => Promise<T>): Promise<{ answer: T; statements: string[] }> {
  const statements: string[] = [];
  const original = pg.Client.prototype.query;
  (pg.Client.prototype as { query: unknown }).query = function record(this: pg.Client, ...parts: unknown[]) {
    if (this !== fx.client) statements.push(typeof parts[0] === 'string' ? parts[0] : String((parts[0] as { text?: string }).text));
    return (original as (...args: unknown[]) => unknown).apply(this, parts);
  };
  try { return { answer: await run(), statements }; } finally { (pg.Client.prototype as { query: unknown }).query = original; }
}
const longest = (statements: string[]) => Math.max(0, ...statements.map((text) => text.length));

/** Notices naming anything a notice can name, alone and together, for every reader. */
async function seedNotices(): Promise<void> {
  const { people, orgId, otherOrgId, workspaceDriveId } = fx;
  const privateDrive = await fx.insertDrive({ kind: 'private' });
  const documents: string[] = [];
  for (const drive of [workspaceDriveId, workspaceDriveId, privateDrive]) {
    const id = randomUUID();
    documents.push(id);
    await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,size_bytes,created_by)
      VALUES($1,$2,$3,'doc','{"type":"doc","content":[]}'::jsonb,'',0,$4)`, [id, orgId, drive, people.owner]);
  }
  await q(`INSERT INTO document_shares(id,org_id,document_id,principal_type,principal_id,role,shared_by) VALUES($1,$2,$3,'user',$4,'view',$5)`,
    [randomUUID(), orgId, documents[2], people.guest, people.owner]);
  const requests: string[] = [];
  for (const [document, status] of [[documents[0], 'pending'], [documents[1], 'declined'], [documents[2], 'pending']] as const) {
    const id = randomUUID();
    requests.push(id);
    await q(`INSERT INTO document_access_requests(id,org_id,document_id,requester_user_id,role_requested,status,decided_by,decided_at)
      VALUES($1,$2,$3,$4,'view',$5::text,CASE WHEN $5::text = 'pending' THEN NULL ELSE $6 END,CASE WHEN $5::text = 'pending' THEN NULL ELSE now() END)`,
    [id, orgId, document, people.guest, status, people.owner]);
  }
  const projects: string[] = [], tasks: string[] = [];
  for (const prefix of ['QPA', 'QPB']) {
    const project = randomUUID();
    projects.push(project);
    await q('INSERT INTO projects(id,org_id,name,prefix,lead_id,task_counter) VALUES($1,$2,$3,$3,$4,3)', [project, orgId, prefix, people.owner]);
    for (const number of [1, 2, 3]) {
      const task = randomUUID();
      tasks.push(task);
      await q('INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [task, orgId, project, number, 'task', people.owner, prefix === 'QPA' && number === 1 ? people.guest : null]);
    }
  }
  const pages: Array<{ id: string; slug: string }> = [];
  for (const [org, scope, writer, space, gone] of [[orgId, 'org', people.owner, null, false], [orgId, 'user', people.member, null, false],
    [orgId, 'space', people.member2, fx.spaces.other, false], [orgId, 'org', people.owner, null, true], [otherOrgId, 'org', people.outsider, null, false]] as const) {
    const page = { id: randomUUID(), slug: `page-${randomUUID()}` };
    pages.push(page);
    await q(`INSERT INTO wiki_pages(id,org_id,scope,user_id,space_id,type,title,slug,content,is_deleted) VALUES($1,$2,$3,$4,$5,'fact','page',$6,'Body',$7)`,
      [page.id, org, scope, writer, space, page.slug, gone]);
  }
  const deliveries = new Map<string, string[]>();
  for (const { id, room } of roots.slice(0, 20)) {
    const source = randomUUID();
    const org = room === foreignRoom ? otherOrgId : orgId;
    const named = some(Object.values(readers), 0.8);
    await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('resource_type','person','resource_id',person)), '[]'::jsonb) FROM unnest($4::text[]) person))`,
    [source, org, id, named]);
    for (const recipient of Object.values(readers)) {
      const delivery = randomUUID();
      await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)`,
        [delivery, org, source, recipient, people.owner]);
      deliveries.set(recipient, [...(deliveries.get(recipient) ?? []), delivery]);
    }
  }
  const anyRoom = () => pick([...rooms, randomUUID()]), anyMessage = () => pick([...roots, ...replies]).id, anyTask = () => pick([...tasks, randomUUID()]);
  const types = ['mention', 'mention', 'thread_reply', 'dm', 'task_assigned', 'task_updated', 'system', 'wiki_update', 'document_access_request', 'document_comment'];
  const known = new Set((await q(`SELECT unnest(enum_range(NULL::notification_type))::text AS type`)).rows.map((row) => row.type as string));
  for (let at = 0; at < 480; at += 1) {
    const person = Object.values(readers)[at % Object.values(readers).length]!;
    const parts: Array<() => Record<string, unknown>> = [
      () => ({ space_id: anyRoom() }), () => ({ message_id: anyMessage() }), () => ({ native_mention_delivery_id: pick([...deliveries.get(person)!, randomUUID()]) }),
      () => ({ document_id: pick([...documents, randomUUID()]) }), () => ({ drive_id: pick([workspaceDriveId, privateDrive]) }),
      () => ({ wiki_page_id: pick(pages).id }), () => ({ task_id: anyTask() }), () => ({ parent_task_id: anyTask() }), () => ({ taskId: anyTask() }),
      () => ({ task_ids: [anyTask(), anyTask()] }), () => ({ blocking_deps: [anyTask()] }), () => ({ project_id: pick(projects) }),
      () => ({ projectId: pick(projects) }), () => ({ subtype: 'access_request', document_id: documents[0], access_request_id: pick(requests) }),
      () => ({ reason: 'other', count: 3 }),
    ];
    const odd = chance(0.06) ? pick([null, [], ['task_id'], 'task_id', 7]) : undefined;
    const metadata = odd !== undefined ? odd : Object.assign({}, ...Array.from({ length: pick([0, 1, 1, 1, 2, 2, 3]) }, () => pick(parts)()));
    const link = pick([null, null, null, '/inbox', `/chat?space=${anyRoom()}`, `/chat?space=${pick(roots).room}&message=${anyMessage()}`, `/spaces/${anyRoom()}`,
      `/tasks?task=${anyTask()}`, '/tasks?task=QPA-1', '/tasks?task=qpb%2D2', `/tasks?view=board&project=${pick(projects)}`, '/tasks', `/knowledge?slug=${pick(pages).slug}`]);
    const id = randomUUID();
    noticeIds.push(id);
    await q('INSERT INTO notifications(id,org_id,user_id,type,title,link,metadata) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [id, orgOf(person), person, pick(types.filter((type) => known.has(type))), 'notice', link, metadata === null ? null : JSON.stringify(metadata)]);
  }
  // One of each kind that is surely shown and one that is surely hidden, whatever the seed.
  const live = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [live, orgId, fx.spaces.team, people.member2]);
  const source = randomUUID(), told = randomUUID();
  await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',$4::jsonb)`,
    [source, orgId, live, JSON.stringify([{ resource_type: 'person', resource_id: people.member }])]);
  await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
    [told, orgId, source, people.member, people.owner]);
  for (const [person, type, metadata] of [
    [people.member, 'wiki_update', { wiki_page_id: pages[0]!.id }], [people.member, 'wiki_update', { wiki_page_id: pages[3]!.id }],
    [people.member, 'mention', { native_mention_delivery_id: told }], [people.owner, 'mention', { native_mention_delivery_id: told }],
    [people.member, 'mention', { space_id: fx.spaces.team }], [people.member, 'mention', { space_id: fx.spaces.other }],
    [people.member, 'mention', { message_id: live }], [people.member, 'mention', { message_id: randomUUID() }],
    [people.member, 'system', { document_id: documents[0] }], [people.member, 'system', { document_id: documents[2] }],
    [people.member, 'system', { drive_id: workspaceDriveId }], [people.member, 'system', { drive_id: privateDrive }],
    [people.guest, 'system', { task_id: tasks[0] }], [people.guest, 'system', { task_id: tasks[4] }],
  ] as const) {
    const id = randomUUID();
    noticeIds.push(id);
    await q('INSERT INTO notifications(id,org_id,user_id,type,title,metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb)', [id, orgId, person, type, 'notice', JSON.stringify(metadata)]);
  }
}

const recipient = sql`${notifications.user_id}`, metadata = sql`${notifications.metadata}`, org = sql`${notifications.org_id}`;
const shownBy = async (rule: ReturnType<typeof wholeNoticeRule>, ids: readonly string[]) => new Set(
  (await db.select({ id: notifications.id }).from(notifications).where(and(inArray(notifications.id, [...ids]), rule))).map((row) => row.id));
let shapes = new Map<string, NoticeShape>();
let oldVisible = new Set<string>();
const parts = Object.keys(EVERY_NOTICE) as Array<keyof NoticeShape>;

test('the notice rule planned for what the notices name shows exactly what the whole rule shows', { skip }, async () => {
  await seedNotices();
  oldVisible = await shownBy(wholeNoticeRule(recipient, metadata, org), noticeIds);
  const rows = await db.select({ id: notifications.id, user_id: notifications.user_id, ...notificationShapeColumns }).from(notifications)
    .where(inArray(notifications.id, noticeIds));
  shapes = new Map(rows.map((row) => [row.id, noticeShapeOf([row])]));
  for (const part of parts) {
    const naming = rows.filter((row) => row[part]);
    assert.ok(naming.some((row) => oldVisible.has(row.id)) && naming.some((row) => !oldVisible.has(row.id)), `${part}: some shown, some hidden`);
  }
  for (const [name, id] of Object.entries(readers)) assert.ok(rows.some((row) => row.user_id === id && !oldVisible.has(row.id)), `${name}: some hidden`);

  // Rows that name the same things, together; then random mixtures.
  const groups = new Map<string, string[]>();
  for (const [id, shape] of shapes) groups.set(JSON.stringify(shape), [...(groups.get(JSON.stringify(shape)) ?? []), id]);
  assert.ok(groups.size > 25, `${groups.size} shapes`);
  for (const ids of [...groups.values(), ...Array.from({ length: 30 }, () => some(noticeIds, pick([0.005, 0.02, 0.1])))]) {
    if (ids.length === 0) continue;
    const shape = noticeShapeOf(rows.filter((row) => ids.includes(row.id)));
    assert.deepEqual(sorted(await shownBy(nativeNotificationAccessSql(recipient, metadata, org, undefined, undefined, shape), ids)),
      sorted(ids.filter((id) => oldVisible.has(id))), JSON.stringify(shape));
  }
  // Fail closed: a row naming something the rule was not planned for is hidden; every other row is answered as before.
  for (const part of parts) {
    const without = await shownBy(nativeNotificationAccessSql(recipient, metadata, org, undefined, undefined, { ...EVERY_NOTICE, [part]: false }), noticeIds);
    assert.deepEqual(sorted(without), sorted([...oldVisible].filter((id) => !shapes.get(id)![part])), `without ${part}`);
  }
});

test('live delivery of notices reaches the recipients it reached before', { skip }, async () => {
  for (let round = 0; round < 25; round += 1) {
    const targets = (await db.select({ id: notifications.id, org_id: notifications.org_id, user_id: notifications.user_id }).from(notifications)
      .where(inArray(notifications.id, [pick(noticeIds), ...some(noticeIds, pick([0, 0.02, 0.2]))])));
    assert.equal(await emitVisibleNotifications(targets), targets.filter((target) => oldVisible.has(target.id)).length);
  }
  const chat = noticeIds.find((id) => oldVisible.has(id) && JSON.stringify(shapes.get(id)) === JSON.stringify({ ...noticeShapeOf([]), space: true }))!;
  const whole = longest((await statementsOf(() => shownBy(wholeNoticeRule(recipient, metadata, org), [chat]))).statements);
  const [target] = await db.select({ id: notifications.id, org_id: notifications.org_id, user_id: notifications.user_id }).from(notifications).where(eq(notifications.id, chat));
  const sent = await statementsOf(() => emitVisibleNotifications([target!]));
  assert.ok(longest(sent.statements) < whole / 4, `a chat notice: ${longest(sent.statements)} characters, the whole rule ${whole}`);
});

test('marking a notice shown answers and writes as before, for its recipient and nobody else', { skip }, async () => {
  const shownAt = async (id: string) => (await q(`SELECT metadata->>'shown_in_app_at' AS at FROM notifications WHERE id=$1`, [id])).rows[0].at as string | null;
  const objects = new Set((await q(`SELECT id FROM notifications WHERE id = ANY($1::text[]) AND (metadata IS NULL OR jsonb_typeof(metadata) = 'object')`, [noticeIds]))
    .rows.map((row) => row.id as string));
  const tally = { shown: 0, hidden: 0 };
  for (const id of some(noticeIds.filter((candidate) => objects.has(candidate)), 0.35)) {
    const { rows: [{ user_id: owner }] } = await q('SELECT user_id FROM notifications WHERE id=$1', [id]);
    const other = pick(Object.values(readers).filter((person) => person !== owner));
    assert.equal((await fx.request(other, 'POST', `/api/notifications/${id}/shown`)).status, 404, 'somebody else\'s');
    assert.equal(await shownAt(id), null);
    const first = await statementsOf(() => fx.request(owner, 'POST', `/api/notifications/${id}/shown`));
    assert.equal(first.answer.status, oldVisible.has(id) ? 204 : 404);
    const at = await shownAt(id);
    assert.equal(at !== null, oldVisible.has(id));
    assert.ok(first.statements.filter((text) => text.length > 1_500).length <= 1, 'the access rule is planned once');
    assert.equal((await fx.request(owner, 'POST', `/api/notifications/${id}/shown`)).status, oldVisible.has(id) ? 204 : 404, 'again');
    assert.equal(await shownAt(id), at, 'the first time is kept');
    tally[oldVisible.has(id) ? 'shown' : 'hidden'] += 1;
  }
  assert.ok(tally.shown > 10 && tally.hidden > 10, JSON.stringify(tally));
});

test('Inbox items show exactly what the whole rule shows, read together and one by one', { skip }, async () => {
  // Each notice as the item it becomes, under several source types, and the same item without a notice.
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link,metadata)
    SELECT gen_random_uuid()::text, n.org_id, n.user_id, n.type::text, 'updates', gen_random_uuid()::text, s.type,
      CASE s.type WHEN 'message' THEN COALESCE(n.metadata->>'message_id', 'none') WHEN 'task' THEN COALESCE(n.metadata->>'task_id', 'none')
        WHEN 'native_mention' THEN COALESCE(n.metadata->>'native_mention_delivery_id', 'none') WHEN 'document' THEN COALESCE(n.metadata->>'document_id', 'none') ELSE n.id END,
      'item', n.link, (CASE WHEN jsonb_typeof(n.metadata) = 'object' THEN n.metadata ELSE '{}'::jsonb END)
        || CASE WHEN right(n.id, 1) < '3' THEN '{}'::jsonb ELSE jsonb_build_object('legacy_notification_id', n.id) END
    FROM notifications n CROSS JOIN (VALUES ('notification'), ('message'), ('task'), ('native_mention'), ('document')) s(type)
    WHERE n.id = ANY($1::text[]) AND (s.type = 'notification' OR hashtext(n.id || s.type) % 3 = 0)`, [noticeIds]);
  for (const [name, person] of Object.entries(readers)) {
    const mine = eq(attentionItems.user_id, person);
    const items = await db.select().from(attentionItems).where(mine);
    const expected = new Set((await db.select({ id: attentionItems.id }).from(attentionItems).where(and(mine, wholeAttentionRule(person, 'all')))).map((row) => row.id));
    for (const share of [1, 0.3, 0.1, 0.05, 0.02]) {
      const ids = some(items, share).map((item) => item.id);
      if (ids.length === 0) continue;
      const these = and(mine, inArray(attentionItems.id, ids));
      const read = await readAttentionWithSourceTypes(these, (tx, scope) => tx.select({ id: attentionItems.id }).from(attentionItems)
        .where(and(these, visibleAttentionCondition(person, scope))));
      assert.deepEqual(sorted(read.map((row) => row.id)), sorted(ids.filter((id) => expected.has(id))), `${name}, ${ids.length} items`);
    }
    for (const item of some(items, 0.3)) assert.equal(await attentionItemStillVisible(item), expected.has(item.id), `${name}, ${item.source_type} ${item.id}`);
    assert.equal(await attentionItemStillVisible({ ...items[0]!, version: items[0]!.version + 1 }), false, 'a changed item');
  }
});

test('the Knowledge marks of a chat are the ones all its statements gave', { skip }, async () => {
  const { people, orgId, otherOrgId, spaces } = fx;
  const all = [...roots, ...replies];
  const team = all.filter(({ room }) => room === spaces.team).map(({ id }) => id);
  const quiet = await statementsOf(() => messageKnowledgeSources(orgId, people.member, spaces.team, team));
  assert.deepEqual(quiet.answer, []);
  assert.equal(quiet.statements.length, 1, 'no message is a source of a page: one short statement');
  for (let at = 0; at < 120; at += 1) {
    const home = chance(0.85), id = randomUUID(), slug = `mark-${id}`;
    const scope = home ? pick(['org', 'org', 'org', 'user', 'space'] as const) : 'org';
    const message = pick(all).id, via = pick(['citation', 'origin', 'receipt'] as const);
    await q(`INSERT INTO wiki_pages(id,org_id,scope,user_id,space_id,type,title,slug,content,is_deleted,origin_message_id,origin_space_id,updated_at)
      VALUES($1,$2,$3,$4,$5,'fact',$6,$6,'Body',$7,$8,$9, now() - make_interval(mins => $10))`,
    [id, home ? orgId : otherOrgId, scope, home ? pick([people.owner, people.member, people.member2]) : people.outsider, scope === 'space' ? pick([spaces.team, spaces.other]) : null,
      slug, chance(0.1), via === 'origin' ? message : null, chance(0.3) ? pick(rooms) : null, at % 7]);
    if (via === 'citation') {
      await q(`INSERT INTO wiki_citations(id,org_id,page_id,source_type,source_id,source_space_id) VALUES($1,$2,$3,'message',$4,$5)`,
        [randomUUID(), chance(0.2) ? null : home ? orgId : otherOrgId, id, message, chance(0.3) ? pick(rooms) : null]);
    } else if (via === 'receipt') {
      await q(`INSERT INTO work_intents(id,org_id,space_id,source_message_id,source_user_id,kind,status,title,proposed_action,dedupe_key,metadata)
        VALUES($1,$2,$3,$4,$5,'decision_candidate',$6,'receipt',$7,$1,$8::jsonb)`,
      [randomUUID(), chance(0.9) ? orgId : otherOrgId, chance(0.3) ? pick(rooms) : null, message, people.member, pick(['converted', 'converted', 'proposed']),
        pick(['wiki_create', 'wiki_update']), JSON.stringify({ converted_wiki_slug: slug, ...(chance(0.7) ? { converted_wiki_page_id: id } : {}) })]);
    }
  }
  let found = 0;
  for (const [name, person] of Object.entries(readers)) {
    for (const room of rooms) {
      for (const share of [1, 0.2]) {
        const ids = [...some(all, share).map(({ id }) => id), randomUUID()];
        const answer = await messageKnowledgeSources(orgOf(person), person, room, ids);
        assert.deepEqual(answer, await reference.messageKnowledgeSources(orgOf(person), person, room, ids), `${name}, room ${rooms.indexOf(room)}`);
        found += answer.length;
      }
    }
  }
  assert.ok(found > 20, `${found} marks`);
});

test('reading a chat marks the mentions it marked before as seen', { skip }, async () => {
  const { orgId } = fx;
  const quiet = await statementsOf(() => markChatMentionsSeen({ orgId, userId: fx.people.member, spaceId: quietRoom }));
  assert.equal(quiet.answer, 0);
  assert.equal(quiet.statements.length, 1, 'no unseen mention in the room: one short statement');
  assert.ok(longest(quiet.statements) < 1_500, `without the access rule: ${longest(quiet.statements)} characters`);
  let marked = 0;
  await q("DELETE FROM attention_items WHERE org_id = ANY($1::text[])", [[orgId, fx.otherOrgId]]);
  for (const { id, room } of [...roots.slice(20), ...replies]) {
    const source = randomUUID(), home = room === foreignRoom ? fx.otherOrgId : orgId;
    const named = some(Object.values(readers), 0.8);
    await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('resource_type','person','resource_id',person)), '[]'::jsonb) FROM unnest($4::text[]) person))`, [source, home, id, named]);
    for (const person of Object.values(readers)) {
      const delivery = randomUUID();
      await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
        [delivery, home, source, person, fx.people.owner]);
      await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,state) VALUES($1,$2,$3,'mention','needs_you',$1,'native_mention',$4,'m',$5)`,
        [randomUUID(), home, person, delivery, chance(0.8) ? 'open_unseen' : 'acknowledged']);
    }
  }
  await q(`UPDATE space_members SET last_read_at = now() - interval '40 minutes' WHERE space_id = ANY($1::text[])`, [rooms]);
  const seenOf = async (person: string) => (await q(`SELECT id FROM attention_items WHERE user_id=$1 AND state='open_seen'`, [person])).rows.map((row) => row.id as string);
  const root = pick(replies).root;
  for (const [name, person] of Object.entries(readers)) {
    await q('INSERT INTO thread_reads(id,user_id,parent_message_id,last_read_at) VALUES($1,$2,$3,now())', [randomUUID(), person, root]);
    const one = (await q(`SELECT id FROM attention_items WHERE user_id=$1 AND state='open_unseen' ORDER BY id LIMIT 1`, [person])).rows[0].id as string;
    const expectedOne = await reference.mentionsReadInChat(orgOf(person), person, sql`ai.id = ${one}`);
    assert.equal(await markDeliveredMentionSeenIfRead({ orgId: orgOf(person), userId: person, itemId: one }), expectedOne.length > 0, `${name}, one item`);
    for (const [read, which] of [
      ...rooms.map((room) => [{ spaceId: room }, sql`m.space_id = ${room} AND m.parent_id IS NULL`] as const),
      [{ parentId: root }, sql`m.parent_id = ${root}`] as const,
    ]) {
      const seenBefore = await seenOf(person);
      const expected = await reference.mentionsReadInChat(orgOf(person), person, which);
      assert.equal(await markChatMentionsSeen({ orgId: orgOf(person), userId: person, ...read }), expected.length, name);
      assert.deepEqual(sorted(await seenOf(person)), sorted([...seenBefore, ...expected]), name);
      marked += expected.length;
    }
  }
  assert.ok(marked > 10, `${marked} marked`);
});

test('the finished actions of a room are the ones listed before', { skip }, async () => {
  const { people, orgId, otherOrgId } = fx;
  const listed = async (person: string, room: string, since?: string) => {
    const response = await fx.request(person, 'GET', `/api/agent/actions/settled-by-space?space_id=${room}${since ? `&since=${encodeURIComponent(since)}` : ''}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as Array<{ id: string }>).map((row) => row.id);
  };
  const quiet = await statementsOf(() => listed(people.member, fx.spaces.team));
  assert.deepEqual(quiet.answer, []);
  assert.ok(longest(quiet.statements) < 3_000, `nothing finished in the room: ${longest(quiet.statements)} characters`);
  for (let at = 0; at < 200; at += 1) {
    const { id: message, room } = pick(roots), id = randomUUID();
    const status = pick(['approved', 'approved', 'rejected', 'pending'] as const), requester = pick([people.owner, people.member, people.guest, removed]);
    const settledAt = new Date(Date.now() - Math.floor(next() * 7_200_000));
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source,message_id,approved_by_user_id,executed_at,error)
      VALUES($1,$2,$3,$4,'{"title":"t"}'::jsonb,'quick',$5,$6,$7,$8,$9,$10)`,
    [id, room === foreignRoom ? otherOrgId : orgId, requester, pick(['create_task', 'create_task', 'post_message', 'module_record_create', 'chat_mention']), status,
      pick(['mention', 'mention', 'defty_capture']), message, status === 'approved' && chance(0.7) ? people.owner : null,
      status === 'approved' && chance(0.9) ? settledAt : null, chance(0.1) ? 'failed' : null]);
    if (status === 'rejected' && chance(0.8)) {
      await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision,decided_at) VALUES($1,$2,$3,$4,'rejected',$5)`,
        [randomUUID(), room === foreignRoom ? otherOrgId : orgId, id, people.owner, settledAt]);
    }
  }
  const roles = new Map((await q('SELECT user_id, role FROM org_members WHERE user_id = ANY($1::text[])', [Object.values(readers)])).rows.map((row) => [row.user_id as string, row.role as string]));
  let found = 0;
  for (const [name, person] of Object.entries(readers)) {
    for (const room of [...rooms, quietRoom]) {
      for (const since of [undefined, new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 60_000).toISOString()]) {
        const user = { id: person, org_id: orgOf(person), role: roles.get(person) };
        const expected = await canReadSpace(room, person, user.org_id) ? await reference.settledInRoomIds(user, room, since) : [];
        const answer = await listed(person, room, since);
        assert.deepEqual(answer, expected, `${name}, room ${rooms.indexOf(room)}, since ${since}`);
        found += answer.length;
      }
    }
  }
  assert.ok(found > 15, `${found} listed`);
});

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
import { after, before, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import pg from 'pg';
import { attentionItems, notifications } from '@deft/db/schema';
import {
  ATTENTION_SOURCE_TYPES, ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE, attentionItemStillVisible, filterVisibleAttentionItemsForDelivery, lockedAttentionIdsSql,
  readAttentionWithSourceTypes, recordAttentionFeedback, transitionAttentionItem, visibleAttentionCondition, writeAttentionWithSourceTypes,
} from '../src/lib/attention.js';
import { markChatMentionsSeen, markDeliveredMentionSeenIfRead } from '../src/lib/chat-mention-seen.js';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { messageKnowledgeSources } from '../src/lib/message-knowledge-sources.js';
import {
  EVERY_NOTICE, nativeNotificationAccessSql, noticeShapeColumns, noticeShapeOf, notificationShapeColumns, type NoticeShape,
} from '../src/lib/native-mention-visibility.js';
import { emitVisibleNotifications } from '../src/lib/notification-delivery.js';
import { canReadSpace } from '../src/lib/space-membership.js';
import { attentionPushPayload } from '../src/lib/web-push.js';
import { agentRoutes } from '../src/routes/agent.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import {
  nativeNotificationAccessSql as noticeRule170, visibleAttentionCondition as attentionRule170,
} from './fixtures/attention-rule-170-reference.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import * as reference from './fixtures/query-planning-reference.js';
import { signOffNoticeVisibleSql } from '../src/lib/task-sign-off-sql.js';
import { taskAliasColumns, visibleTaskSql } from '../src/lib/task-visibility.js';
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
let employee = '';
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
    routes: [{ path: '/api/notifications', app: notificationRoutes }, { path: '/api/agent', app: agentRoutes }, { path: '/api/attention', app: attentionRoutes }],
  });
  const { people, spaces, orgId, otherOrgId } = fx;
  employee = (await q('SELECT id FROM agent_employees WHERE org_id=$1', [orgId])).rows[0].id as string;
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
      'agent_action_approvers', 'agent_actions', 'work_intents', 'wiki_citations', 'wiki_pages', 'document_access_requests', 'document_shares', 'events', 'task_sign_offs', 'job_queue']) {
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

/** What the API sends to the database while `run` runs, and how many rows each statement gave. */
async function statementsOf<T>(run: () => Promise<T>): Promise<{ answer: T; statements: string[]; rowCounts: number[] }> {
  const statements: string[] = [], rowCounts: number[] = [];
  const original = pg.Client.prototype.query;
  (pg.Client.prototype as { query: unknown }).query = function record(this: pg.Client, ...parts: unknown[]) {
    const result = (original as (...args: unknown[]) => unknown).apply(this, parts);
    if (this !== fx.client) {
      const at = statements.push(typeof parts[0] === 'string' ? parts[0] : String((parts[0] as { text?: string }).text)) - 1;
      rowCounts[at] = 0;
      if (result instanceof Promise) result.then((given: pg.QueryResult) => { rowCounts[at] = given?.rows?.length ?? 0; }, () => undefined);
    }
    return result;
  };
  try { return { answer: await run(), statements, rowCounts }; } finally { (pg.Client.prototype as { query: unknown }).query = original; }
}
const longest = (statements: string[]) => Math.max(0, ...statements.map((text) => text.length));
/** Without the transaction's own begin and commit. */
const reads = (statements: string[]) => statements.filter((text) => /^\s*select/i.test(text));
/** The tables only one check of the notice rule reads. */
const CHECKS: Record<'wiki' | 'delivery' | 'message' | 'document' | 'drive' | 'work', RegExp> = {
  wiki: /\bwiki_pages\b/, delivery: /\bnative_mention_deliveries\b/, message: /\bnlm\b/, document: /\bdocument_shares\b/,
  drive: /\bdrive_id\b[^;]*\bdrive_members\b/, work: /jsonb_each_text/,
};
const checksIn = (statements: string[]) => (Object.keys(CHECKS) as Array<keyof typeof CHECKS>).filter((name) => statements.some((text) => CHECKS[name].test(text)));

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
  // Two answered sign-offs, the second of a task in the trash.
  const trash = randomUUID(), signOffs = [randomUUID(), randomUUID()];
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,is_deleted) VALUES($1,$2,$3,4,'task',$4,true)", [trash, orgId, projects[0], people.owner]);
  for (const [at, task] of [tasks[0], trash].entries()) {
    await q(`INSERT INTO task_sign_offs(id,org_id,task_id,asked_by,person_id,version,status,closed_at) VALUES($1,$2,$3,$4,$4,'v','signed_off',now())`,
      [signOffs[at], orgId, task, people.owner]);
  }
  // One of each kind that is surely shown and one that is surely hidden, whatever the seed.
  const live = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [live, orgId, fx.spaces.team, people.member2]);
  const source = randomUUID(), told = randomUUID();
  await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',$4::jsonb)`,
    [source, orgId, live, JSON.stringify([{ resource_type: 'person', resource_id: people.member }])]);
  await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
    [told, orgId, source, people.member, people.owner]);
  const apps = [randomUUID(), randomUUID()];
  for (const [at, app] of apps.entries()) {
    await q(`INSERT INTO module_installations(id,org_id,module_id,slug,source,is_enabled,disabled_at,installed_by_actor_type,installed_by_actor_id,updated_by_actor_type,updated_by_actor_id)
      VALUES($1,$2,$1,$1,'sideloaded',$3,CASE WHEN $3 THEN NULL ELSE now() END,'human','x','human','x')`, [app, orgId, at === 0]);
  }
  for (const [person, type, metadata] of [
    [people.member, 'wiki_update', { wiki_page_id: pages[0]!.id }], [people.member, 'wiki_update', { wiki_page_id: pages[3]!.id }],
    [people.member, 'mention', { native_mention_delivery_id: told }], [people.owner, 'mention', { native_mention_delivery_id: told }],
    [people.member, 'mention', { space_id: fx.spaces.team }], [people.member, 'mention', { space_id: fx.spaces.other }],
    [people.member, 'mention', { message_id: live }], [people.member, 'mention', { message_id: randomUUID() }],
    [people.member, 'system', { document_id: documents[0] }], [people.member, 'system', { document_id: documents[2] }],
    [people.member, 'system', { drive_id: workspaceDriveId }], [people.member, 'system', { drive_id: privateDrive }],
    [people.member, 'task_updated', { sign_off_id: signOffs[0] }], [people.member, 'task_updated', { sign_off_id: signOffs[1] }],
    [people.member, 'mention', { task_id: tasks[0] }], [people.member, 'mention', { task_id: trash }], [people.member, 'mention', { task_id: randomUUID() }],
    [people.guest, 'system', { task_id: tasks[0] }], [people.guest, 'system', { task_id: tasks[4] }],
    [people.owner, 'system', { type: 'manager_pulse', redCount: 1 }], [people.owner, 'system', { digest_full: 'The week' }],
    [people.guest, 'system', { type: 'manager_pulse', redCount: 1 }], [people.member, 'system', { digest_full: 'The week' }],
    [people.owner, 'system', { type: 'burnout_alert', confidence: 1 }], [people.member, 'system', { type: 'burnout_alert', confidence: 1 }],
    [people.guest, 'system', { digest_full: 'The week', task_id: tasks[0] }],
    // Shown for the delivery and for the document, whatever the room and the drive named beside them.
    [people.member, 'mention', { native_mention_delivery_id: told, space_id: fx.spaces.other }],
    [people.member, 'system', { document_id: documents[0], drive_id: privateDrive }],
    // Records of an app that is on, and of one that is off.
    [people.member, 'reminder', { named_app_id: apps[0] }], [people.guest, 'reminder', { named_app_id: apps[0] }], [people.owner, 'reminder', { named_app_id: apps[1] }],
    [people.member2, 'reminder', { named_app_id: apps[0], document_id: 'gone' }], [people.member2, 'reminder', { named_app_id: 'gone' }],
  ] as const) {
    const id = randomUUID();
    noticeIds.push(id);
    await q('INSERT INTO notifications(id,org_id,user_id,type,title,metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb)', [id, orgId, person, type, 'notice', JSON.stringify(metadata)]);
  }
}

/** The team pulse, a strain alert and the weekly digest: only for who is an owner or an admin now. */
const leadersOnly = (reader: Parameters<typeof noticeRule170>[0], names: Parameters<typeof noticeRule170>[1], orgId: Parameters<typeof noticeRule170>[2]) => sql`(
  (${names}->>'type' IS DISTINCT FROM 'manager_pulse' AND ${names}->>'type' IS DISTINCT FROM 'burnout_alert' AND ${names}->>'digest_full' IS NULL)
  OR (SELECT lead.role::text FROM org_members lead WHERE lead.org_id = ${orgId} AND lead.user_id = ${reader} AND lead.is_active) IN ('owner', 'admin'))`;
/** A plain "@Name" in a task: only while the task is there and the reader, a member now, may see it. */
const mentionInTask = (reader: Parameters<typeof noticeRule170>[0], names: Parameters<typeof noticeRule170>[1], orgId: Parameters<typeof noticeRule170>[2], type: SQL) => sql`(
  ${type}::text <> 'mention' OR ${names}->>'task_id' IS NULL
  OR (EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${orgId} AND m.user_id = ${reader} AND m.is_active)
    AND EXISTS (SELECT 1 FROM tasks named JOIN projects home ON home.id = named.project_id WHERE named.id = ${names}->>'task_id' AND named.org_id = ${orgId}
      AND NOT named.is_deleted AND NOT home.is_deleted AND ${visibleTaskSql(reader, taskAliasColumns('named'))})))`;
/** Records of an app: only for a member of now who is no guest, while the app is on. */
const namesApp = (reader: Parameters<typeof noticeRule170>[0], names: Parameters<typeof noticeRule170>[1], orgId: Parameters<typeof noticeRule170>[2]) => sql`(
  ${names}->>'named_app_id' IS NULL
  OR (EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${orgId} AND m.user_id = ${reader} AND m.is_active AND m.role IN ('owner', 'admin', 'member'))
    AND EXISTS (SELECT 1 FROM module_installations a WHERE a.id = ${names}->>'named_app_id' AND a.org_id = ${orgId} AND a.is_enabled AND NOT a.is_deleted)))`;
/** The whole rule: release 170's, and since 172 the check of a sign-off that a notice names, that of a mention in a task, who a notice for leaders is shown to, and that of records of an app. */
const wholeNoticeRule: typeof noticeRule170 = (reader, names, orgId, ...rest) => {
  const signOff = sql`(${names}->>'sign_off_id')`;
  return sql`(${noticeRule170(reader, names, orgId, ...rest)} AND (${signOff} IS NULL OR ${signOffNoticeVisibleSql(reader, signOff, orgId)}) AND ${leadersOnly(reader, names, orgId)}
    AND ${namesApp(reader, names, orgId)} AND ${mentionInTask(reader, names, orgId, rest[1] ?? sql`${notifications.type}`)})`;
};
/** The same for an item that came from a notice. */
const wholeAttentionRule: typeof attentionRule170 = (reader, scope) => {
  const signOff = sql`(${attentionItems.metadata}->>'sign_off_id')`;
  return sql<boolean>`(${attentionRule170(reader, scope)} AND (${attentionItems.metadata}->>'legacy_notification_id' IS NULL OR ${signOff} IS NULL
    OR ${signOffNoticeVisibleSql(reader, signOff, sql`${attentionItems.org_id}`)})
    AND (${attentionItems.metadata}->>'legacy_notification_id' IS NULL OR (${leadersOnly(reader, sql`${attentionItems.metadata}`, sql`${attentionItems.org_id}`)}
      AND ${namesApp(reader, sql`${attentionItems.metadata}`, sql`${attentionItems.org_id}`)}
      AND ${mentionInTask(reader, sql`${attentionItems.metadata}`, sql`${attentionItems.org_id}`, sql`${attentionItems.kind}`)})))`;
};
const recipient = sql`${notifications.user_id}`, metadata = sql`${notifications.metadata}`, org = sql`${notifications.org_id}`;
const shownBy = async (rule: ReturnType<typeof wholeNoticeRule>, ids: readonly string[]) => new Set(
  (await db.select({ id: notifications.id }).from(notifications).where(and(inArray(notifications.id, [...ids]), rule))).map((row) => row.id));
let shapes = new Map<string, NoticeShape>();
let oldVisible = new Set<string>();
const parts = Object.keys(EVERY_NOTICE) as Array<keyof NoticeShape>;

// Its own start for each test, by its name: how much one draws can depend on random ids, and the next would not be the same with the same seed.
beforeEach((t) => { state = [...t.name].reduce((sum, letter) => Math.imul(sum, 31) + letter.codePointAt(0)!, seed) >>> 0; });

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
  // What a notice names besides its mention delivery, or besides its document, is no part of its rule.
  const raw = new Map((await db.select({ id: notifications.id, metadata: notifications.metadata }).from(notifications)
    .where(inArray(notifications.id, noticeIds))).map((row) => [row.id, (row.metadata ?? {}) as Record<string, unknown>]));
  const naming = (key: string, also: string[]) => rows.filter((row) => typeof raw.get(row.id)![key] === 'string' && also.some((name) => name in raw.get(row.id)!));
  const delivered = naming('native_mention_delivery_id', ['space_id', 'message_id']), documented = naming('document_id', ['drive_id']);
  assert.ok(delivered.length > 0 && documented.length > 0, `${delivered.length} with a delivery and a place, ${documented.length} with a document and a drive`);
  for (const row of delivered) assert.deepEqual([row.delivery, row.space, row.message], [true, false, false]);
  for (const row of documented) assert.deepEqual([row.document, row.drive], [true, false]);
  // Each rule on every notice: those inside its shape are answered as before, every other is hidden.
  for (const key of groups.keys()) {
    const shape = JSON.parse(key) as NoticeShape;
    assert.deepEqual(sorted(await shownBy(nativeNotificationAccessSql(recipient, metadata, org, undefined, undefined, shape), noticeIds)),
      sorted([...oldVisible].filter((id) => parts.every((part) => shape[part] || !shapes.get(id)![part]))), `every notice under ${key}`);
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
  const gone = await statementsOf(() => emitVisibleNotifications([{ ...target!, id: randomUUID() }]));
  assert.equal(gone.answer, 0);
  assert.equal(reads(gone.statements).length, 1, 'no notice left: only the short statement');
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
    assert.ok(first.statements.filter((text) => text.length > 2_000).length <= 1, 'the access rule is planned once');
    assert.equal((await fx.request(owner, 'POST', `/api/notifications/${id}/shown`)).status, oldVisible.has(id) ? 204 : 404, 'again');
    assert.equal(await shownAt(id), at, 'the first time is kept');
    tally[oldVisible.has(id) ? 'shown' : 'hidden'] += 1;
  }
  assert.ok(tally.shown > 10 && tally.hidden > 10, JSON.stringify(tally));
});

/** Waiting actions of every requester, some an agent's and some it was asked for in a room; the first is the member's own. */
async function seedWaitingActions(): Promise<string[]> {
  const { people, orgId } = fx;
  const actions: string[] = [];
  for (let at = 0; at < 24; at += 1) {
    const id = randomUUID(), byAgent = at > 0 && chance(0.4), event = byAgent && chance(0.5) ? randomUUID() : null, asked = pick(roots.filter(({ room }) => room !== foreignRoom));
    if (event) {
      await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,actor_user_id,idempotency_key) VALUES($1,$2,$3,'mention','message',$4,$5,$6,$1)`,
        [event, orgId, employee, asked.id, asked.room, people.member2]);
    }
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,source,message_id,agent_employee_id,channel_event_id)
      VALUES($1,$2,$3,$4,'{"title":"t"}'::jsonb,'quick',$5,$6,$7,$8)`,
    [id, orgId, at === 0 ? people.member : pick([people.owner, people.member, people.member2, people.guest, removed]), pick(['create_task', 'post_message']),
      at > 0 && !byAgent && chance(0.3) ? 'defty_capture' : 'mention', at > 0 && !event && chance(0.5) ? asked.id : null, byAgent ? employee : null, event]);
    actions.push(id);
  }
  return actions;
}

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
  // Approvals and requests for access, in everyone's Inbox: on their own, and as the item of a notice.
  const requests = (await q('SELECT id FROM document_access_requests WHERE org_id=$1', [fx.orgId])).rows.map((row) => row.id as string);
  for (const [type, sources] of [['agent_action', await seedWaitingActions()], ['document_access_request', requests]] as const) {
    await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link,metadata)
      SELECT gen_random_uuid()::text, $1, person, 'approval', 'needs_you', gen_random_uuid()::text, $2, source, 'item', n.link,
        CASE WHEN n.id IS NULL THEN '{}'::jsonb ELSE n.metadata || jsonb_build_object('legacy_notification_id', n.id) END
      FROM unnest($3::text[]) source CROSS JOIN unnest($4::text[]) person
      CROSS JOIN LATERAL (SELECT NULL::text AS id, NULL::text AS link, NULL::jsonb AS metadata
        UNION ALL (SELECT id, link, metadata FROM notifications WHERE user_id = person AND id = ANY($5::text[]) AND jsonb_typeof(metadata) = 'object'
          ORDER BY hashtext(id || source) LIMIT 1)) n`,
    [fx.orgId, type, sources, Object.values(readers).filter((person) => person !== fx.people.outsider), noticeIds]);
  }
  const everyone: Array<typeof attentionItems.$inferSelect> = [], shown = new Set<string>();
  for (const [name, person] of Object.entries(readers)) {
    const mine = eq(attentionItems.user_id, person);
    const items = await db.select().from(attentionItems).where(mine);
    const expected = new Set((await db.select({ id: attentionItems.id }).from(attentionItems).where(and(mine, wholeAttentionRule(person, 'all')))).map((row) => row.id));
    everyone.push(...items);
    for (const id of expected) shown.add(id);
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
  for (const type of ['agent_action', 'document_access_request']) {
    const ofType = everyone.filter((item) => item.source_type === type);
    assert.ok(ofType.some((item) => shown.has(item.id)) && ofType.some((item) => !shown.has(item.id)), `${type}: some shown, some hidden`);
    assert.deepEqual(sorted((await filterVisibleAttentionItemsForDelivery(ofType)).map((item) => item.id)), sorted(ofType.map((item) => item.id).filter((id) => shown.has(id))), type);
  }
  // A fan-out: each item under its own owner.
  for (const share of [1, 0.2, 0.05, 0.01, 0.01, 0.005, 0.005]) {
    const items = some(everyone, share);
    assert.deepEqual(sorted((await filterVisibleAttentionItemsForDelivery(items)).map((item) => item.id)),
      sorted(items.map((item) => item.id).filter((id) => shown.has(id))), `${items.length} items of everyone`);
  }
});

test('an Inbox read, a change, a push text, a check before delivery and a fan-out hold only the checks their items need', { skip }, async () => {
  const { people, spaces, orgId } = fx;
  const message = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [message, orgId, spaces.team, people.member2]);
  const add = async (person: string, type: string, source: string, named: Record<string, unknown>) => {
    const id = randomUUID();
    await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,metadata) VALUES($1,$2,$3,'mention','needs_you',$1,$4,$5,'item',$6::jsonb)`,
      [id, orgId, person, type, source, JSON.stringify(named)]);
    return (await db.select().from(attentionItems).where(eq(attentionItems.id, id)))[0]!;
  };
  const place = { space_id: spaces.team, message_id: message };
  const chat: Array<typeof attentionItems.$inferSelect> = [];
  for (const person of [people.member, people.member2, people.guest]) chat.push(await add(person, 'message', message, { ...place, legacy_notification_id: randomUUID() }));
  const listOf = (items: Array<{ id: string }>) => {
    const these = inArray(attentionItems.id, items.map((item) => item.id));
    return readAttentionWithSourceTypes(these, (tx, scope) => tx.select({ id: attentionItems.id }).from(attentionItems).where(and(these, visibleAttentionCondition(people.member, scope))));
  };
  // The rule of a message item with every check for its notice: what each of these sent before.
  const whole = db.select().from(attentionItems).where(visibleAttentionCondition(people.member, ['message'])).toSQL().sql;
  assert.deepEqual(checksIn([whole]), Object.keys(CHECKS), 'the whole rule holds every check');
  const one = chat[0]!;
  const asked: Array<[string, () => Promise<unknown>]> = [
    ['a read', () => listOf([one])],
    ['a check before a push', async () => assert.equal(await attentionItemStillVisible(one), true)],
    ['a fan-out', async () => assert.equal((await filterVisibleAttentionItemsForDelivery(chat)).length, chat.length)],
  ];
  for (const [name, run] of asked) {
    const { statements } = await statementsOf(run);
    assert.equal(reads(statements).length, 2, name);
    assert.deepEqual(checksIn(statements), ['message'], name);
    assert.ok(longest(statements) < whole.length / 2, `${name}: ${longest(statements)} characters, with every check ${whole.length}`);
  }
  // Changes of its owner's, with the item sent back and the live event of each.
  const mine = { orgId, userId: people.member, itemId: one.id };
  const changes: Array<[string, () => Promise<unknown>]> = [
    ['seen', async () => assert.equal((await transitionAttentionItem({ ...mine, state: 'open_seen', viewerId: people.member }))?.state, 'open_seen')],
    ['feedback', async () => assert.ok(await recordAttentionFeedback({ ...mine, feedback: 'not_urgent' }))],
    ['all seen', async () => assert.equal((await fx.request(people.guest, 'POST', '/api/attention/mark-all-seen', { lane: 'needs_you' })).status, 200)],
  ];
  // The guest's other items name other things: only the chat item is left for the last one.
  await q("UPDATE attention_items SET state = 'open_seen' WHERE user_id = $1 AND id <> $2", [people.guest, chat[2]!.id]);
  for (const [name, run] of changes) {
    const { statements } = await statementsOf(run);
    assert.deepEqual(checksIn(statements), ['message'], name);
    // After the change the item is read twice, for its live event and to send it back: what it names first, then the item under its rule.
    const after = reads(statements.slice(statements.findIndex((text) => /^\s*update/i.test(text)) + 1));
    if (name !== 'all seen') assert.deepEqual(after.map((text) => checksIn([text])), [[], ['message'], [], ['message']], `${name}: the item after the change`);
    assert.ok(longest(statements) < whole.length / 2, `${name}: ${longest(statements)} characters, with every check ${whole.length}`);
  }
  const previews = env.PUSH_MESSAGE_PREVIEWS_ENABLED;
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
  try {
    const pushed = await statementsOf(() => attentionPushPayload(one));
    assert.equal(JSON.parse(pushed.answer).body, 'hello');
    assert.deepEqual(checksIn(pushed.statements), ['message'], 'a push text');
    assert.ok(longest(pushed.statements) < whole.length / 2, `a push text: ${longest(pushed.statements)} characters`);
  } finally { env.PUSH_MESSAGE_PREVIEWS_ENABLED = previews; }

  // An item that no notice made: nothing of a notice's rule, and what it names is not worked out.
  const plain: Array<typeof attentionItems.$inferSelect> = [];
  for (const named of [{}, place, { task_id: randomUUID() }, { drive_id: randomUUID() }]) plain.push(await add(people.member, 'message', message, named));
  const without = await statementsOf(() => filterVisibleAttentionItemsForDelivery(plain));
  assert.equal(without.answer.length, plain.length);
  assert.deepEqual(checksIn(without.statements), []);
  assert.equal(without.rowCounts[without.statements.findIndex((text) => /^\s*select distinct/i.test(text))], 1, 'the same row for each');

  // Nothing left to check: only the short statement.
  for (const [name, run] of [
    ['a changed item', async () => assert.equal(await attentionItemStillVisible({ ...one, version: one.version + 100 }), false)],
    ['removed items', async () => assert.deepEqual(await filterVisibleAttentionItemsForDelivery([{ ...one, id: randomUUID() }]), [])],
  ] as Array<[string, () => Promise<unknown>]>) {
    assert.equal(reads((await statementsOf(run)).statements).length, 1, name);
  }
});

type Item = typeof attentionItems.$inferSelect;
/** The items of `ids` the whole rule shows `person` now. */
const shownWhole = async (person: string, ids: readonly string[]) => new Set((await db.select({ id: attentionItems.id }).from(attentionItems)
  .where(and(lockedAttentionIdsSql(ids), eq(attentionItems.user_id, person), visibleAttentionCondition(person, 'all')))).map((row) => row.id));
/** The items of `ids` whose stored row is not the one in `before`. */
const changedSince = async (before: ReadonlyMap<string, Item>) => {
  const now = await db.select().from(attentionItems).where(lockedAttentionIdsSql([...before.keys()]));
  assert.equal(now.length, before.size, 'no item is gone');
  return now.filter((row) => JSON.stringify(row) !== JSON.stringify(before.get(row.id))).map((row) => row.id);
};
/** Each change a person can make to one item of theirs; the answer is null when nothing changed. */
const CHANGES: Array<[string, (of: { orgId: string; userId: string; itemId: string }) => Promise<unknown>]> = [
  ['seen', (of) => transitionAttentionItem({ ...of, state: 'open_seen', viewerId: of.userId })],
  ['done', (of) => transitionAttentionItem({ ...of, state: 'acknowledged', viewerId: of.userId })],
  ['later', (of) => transitionAttentionItem({ ...of, state: 'snoozed', snoozedUntil: new Date(Date.now() + 3_600_000), viewerId: of.userId })],
  ['closed', (of) => transitionAttentionItem({ ...of, state: 'resolved', resolution: 'dismissed', viewerId: of.userId })],
  ['not urgent', (of) => recordAttentionFeedback({ ...of, feedback: 'not_urgent' })],
  ['not for me', (of) => recordAttentionFeedback({ ...of, feedback: 'not_for_me' })],
];
const markAllSeen = async (person: string) => {
  const response = await fx.request(person, 'POST', '/api/attention/mark-all-seen', {});
  assert.equal(response.status, 200);
  return ((await response.json()) as { updated: number }).updated;
};

test('a change takes exactly the items the whole rule shows, of every kind and from every kind of notice, one by one and all at once', { skip }, async () => {
  const { people, orgId } = fx;
  // The kinds the seeds above have no item of, each on its own and as the item of some of the notices.
  const events = [randomUUID(), randomUUID()];
  for (const [at, invited] of [Object.values(readers), []].entries()) {
    await q(`INSERT INTO events(id,org_id,source,event_type,title,body,actor,timestamp,user_id,metadata) VALUES($1,$2,'google_calendar','calendar_event','event','','owner',now(),$3,
      jsonb_build_object('attendees', (SELECT COALESCE(jsonb_agg(jsonb_build_object('email', email)), '[]'::jsonb) FROM users WHERE id = ANY($4::text[]))))`,
    [events[at], orgId, people.owner, invited]);
  }
  const signOffs = (await q('SELECT id FROM task_sign_offs WHERE org_id=$1', [orgId])).rows.map((row) => row.id as string);
  const seededTypes = new Set((await q('SELECT DISTINCT source_type FROM attention_items WHERE org_id=$1', [orgId])).rows.map((row) => row.source_type as string));
  const sources: Record<string, string[]> = { space: rooms, calendar: events, task_sign_off: signOffs };
  for (const type of ATTENTION_SOURCE_TYPES.filter((each) => !seededTypes.has(each) || each === 'space')) {
    for (const source of sources[type] ?? [randomUUID()]) {
      await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link,metadata)
        SELECT gen_random_uuid()::text, $1, n.user_id, CASE WHEN $2 = 'calendar' THEN 'event_invite' ELSE n.type::text END, 'updates', gen_random_uuid()::text, $2, $3, 'item', n.link,
          n.metadata || CASE WHEN at % 2 = 0 THEN '{}'::jsonb ELSE jsonb_build_object('legacy_notification_id', n.id) END
        FROM (SELECT *, row_number() OVER (PARTITION BY user_id ORDER BY hashtext(id || $3)) AS at FROM notifications
          WHERE id = ANY($4::text[]) AND jsonb_typeof(metadata) = 'object') n WHERE at <= 10`, [orgId, type, source, noticeIds]);
      // The outsider's are of the other workspace, as their notices are.
      await q('UPDATE attention_items SET org_id=$1 WHERE user_id=$2', [fx.otherOrgId, people.outsider]);
      await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title)
        SELECT gen_random_uuid()::text, CASE WHEN person = $5 THEN $6 ELSE $1 END, person, CASE WHEN $2 = 'calendar' THEN 'event_invite' ELSE 'test' END, 'updates', gen_random_uuid()::text, $2, $3, 'item'
        FROM unnest($4::text[]) person`, [orgId, type, source, Object.values(readers), people.outsider, fx.otherOrgId]);
    }
  }
  // And the notices after the 480 random ones: of each kind one is surely shown and one surely hidden.
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,metadata)
    SELECT gen_random_uuid()::text, org_id, user_id, type::text, 'updates', gen_random_uuid()::text, kind, COALESCE(metadata->>key, id), 'item',
      metadata || jsonb_build_object('legacy_notification_id', id)
    FROM notifications CROSS JOIN (VALUES ('notification', NULL), ('message', 'message_id'), ('task', 'task_id'), ('native_mention', 'native_mention_delivery_id'), ('document', 'document_id')) named(kind, key)
    WHERE id = ANY($1::text[]) AND (key IS NULL OR metadata->>key IS NOT NULL)`, [noticeIds.slice(480)]);
  const tally = new Map<string, { shown: number; hidden: number }>();
  const names = noticeShapeColumns(sql`${attentionItems.metadata}`, sql`${attentionItems.link}`, sql`${attentionItems.kind}`);
  for (const [name, person] of Object.entries(readers)) {
    await q("UPDATE attention_items SET state='open_unseen', seen_at=NULL, version=1 WHERE user_id=$1", [person]);
    const mine = eq(attentionItems.user_id, person);
    const items = await db.select().from(attentionItems).where(mine);
    const named = new Map((await db.select({ id: attentionItems.id, ...names }).from(attentionItems).where(mine)).map((row) => [row.id, row]));
    const shown = await shownWhole(person, items.map((item) => item.id));
    // One of each kind of item and one from each kind of notice, of those shown and of those hidden.
    const chosen = new Map<string, Item>(), picked = new Set<string>();
    for (const item of [...items].sort(() => next() - 0.5)) {
      const outcome = shown.has(item.id) ? 'shown' as const : 'hidden' as const;
      const kinds = [item.source_type, ...'legacy_notification_id' in (item.metadata as object) ? parts.filter((part) => named.get(item.id)![part]).map((part) => `notice: ${part}`) : []];
      for (const kind of kinds) {
        const count = tally.get(kind) ?? { shown: 0, hidden: 0 };
        count[outcome] += 1;
        tally.set(kind, count);
        if (picked.has(`${kind}|${outcome}`)) continue;
        picked.add(`${kind}|${outcome}`);
        chosen.set(item.id, item);
      }
    }
    for (const [at, item] of [...chosen.values()].entries()) {
      const [change, run] = CHANGES[at % CHANGES.length]!;
      const answer = await run({ orgId: item.org_id, userId: person, itemId: item.id });
      assert.equal(answer !== null, shown.has(item.id), `${name}, ${change}, ${item.source_type} ${JSON.stringify(item.metadata)} ${item.link}`);
    }
    assert.deepEqual(sorted(await changedSince(new Map(items.map((item) => [item.id, item])))), sorted([...chosen.keys()].filter((id) => shown.has(id))), `${name}, one by one`);

    await q("UPDATE attention_items SET state='open_unseen', seen_at=NULL WHERE user_id=$1", [person]);
    const before = new Map((await db.select().from(attentionItems).where(eq(attentionItems.org_id, orgOf(person)))).map((item) => [item.id, item]));
    assert.equal(await markAllSeen(person), shown.size, `${name}, all at once`);
    assert.deepEqual(sorted(await changedSince(before)), sorted(shown), `${name}, all at once: theirs, and nobody else's`);
  }
  for (const type of ATTENTION_SOURCE_TYPES) assert.ok(tally.get(type)?.shown, `${type}: some shown`);
  for (const kind of [...ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE, ...parts.map((part) => `notice: ${part}`)]) {
    assert.ok(tally.get(kind)!.shown > 0 && tally.get(kind)!.hidden > 0, `${kind}: ${JSON.stringify(tally.get(kind))}`);
  }
});

/** An item of `person`, made as the statements above make them. */
async function addItem(person: string, type: string, source: string, named: Record<string, unknown> = {}, more: { org?: string; kind?: string; link?: string } = {}) {
  const id = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,metadata,link) VALUES($1,$2,$3,$4,'updates',$1,$5,$6,'item',$7::jsonb,$8)`,
    [id, more.org ?? fx.orgId, person, more.kind ?? 'test', type, source, JSON.stringify(named), more.link ?? null]);
  return id;
}
const stateOf = async (id: string) => (await q('SELECT state FROM attention_items WHERE id=$1', [id])).rows[0].state as string;

test('an item whose access is taken away between reading it and changing it stays as it is', { skip }, async () => {
  const { orgId, otherOrgId, people } = fx;
  const person = await fx.addPerson(), guest = await fx.addPerson({ role: 'guest' });
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), otherOrgId, person]);
  const room = randomUUID(), open = randomUUID(), said = randomUUID(), state = randomUUID(), delivery = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$3,$1,'private',$4),($2,$3,$2,'public',$4)", [room, open, orgId, people.owner]);
  const join = () => q('INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES($1,$2,$3,now() + interval \'1 minute\')', [randomUUID(), room, person]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [said, orgId, room, people.owner]);
  await q("INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',$4::jsonb)",
    [state, orgId, said, JSON.stringify([{ resource_type: 'person', resource_id: person }])]);
  await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
    [delivery, orgId, state, person, people.owner]);
  const document = await fx.insertDocument({ driveId: await fx.insertDrive({ kind: 'private' }) });
  const project = randomUUID(), task = randomUUID();
  await q("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Taken','QPT')", [project, orgId]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id) VALUES($1,$2,$3,1,'task',$4,$5)", [task, orgId, project, people.owner, guest]);
  const action = randomUUID();
  await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,source,message_id) VALUES($1,$2,$3,'create_task','{"title":"t"}'::jsonb,'quick','mention',$4)`,
    [action, orgId, person, said]);
  const from = (named: Record<string, unknown>) => ({ ...named, legacy_notification_id: randomUUID() });
  const leave = () => fx.removeSpaceMember(room, person);
  const membership = (active: boolean) => q('UPDATE org_members SET is_active=$1 WHERE org_id=$2 AND user_id=$3', [active, orgId, person]);
  const cases: Array<{ name: string; owner?: string; items: Array<[string, string, Record<string, unknown>?, string?]>; have: () => Promise<unknown>; lose: () => Promise<unknown> }> = [
    { name: 'a room left', have: join, lose: leave, items: [['message', said], ['message', said, from({ space_id: room, message_id: said })], ['space', room], ['notification', 'n', from({ space_id: room })],
      ['native_mention', delivery, { native_mention_delivery_id: delivery }], ['notification', 'n', from({ native_mention_delivery_id: delivery })], ['agent_action', action]] },
    { name: 'a room closed', have: async () => undefined, lose: () => q('UPDATE spaces SET is_archived=true WHERE id=$1', [open]), items: [['space', open], ['notification', 'n', from({ space_id: open })]] },
    { name: 'a document no longer shared', have: () => fx.share(document, { user: person }, 'view'), lose: () => q('DELETE FROM document_shares WHERE document_id=$1', [document]),
      items: [['document', document], ['document', document, from({ document_id: document })], ['notification', 'n', from({ document_id: document })]] },
    { name: 'a guest\'s task given to somebody else', owner: guest, have: async () => undefined, lose: () => q('UPDATE tasks SET assignee_id=$1 WHERE id=$2', [people.owner, task]),
      items: [['task', task], ['task', task, from({ task_id: task })], ['agent_channel_event', 'e', { task_id: task }]] },
    { name: 'a task deleted', have: async () => undefined, lose: () => q('UPDATE tasks SET is_deleted=true WHERE id=$1', [task]), items: [['notification', 'n', from({ task_id: task }), 'mention']] },
    { name: 'a member removed', have: () => membership(true), lose: () => membership(false), items: [['calendar', 'c'], ['notification', 'n', from({ drive_id: fx.workspaceDriveId })]] },
  ];
  for (const { name, owner = person, items, have, lose } of cases) {
    await have();
    const ids: string[] = [];
    for (const [type, source, named, kind] of items) ids.push(await addItem(owner, type, source, named, { kind }));
    assert.equal((await shownWhole(owner, ids)).size, ids.length, `${name}: all shown before`);
    // Lost while the items are locked, after what they name was read.
    const during = await writeAttentionWithSourceTypes(lockedAttentionIdsSql(ids), async (tx, scope, locked) => {
      await lose();
      return tx.update(attentionItems).set({ state: 'open_seen' }).where(and(lockedAttentionIdsSql(locked), visibleAttentionCondition(owner, scope))).returning({ id: attentionItems.id });
    }, []);
    assert.deepEqual(during, [], `${name}, under the lock`);
    assert.equal((await shownWhole(owner, ids)).size, 0, `${name}: none shown after`);
    for (const [at, id] of ids.entries()) assert.equal(await CHANGES[at % CHANGES.length]![1]({ orgId, userId: owner, itemId: id }), null, `${name}, ${items[at]![0]}`);
    assert.equal(await markAllSeen(owner), 0, name);
    for (const id of ids) assert.equal(await stateOf(id), 'open_unseen', name);
    if (name === 'a room left') {
      // Reading the chat: the mention there is seen only by who is still in the room.
      assert.equal(await markChatMentionsSeen({ orgId, userId: person, spaceId: room }), 0);
      await join();
      const mention = ids[4]!;
      assert.equal(await markChatMentionsSeen({ orgId, userId: person, spaceId: room }), 1);
      assert.equal(await stateOf(mention), 'open_seen');
      assert.equal(await markAllSeen(person), ids.length - 1, 'back in the room: the others too');
    }
    await q('DELETE FROM attention_items WHERE id = ANY($1::text[])', [ids]);
  }
  await membership(true);

  // One person in two workspaces: each shows and changes its own items, and an item naming a room of the other shows nothing.
  const here = await addItem(person, 'space', room), there = await addItem(person, 'space', foreignRoom, {}, { org: otherOrgId });
  const crossed = await addItem(person, 'space', room, {}, { org: otherOrgId }), told = await addItem(person, 'notification', 'n', from({ space_id: room }), { org: otherOrgId });
  assert.deepEqual(sorted(await shownWhole(person, [here, there, crossed, told])), sorted([here, there]));
  assert.equal(await markAllSeen(person), 1);
  assert.deepEqual(await Promise.all([here, there, crossed, told].map(stateOf)), ['open_seen', 'open_unseen', 'open_unseen', 'open_unseen']);
  for (const [, change] of CHANGES) {
    assert.equal(await change({ orgId, userId: person, itemId: there }), null, 'asked in the wrong workspace');
    for (const id of [crossed, told]) assert.equal(await change({ orgId: otherOrgId, userId: person, itemId: id }), null);
  }
  assert.ok(await CHANGES[0]![1]({ orgId: otherOrgId, userId: person, itemId: there }));

  // The action of an approval is not locked: it may become one of another kind meanwhile, and its rule is still the whole one.
  const approval = await addItem(person, 'agent_action', action);
  const answered = await writeAttentionWithSourceTypes(lockedAttentionIdsSql([approval]), async (tx, scope, locked) => {
    await q(`UPDATE agent_actions SET source='defty_capture', params=$2::jsonb WHERE id=$1`, [action, JSON.stringify({ title: 't', source_user_id: person, source_space_id: room })]);
    return tx.update(attentionItems).set({ state: 'open_seen' }).where(and(lockedAttentionIdsSql(locked), visibleAttentionCondition(person, scope))).returning({ id: attentionItems.id });
  }, []);
  assert.deepEqual(answered, [{ id: approval }]);
  assert.equal((await shownWhole(person, [approval])).size, 1);
});

test('an item changed while a change of its owner\'s waits for it is judged by what it names now', { skip }, async () => {
  const { orgId, people, spaces } = fx;
  const { member } = people;
  const hidden = await fx.insertDocument({ driveId: await fx.insertDrive({ kind: 'private' }) }), readable = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const notice = { legacy_notification_id: randomUUID() };
  const sees = [{ metadata: { ...notice, document_id: readable }, link: null }, { metadata: notice, link: `/chat?space=${spaces.team}` }];
  const not = [{ metadata: { ...notice, space_id: spaces.other }, link: null }, { metadata: notice, link: `/chat?space=${spaces.other}` }, { metadata: { ...notice, document_id: hidden }, link: null }];
  const ways: Array<[string, (itemId: string) => Promise<boolean>]> = [
    ['seen', async (itemId) => await CHANGES[0]![1]({ orgId, userId: member, itemId }) !== null],
    ['not urgent', async (itemId) => await recordAttentionFeedback({ orgId, userId: member, itemId, feedback: 'not_urgent' }) !== null],
    ['all seen', async () => await markAllSeen(member) === 1],
  ];
  await q("UPDATE attention_items SET state='open_seen' WHERE user_id=$1", [member]);
  for (const [name, change] of ways) {
    for (const [was, is, shown] of [...not.flatMap((from) => sees.map((to) => [from, to, true] as const)), ...sees.flatMap((from) => not.map((to) => [from, to, false] as const))]) {
      const label = `${name}, ${shown ? 'hidden, then shown' : 'shown, then hidden'}: ${JSON.stringify([was, is])}`;
      const id = await addItem(member, 'notification', 'n', was.metadata, { link: was.link ?? undefined });
      assert.equal((await shownWhole(member, [id])).size, shown ? 0 : 1, label);
      await q('BEGIN');
      let changing: Promise<boolean>;
      try {
        await q('UPDATE attention_items SET metadata=$2::jsonb, link=$3, version=version+1 WHERE id=$1', [id, JSON.stringify(is.metadata), is.link]);
        changing = change(id);
        const settled: string[] = [];
        changing.then((answer) => settled.push(`answered ${answer}`), (error) => settled.push(`failed: ${inspect(error)}`));
        const until = Date.now() + 20_000;
        for (let waiting = 0; waiting === 0;) {
          assert.equal(settled.length, 0, `${label}: the change did not wait, it ${settled[0]}`);
          assert.ok(Date.now() < until, `${label}: the change was not seen waiting in 20 seconds`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          await q('SELECT pg_stat_clear_snapshot()');
          waiting = (await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rows[0].n;
        }
      } finally { await q('COMMIT'); }
      assert.equal(await changing, shown, label);
      assert.equal((await shownWhole(member, [id])).size, shown ? 1 : 0, label);
      const { rows: [row] } = await q('SELECT version, metadata, state FROM attention_items WHERE id=$1', [id]);
      assert.equal(row.version, shown ? 3 : 2, label);
      assert.equal(row.metadata.document_id, (is.metadata as { document_id?: string }).document_id, 'what the other change wrote is kept');
      await q('DELETE FROM attention_items WHERE id=$1', [id]);
    }
  }
});

test('the Knowledge marks of a chat are the ones all its statements gave', { skip }, async () => {
  const { people, orgId, otherOrgId, spaces } = fx;
  const all = [...roots, ...replies];
  const team = all.filter(({ room }) => room === spaces.team).map(({ id }) => id);
  const quiet = await statementsOf(() => messageKnowledgeSources(orgId, people.member, spaces.team, team));
  assert.deepEqual(quiet.answer, []);
  assert.equal(quiet.statements.length, 1, 'no message is a source of a page: one short statement');
  const elsewhere = randomUUID();
  await q("INSERT INTO wiki_pages(id,org_id,scope,user_id,type,title,slug,content) VALUES($1,$2,'org',$3,'fact','page',$1,'Body')", [elsewhere, otherOrgId, people.outsider]);
  await q("INSERT INTO wiki_citations(id,org_id,page_id,source_type,source_id) VALUES($1,$2,$3,'message',$4)", [randomUUID(), otherOrgId, elsewhere, team[0]]);
  const foreign = await statementsOf(() => messageKnowledgeSources(orgId, people.member, spaces.team, team));
  assert.deepEqual(foreign.answer, []);
  assert.equal(foreign.statements.length, 1, 'a page of another workspace is no source here');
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
  // Four that name everyone, in the room most readers are in, and were read: enough are marked whatever the seed.
  const sure = Array.from({ length: 4 }, () => ({ id: randomUUID(), room: fx.spaces.team }));
  for (const { id, room } of sure) {
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,'hello', now() - interval '90 minutes')", [id, orgId, room, fx.people.member2]);
  }
  for (const { id, room } of [...roots.slice(20), ...replies, ...sure]) {
    const source = randomUUID(), home = room === foreignRoom ? fx.otherOrgId : orgId, surely = sure.some((one) => one.id === id);
    const named = surely ? Object.values(readers) : some(Object.values(readers), 0.8);
    await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('resource_type','person','resource_id',person)), '[]'::jsonb) FROM unnest($4::text[]) person))`, [source, home, id, named]);
    for (const person of Object.values(readers)) {
      const delivery = randomUUID();
      await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
        [delivery, home, source, person, fx.people.owner]);
      await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,state) VALUES($1,$2,$3,'mention','needs_you',$1,'native_mention',$4,'m',$5)`,
        [randomUUID(), home, person, delivery, surely || chance(0.8) ? 'open_unseen' : 'acknowledged']);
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
  // Placed only by the message the agent was answering, and dismissed only by a signed receipt.
  const placedByEvent = new Set<string>(), dismissedByReceipt = new Set<string>();
  const settle = async (at: { message: string; room: string; byEvent: boolean; rejected: boolean; signedBy: string | null; settledAt: Date; kind?: string; toldRoom?: string | null }) => {
    const id = randomUUID(), event = at.byEvent ? randomUUID() : null;
    if (event) {
      await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,actor_user_id,idempotency_key) VALUES($1,$2,$3,'mention',$4,$5,$6,$7,$1)`,
        [event, orgId, employee, at.kind ?? 'message', at.message, at.toldRoom === undefined ? at.room : at.toldRoom, people.member2]);
      placedByEvent.add(id);
    }
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source,message_id,agent_employee_id,channel_event_id,approved_by_user_id,executed_at)
      VALUES($1,$2,$3,'create_task','{"title":"t"}'::jsonb,'quick',$4,'mention',$5,$6,$7,$8,$9)`,
    [id, orgId, people.member, at.rejected ? 'rejected' : 'approved', event ? null : at.message, employee, event, at.rejected ? null : people.owner, at.rejected ? null : at.settledAt]);
    if (at.rejected) {
      await q(`INSERT INTO action_receipts(id,org_id,action_id,employee_id,proposer,approver_id,decision,action_name,action_params_json,signature_hmac,signed_at)
        VALUES($1,$2,$3,$4,'agent',$5,'rejected','create_task','{}'::jsonb,'signature',$6)`, [randomUUID(), orgId, id, employee, at.signedBy, at.settledAt]);
      dismissedByReceipt.add(id);
    }
    return id;
  };
  // Each alone in a quiet room first: the short read in front must find it.
  const lonely = { message: randomUUID(), room: quietRoom, signedBy: people.owner };
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [lonely.message, orgId, quietRoom, people.member2]);
  const receiptOnly = await settle({ ...lonely, byEvent: false, rejected: true, settledAt: new Date(Date.now() - 7_200_000) });
  assert.deepEqual(await listed(people.member, quietRoom), [receiptOnly]);
  const eventOnly = await settle({ ...lonely, byEvent: true, rejected: false, settledAt: new Date() });
  assert.deepEqual(await listed(people.member, quietRoom, new Date(Date.now() - 600_000).toISOString()), [eventOnly]);
  for (let at = 0; at < 60; at += 1) {
    const { id: message, room } = pick(roots.filter(({ room: home }) => home !== foreignRoom));
    await settle({ message, room, byEvent: chance(0.6), rejected: chance(0.5), signedBy: chance(0.8) ? people.owner : null,
      settledAt: new Date(Date.now() - Math.floor(next() * 7_200_000)), kind: chance(0.1) ? 'task' : 'message', toldRoom: pick([room, room, null, fx.spaces.other]) });
  }
  const roles = new Map((await q('SELECT user_id, role FROM org_members WHERE user_id = ANY($1::text[])', [Object.values(readers)])).rows.map((row) => [row.user_id as string, row.role as string]));
  type Settled = { id: string; message_id: string };
  const settledAt = async (person: string, room: string, messageIds?: string[], since?: string) => {
    const response = await fx.request(person, 'GET', `/api/agent/actions/settled-by-space?space_id=${room}${since ? `&since=${encodeURIComponent(since)}` : ''}${messageIds ? `&message_ids=${messageIds.join(',')}` : ''}`);
    assert.equal(response.status, 200);
    return await response.json() as Settled[];
  };
  const everyMessage = [...roots.map(({ id }) => id), lonely.message];
  let found = 0, narrowed = 0;
  const special = { event: 0, receipt: 0 }, byMessage = { event: 0, receipt: 0 };
  for (const [name, person] of Object.entries(readers)) {
    for (const room of [...rooms, quietRoom]) {
      for (const since of [undefined, new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 60_000).toISOString()]) {
        const user = { id: person, org_id: orgOf(person), role: roles.get(person) };
        const expected = await canReadSpace(room, person, user.org_id) ? await reference.settledInRoomIds(user, room, since) : [];
        const answer = await listed(person, room, since);
        assert.deepEqual(answer, expected, `${name}, room ${rooms.indexOf(room)}, since ${since}`);
        found += answer.length;
        for (const id of answer) for (const [kind, of] of [['event', placedByEvent], ['receipt', dismissedByReceipt]] as const) if (of.has(id)) special[kind] += 1;
        // Named messages, some of them in other rooms: the same lines, of those messages only. Four readers, the guest too, name the lonely one whatever the seed: it has both kinds. The others, the admin too, name it by chance.
        const surely = [people.owner, people.member, people.member2, people.guest].includes(person) ? [lonely.message] : [];
        const named = [...new Set([...surely, ...some(everyMessage, 0.4), 'missing'])].slice(0, 150);
        const whole = await settledAt(person, room, undefined, since), atNamed = await settledAt(person, room, named, since);
        assert.deepEqual(atNamed, whole.filter((row) => named.includes(row.message_id)), `${name}, room ${rooms.indexOf(room)}, named messages`);
        narrowed += atNamed.length;
        for (const { id } of atNamed) for (const [kind, of] of [['event', placedByEvent], ['receipt', dismissedByReceipt]] as const) if (of.has(id)) byMessage[kind] += 1;
      }
    }
  }
  assert.ok(found > 15, `${found} listed`);
  assert.ok(special.event > 0 && special.receipt > 0, JSON.stringify(special));
  assert.ok(narrowed > 5 && narrowed < found && byMessage.event > 0 && byMessage.receipt > 0, JSON.stringify({ narrowed, found, byMessage }));
  assert.deepEqual(await settledAt(people.member, quietRoom, ['missing']), []);
  const ids = (count: number) => Array.from({ length: count }, (_, n) => `m${n}`).join(',');
  for (const [count, status] of [[150, 200], [151, 400]] as const) {
    assert.equal((await fx.request(people.member, 'GET', `/api/agent/actions/settled-by-space?space_id=${quietRoom}&message_ids=${ids(count)}`)).status, status, `${count} messages`);
  }
});

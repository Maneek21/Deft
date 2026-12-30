/**
 * The approval rule asks some checks in a form that takes PostgreSQL less
 * memory to plan (lib/plan-once.ts). Each such form answers exactly as the
 * form other statements use, for every kind of person: owner, admin, member,
 * guest, a removed member, an agent's account, a paused agent's, and someone
 * who was never in the workspace.
 *
 * - a task (`visibleTaskOnceSql`) and a document (`planOnce`), at every role;
 * - a mention delivery of a message, a task or a comment on one (`planOnce`);
 * - a guest's check of the tasks and projects a notice names, against its
 *   former text (fixtures/notice-guest-task-reference.ts);
 * - the rooms, the source and the plan of an approval, where the reader is
 *   known to review it;
 * - the room of an agent's event, for the reader and the agent together.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { actionReviewerSql } from '../src/lib/agent-action-requester.js';
import { visibleCaptureActionSql } from '../src/lib/agent-action-visibility.js';
import { currentAgentChannelEventAuthoritySql, currentEmployeeSpaceAuthoritySql, currentUserSpaceAuthoritySql } from '../src/lib/agent-channel-authority.js';
import { visibleDocumentIdSql } from '../src/lib/document-access-sql.js';
import { visibleAgentActionSourceSql } from '../src/lib/module-action-visibility.js';
import { nativeDeliveryAccessSql, noticeNamesGuestHiddenTaskSql } from '../src/lib/native-mention-visibility.js';
import { actionPlanRoomsReadableSql } from '../src/lib/plan-room-access.js';
import { taskAliasColumns, visibleTaskOnceSql, visibleTaskSql } from '../src/lib/task-visibility.js';
import { noticeNamesGuestHiddenTaskSql as formerNoticeCheck } from './fixtures/notice-guest-task-reference.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let client: pg.Client | undefined;
let seeded = false;

const org = randomUUID();
const ids = <K extends string>(...names: K[]) => Object.fromEntries(names.map((name) => [name, randomUUID()])) as Record<K, string>;
const people = ids('owner', 'admin', 'member', 'guest', 'removed', 'agent', 'pausedAgent', 'outsider');
const employees = { agent: randomUUID(), pausedAgent: randomUUID() };
const rooms = ids('private', 'public', 'archived', 'guests');
const projects = ids('linked', 'other', 'ledByGuest', 'deleted');
const drives = ids('open', 'closed', 'frozen');
const messages: Record<string, string> = ids('private', 'public', 'archived', 'guests');
const tasks: string[] = [];
const documents: string[] = [];
const comments: string[] = [];
const events: string[] = [];
const actions: string[] = [];
const deliveries: string[] = [];

/** One row, its columns by name; objects are stored as JSON. */
async function insert(table: string, row: Record<string, unknown>): Promise<string> {
  const values = { id: randomUUID(), ...row };
  const names = Object.keys(values);
  await client!.query(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_, at) => `$${at + 1}`).join(',')})`,
    Object.values(values).map((value) => value !== null && typeof value === 'object' ? JSON.stringify(value) : value));
  return values.id;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) {
    if (process.env.CI === 'true') throw error;
    unavailable = String(error);
    return;
  }
  await insert('orgs', { id: org, name: 'Rule forms', slug: `rule-forms-${org}` });
  seeded = true;
  const isAgent = (name: string) => name === 'agent' || name === 'pausedAgent';
  for (const [name, id] of Object.entries(people)) {
    await insert('users', { id, email: `${id}@example.test`, name, kind: isAgent(name) ? 'agent' : 'human', is_agent: isAgent(name) });
    if (name === 'outsider') continue;
    await insert('org_members', { org_id: org, user_id: id, role: name === 'owner' || name === 'admin' || name === 'guest' ? name : 'member', is_active: name !== 'removed' });
  }
  for (const name of ['agent', 'pausedAgent'] as const) {
    await insert('agent_employees', { id: employees[name], org_id: org, user_id: people[name], name, slug: `${name}-${org}`, role: 'custom', system_prompt: 'Test.',
      trust_level: 'conservative', is_active: name === 'agent', is_byoa: true, runtime_kind: 'custom_mcp', created_by: people.owner });
    await client.query('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [employees[name], people[name]]);
  }
  const seats: Record<string, string[]> = {
    private: ['member', 'removed', 'agent'], public: ['owner'], archived: ['member', 'guest', 'agent'], guests: ['guest', 'admin', 'pausedAgent'],
  };
  for (const [name, id] of Object.entries(rooms)) {
    await insert('spaces', { id, org_id: org, name, type: name === 'public' || name === 'archived' ? 'public' : 'private', is_archived: name === 'archived', created_by: people.owner });
    for (const seat of seats[name]!) await insert('space_members', { space_id: id, user_id: people[seat as keyof typeof people] });
    await insert('messages', { id: messages[name], org_id: org, space_id: id, user_id: people.member, content: 'hello' });
  }

  // Tasks: in a project of a guest's room, of none, led by the guest, and deleted; open and restricted; naming each person in each way.
  for (const [name, id] of Object.entries(projects)) {
    await insert('projects', { id, org_id: org, name, prefix: `RF${name.slice(0, 2).toUpperCase()}`, lead_id: name === 'ledByGuest' ? people.guest : null, is_deleted: name === 'deleted' });
  }
  await insert('project_spaces', { project_id: projects.linked, space_id: rooms.guests });
  let number = 1;
  for (const project of Object.values(projects)) {
    for (const restricted of [false, true]) {
      const task = async (row: Record<string, unknown> = {}, viewer?: string) => {
        const id = await insert('tasks', { org_id: org, project_id: project, number: number++, title: 'task', created_by: people.owner,
          metadata: { ...(restricted ? { visibility: 'restricted' } : {}), ...(viewer ? { visible_user_ids: [viewer] } : {}) }, ...row });
        tasks.push(id);
        return id;
      };
      await task();
      await task({ is_deleted: true, assignee_id: people.guest });
      for (const person of [people.member, people.guest]) {
        await task({ assignee_id: person });
        await task({ created_by: person });
        await task({}, person);
        await insert('task_assignees', { task_id: await task(), user_id: person });
        await insert('task_watchers', { task_id: await task(), user_id: person });
      }
    }
  }

  // Documents: in an open, a closed and a frozen drive, given to a person or a chat on the drive, the document or its folder.
  for (const [name, id] of Object.entries(drives)) {
    await insert('drives', { id, org_id: org, name, kind: name === 'open' ? 'open' : 'private', default_role: name === 'open' ? 'comment' : null,
      created_by: people.owner, frozen_at: name === 'frozen' ? new Date().toISOString() : null });
    const folder = await insert('doc_folders', { org_id: org, drive_id: id, name: 'folder', created_by: people.owner });
    if (name === 'closed') await insert('doc_folder_links', { org_id: org, drive_id: id, folder_id: folder, principal_type: 'space', principal_id: rooms.archived, role: 'edit' });
    const document = async (row: Record<string, unknown> = {}) => {
      const made = await insert('documents', { org_id: org, drive_id: id, title: 'doc', content_json: { type: 'doc', content: [] }, content_text: '', size_bytes: 0, created_by: people.owner, ...row });
      documents.push(made);
      return made;
    };
    const share = (doc: string, type: 'user' | 'space', principal: string, role: string) =>
      insert('document_shares', { org_id: org, document_id: doc, principal_type: type, principal_id: principal, role, shared_by: people.owner });
    await document();
    await document({ is_deleted: true });
    await document({ parent_document_id: await document({ folder_id: folder }) });
    for (const person of [people.guest, people.agent, people.pausedAgent, people.removed]) await share(await document(), 'user', person, 'edit');
    await share(await document(), 'space', rooms.private, 'comment');
    await share(await document(), 'space', rooms.guests, 'view');
  }
  await insert('drive_members', { org_id: org, drive_id: drives.closed, principal_type: 'user', principal_id: people.admin, role: 'full' });
  await insert('drive_members', { org_id: org, drive_id: drives.closed, principal_type: 'space', principal_id: rooms.guests, role: 'edit' });
  await insert('drive_members', { org_id: org, drive_id: drives.frozen, principal_type: 'space', principal_id: rooms.private, role: 'full' });
  for (const document of documents) {
    comments.push(await insert('document_comments', { org_id: org, document_id: document, body_json: {}, body_text: 'comment', author_user_id: people.member }));
  }

  // What an agent was told: of a message, a task, a comment on a document, and of a room alone.
  const event = async (employee: keyof typeof employees, row: Record<string, unknown>) => {
    const id = await insert('agent_channel_events', { org_id: org, agent_employee_id: employees[employee], idempotency_key: randomUUID(), actor_user_id: people.member, ...row });
    events.push(id);
    return id;
  };
  for (const employee of ['agent', 'pausedAgent'] as const) {
    const origins: string[] = [];
    for (const [name, space] of Object.entries(rooms)) {
      origins.push(await event(employee, { kind: 'message.created', source_kind: 'message', source_id: messages[name], space_id: space, payload: { author_role: 'member' } }));
      await event(employee, { kind: 'webhook', space_id: space });
    }
    for (const task of tasks.slice(0, 24)) origins.push(await event(employee, { kind: 'task.assigned', source_kind: 'task', source_id: task }));
    for (const comment of comments) origins.push(await event(employee, { kind: 'document.commented', source_kind: 'document_comment', source_id: comment }));
    const action = async (row: Record<string, unknown>) => {
      const id = await insert('agent_actions', { org_id: org, agent_employee_id: employees[employee], user_id: people.member, action: 'post_message', params: {},
        approval_tier: 'quick', approval_status: 'pending', source: 'mcp', ...row });
      actions.push(id);
      return id;
    };
    for (const [at, origin] of origins.entries()) {
      await action({ channel_event_id: origin });
      // An action that answers the approval of an earlier one.
      const earlier = await action({ channel_event_id: origin, approval_status: 'approved', user_id: at % 2 ? people.member : people.removed });
      await action({ channel_event_id: await event(employee, { kind: 'approval.resolved', idempotency_key: `approval.resolved:${earlier}:approved` }) });
    }
    for (const message of Object.values(messages)) await action({ message_id: message });
    // No source: its requester, and owners and admins.
    for (const person of [people.owner, people.admin, people.member, people.guest, people.removed, people[employee]]) {
      const earlier = await action({ user_id: person, approval_status: 'approved' });
      await action({ user_id: person, channel_event_id: await event(employee, { kind: 'approval.resolved', idempotency_key: `approval.resolved:${earlier}:approved` }) });
    }
  }
  // Defty's own: captures of each room, and steps of plans made in each room and in none.
  for (const [name, space] of Object.entries(rooms)) {
    for (const person of [people.member, people.guest, people.removed]) {
      actions.push(await insert('agent_actions', { org_id: org, user_id: person, action: 'create_task', approval_tier: 'quick', approval_status: 'pending', source: 'defty_capture',
        params: { source_user_id: person, source_space_id: space, source_message_id: messages[name], metadata: { batch_message_ids: [messages[name]] } } }));
    }
  }
  for (const [conversation, context] of [...Object.values(rooms).map((space) => [space, {}] as const), [null, {}], [null, { created_via: 'api' }], [null, { source_message_id: messages.guests }]] as const) {
    const plan = await insert('agent_plans', { org_id: org, user_id: people.member, conversation_id: conversation, title: 'plan', steps: [], status: 'executing', current_step: 0, context });
    for (const person of [people.member, people.removed]) {
      actions.push(await insert('agent_actions', { org_id: org, user_id: person, action: 'create_task', params: {}, approval_tier: 'quick', approval_status: 'pending', source: 'mention', plan_id: plan }));
    }
  }

  // Mentions of every person, in each message, some tasks and a comment on each of those.
  const sources: Array<[string, string]> = Object.values(messages).map((id) => ['message', id]);
  for (const task of tasks) {
    sources.push(['task', task]);
    sources.push(['task_comment', await insert('task_comments', { org_id: org, task_id: task, user_id: people.owner, content: 'comment', is_deleted: tasks.indexOf(task) % 7 === 0 })]);
  }
  for (const [kind, source] of sources) {
    const state = await insert('native_reference_states', { org_id: org, source_kind: kind, source_id: source, content_hash: 'h',
      current_refs: Object.values(people).map((person) => ({ resource_type: 'person', resource_id: person })) as unknown as Record<string, unknown> });
    for (const recipient of Object.values(people)) {
      deliveries.push(await insert('native_mention_deliveries', { org_id: org, source_state_id: state, publication_revision: 1, recipient_user_id: recipient, actor_user_id: people.owner }));
    }
  }
});

after(async () => {
  try {
    if (!seeded || !client) return;
    for (const table of ['native_mention_deliveries', 'native_reference_states', 'agent_actions', 'agent_channel_events', 'agent_plans', 'document_comments', 'document_shares',
      'doc_folder_links', 'documents', 'doc_folders', 'drive_members', 'drives', 'task_comments']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    for (const table of ['task_assignees', 'task_watchers']) await client.query(`DELETE FROM ${table} WHERE task_id=ANY($1::text[])`, [tasks]);
    await client.query('DELETE FROM tasks WHERE org_id=$1', [org]);
    await client.query('DELETE FROM project_spaces WHERE project_id=ANY($1::text[])', [Object.values(projects)]);
    for (const table of ['projects', 'messages']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await client.query('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [Object.values(rooms)]);
    await client.query('UPDATE users SET agent_employee_id=NULL WHERE id=ANY($1::text[])', [Object.values(people)]);
    for (const table of ['spaces', 'agent_employees', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await client.query('DELETE FROM orgs WHERE id=$1', [org]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(people)]);
  } finally {
    await client?.end();
    await closeDb();
  }
});

/** Both forms on every row of `from`, for `person`: the same answers; and how many rows pass. */
async function sameAnswers(what: string, from: SQL, id: SQL, form: SQL, former: SQL): Promise<number> {
  const { rows } = await db.execute(sql`SELECT ${id} AS id, ${form} AS form, ${former} AS former FROM ${from}`) as unknown as { rows: Array<{ id: string; form: unknown; former: unknown }> };
  assert.ok(rows.length > 0, `${what}: rows to ask about`);
  assert.deepEqual(rows.map((row) => [row.id, row.form]), rows.map((row) => [row.id, row.former]), what);
  return rows.filter((row) => row.form === true).length;
}

/** A comparison for every person; some row passes for somebody and some row fails for somebody. */
async function forEveryPerson(t: { skip(message?: string): void }, rowCount: () => number, ask: (name: string, person: string) => Promise<number>): Promise<void> {
  if (unavailable) return t.skip(unavailable);
  const passed: number[] = [];
  for (const [name, person] of Object.entries(people)) passed.push(await ask(name, person));
  assert.ok(passed.some((count) => count > 0), 'somebody passes');
  assert.ok(passed.some((count) => count < rowCount()), 'somebody does not');
}

test('a task is seen by the same people through either form of the rule', (t) => forEveryPerson(t, () => tasks.length, (name, person) => {
  const task = taskAliasColumns('t');
  return sameAnswers(name, sql`tasks t WHERE t.org_id = ${org}`, sql`t.id`, visibleTaskOnceSql(person, task), visibleTaskSql(person, task));
}));

test('both forms show a member watching only the open tasks among their subscriptions', async t => {
  if (unavailable) return t.skip(unavailable);
  const task = taskAliasColumns('t');
  const from = sql`tasks t JOIN task_watchers w ON w.task_id = t.id WHERE t.org_id = ${org} AND w.user_id = ${people.member}`;
  const count = await sameAnswers('member watches', from, sql`t.id`, visibleTaskOnceSql(people.member, task), visibleTaskSql(people.member, task));
  assert.equal(count, Object.keys(projects).length);
});

test('a document is opened by the same people, at every role, through either form of the rule', async (t) => {
  for (const min of ['view', 'comment', 'edit', 'full'] as const) {
    await forEveryPerson(t, () => documents.length, (name, person) => sameAnswers(`${name}, ${min}`, sql`documents d WHERE d.org_id = ${org}`, sql`d.id`,
      visibleDocumentIdSql(person, sql`d.org_id`, sql`d.id`, min, { planOnce: true }), visibleDocumentIdSql(person, sql`d.org_id`, sql`d.id`, min)));
  }
});

test('a mention is shown to the same people through either form of the rule', (t) => forEveryPerson(t, () => deliveries.length / Object.keys(people).length, (name, person) =>
  sameAnswers(name, sql`native_mention_deliveries d WHERE d.org_id = ${org} AND d.recipient_user_id = ${person}`, sql`d.id`,
    nativeDeliveryAccessSql(person, sql`d.id`, sql`d.org_id`, { planOnce: true }), nativeDeliveryAccessSql(person, sql`d.id`, sql`d.org_id`))));

test('a notice that names tasks and projects is hidden from the same people as before', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const notices: Array<[unknown, string | null]> = [[{}, null], [null, null], [[], null], [{ task_id: 'none', project_id: 'none' }, null]];
  const { rows: named } = await client!.query('SELECT t.id, p.prefix, t.number FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.org_id = $1 ORDER BY t.number', [org]);
  for (const [at, task] of (named as Array<{ id: string; prefix: string; number: number }>).entries()) {
    const other = named[(at * 7 + 3) % named.length].id;
    notices.push([{ task_id: task.id }, null], [{ task_ids: [task.id, other] }, null], [{ blocking_deps: [other], parent_task_id: task.id }, null],
      [{}, `/tasks?task=${task.prefix}-${task.number}`], [{}, `/tasks?task=${task.id}`], [{ taskId: task.id, project_update_id: 'u' }, null]);
  }
  for (const project of Object.values(projects)) {
    notices.push([{ project_id: project }, null], [{ projectId: project, project_update_id: 'u' }, null], [{}, `/tasks?project=${project}`],
      [{ project_id: project, task_id: tasks[2], project_update_id: 'u' }, null]);
  }
  const from = sql`jsonb_to_recordset(${JSON.stringify(notices.map(([metadata, link], id) => ({ id: String(id), metadata, link })))}::jsonb) n(id text, metadata jsonb, link text)`;
  await forEveryPerson(t, () => notices.length, (name, person) => sameAnswers(name, from, sql`n.id`,
    noticeNamesGuestHiddenTaskSql(person, sql`n.metadata`, sql`${org}::text`, sql`n.link`),
    formerNoticeCheck(person, sql`n.metadata`, sql`${org}::text`, sql`n.link`)));
});

test('a reviewer passes the source, capture and plan checks of an approval exactly when anybody asked them would', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const orgId = sql`agent_actions.org_id`;
  const from = sql`agent_actions WHERE agent_actions.org_id = ${org}`;
  const reviewed = { planOnce: true, activeNonGuest: true };
  const checks: Array<[string, (person: SQL) => [SQL, SQL]]> = [
    ['source', (person) => [visibleAgentActionSourceSql({ userId: person, purpose: 'review', reviewer: true }), visibleAgentActionSourceSql({ userId: person, purpose: 'review' })]],
    ['capture', (person) => [visibleCaptureActionSql({ id: person, org_id: orgId }, reviewed), visibleCaptureActionSql({ id: person, org_id: orgId })]],
    ['plan', (person) => [actionPlanRoomsReadableSql(person, reviewed), actionPlanRoomsReadableSql(person)]],
  ];
  for (const [what, forms] of checks) {
    await forEveryPerson(t, () => actions.length, (name, person) => {
      const [form, former] = forms(sql`${person}::text`);
      const reviews = actionReviewerSql(sql`${person}::text`);
      return sameAnswers(`${what}, ${name}`, from, sql`agent_actions.id`, sql`COALESCE(${reviews} AND ${form}, false)`, sql`COALESCE(${reviews} AND ${former}, false)`);
    });
  }
});

test('the room of an agent\'s event is open to the same people as the two rules for a room say', (t) => forEveryPerson(t, () => 2 * Object.keys(rooms).length, (name, person) => {
  const orgId = sql`e.org_id`, room = sql`e.space_id`, reader = sql`${person}::text`;
  // A public room they have not joined also needs an active membership, or an agent's account.
  const known = sql`(EXISTS (SELECT 1 FROM space_members s WHERE s.space_id = ${room} AND s.user_id = ${reader})
    OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${orgId} AND m.user_id = ${reader} AND m.is_active)
    OR EXISTS (SELECT 1 FROM users u WHERE u.id = ${reader} AND (u.kind <> 'human' OR u.is_agent)))`;
  return sameAnswers(name, sql`agent_channel_events e WHERE e.org_id = ${org} AND e.kind = 'webhook'`, sql`e.id`,
    currentAgentChannelEventAuthoritySql(sql`e.id`, reader, 'review'),
    sql`(${currentEmployeeSpaceAuthoritySql(orgId, sql`e.agent_employee_id`, room, 'review')} AND ${currentUserSpaceAuthoritySql(orgId, reader, room)} AND ${known})`);
}));

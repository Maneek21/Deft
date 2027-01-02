/**
 * Read notices and technical logs older than 12 months are deleted once a day
 * (workers/handlers/old-records-retention.ts). What goes and what stays, for
 * two workspaces; and with a notice gone, an edit of something a year old
 * tells nobody a second time and brings nothing back as unread. Real
 * database, the real routes and jobs.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/old-records-retention-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { closeDb } from '../src/lib/db.js';
import { insertBareRow } from './fixtures/bare-row.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const originalNative = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';

const { deleteOldRecords, ensureOldRecordsRetention, handleOldRecordsRetention, nextOldRecordsRetentionRun, oldRecordsRetentionKey } =
  await import('../src/workers/handlers/old-records-retention.js');
const { dequeueJob, QUEUE_NAMES } = await import('../src/lib/queues.js');
const { _processDequeuedJobForTest, _runUpkeepForTest, stopWorkers } = await import('../src/workers/index.js');

const TABLES = ['notifications', 'agent_heartbeat_turns', 'workflow_runs'];
/** Kept whatever their age: a year-old row of each is there before and after. */
const KEPT = ['messages', 'message_versions', 'message_bookmarks', 'tasks', 'task_activity', 'task_comments', 'documents', 'document_versions', 'files', 'wiki_pages',
  'wiki_page_versions', 'agent_actions', 'action_receipts', 'audit_log', 'oauth_audit_events', 'agent_mcp_call_audit', 'wiki_ops_log', 'agent_cooperative_log', 'automation_runs',
  'agent_channel_events', 'agent_channel_delivery_attempts', 'agent_session_turns', 'native_mention_deliveries', 'attention_items', 'attention_events', 'attention_deliveries'];
/** Values a table's own checks ask for. */
const CHECKED: Record<string, Record<string, unknown>> = {
  agent_channel_events: { claimed_at: null, lease_expires_at: null }, agent_actions: { approval_tier: 'quick' }, wiki_pages: { type: 'concept' },
  document_versions: { kind: 'named' }, files: { attachment_kind: 'text' },
};

let fx: DrivesFixture;
/** Writes rows without their parents, for the tables whose parents do not matter here. */
let bare: pg.Client;
let ann = '', ben = '', room = '', agent = '';
const madeUp: Array<[string, string]> = [];
const q = async (text: string, values: unknown[] = []) => (await fx.client.query(text, values)).rows;

async function add(table: string, values: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await insertBareRow(bare, table, { id, ...values });
  madeUp.push([table, id]);
  return id;
}
const monthsAgo = (months: number, now = new Date()) => { const at = new Date(now); at.setUTCMonth(at.getUTCMonth() - months); return at; };
const there = async (table: string, id: string) => (await q(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).length === 1;
const run = () => deleteOldRecords(new Date(), { batchSize: 10_000 });

before(async () => {
  if (skip) return;
  const [messages, spaces, attention, notifications, inbox, comments] = await Promise.all([
    import('../src/routes/messages.js'), import('../src/routes/spaces.js'), import('../src/routes/attention.js'),
    import('../src/routes/notifications.js'), import('../src/routes/inbox.js'), import('../src/routes/document-comments.js'),
  ]);
  fx = await setupDrivesFixture('old-records', { routes: [
    { path: '/api/messages', app: messages.messageRoutes }, { path: '/api/spaces', app: spaces.spaceRoutes },
    { path: '/api/attention', app: attention.attentionRoutes }, { path: '/api/notifications', app: notifications.notificationRoutes },
    { path: '/api/inbox', app: inbox.inboxRoutes }, { path: '/api/documents/:id/comments', app: comments.documentCommentRoutes },
  ] });
  ({ member: ann, member2: ben } = fx.people);
  room = fx.spaces.team;
  agent = (await q('SELECT agent_employee_id AS id FROM users WHERE id = $1', [fx.people.agentUser]))[0].id;
  bare = new pg.Client({ connectionString: url });
  await bare.connect();
  await bare.query('SET session_replication_role = replica');
  // Whatever other test files left goes first.
  await deleteOldRecords(new Date(), { batchSize: 10_000, maxBatches: 100 });
});

after(async () => {
  if (originalNative === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = originalNative;
  await stopWorkers({ timeoutMs: 2_000 });
  if (fx) {
    for (const [table, id] of madeUp) await bare.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    const orgs = [[fx.orgId, fx.otherOrgId]];
    await bare.query('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = ANY($1::text[]))', orgs);
    for (const table of ['native_mention_deliveries', 'native_reference_states', 'agent_channel_events', 'agent_channel_connections', 'messages']) {
      await bare.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await bare.query("DELETE FROM job_queue WHERE dedupe_key LIKE 'old-records-retention:%'");
    await bare.end();
    await fx.teardown();
  }
  await closeDb();
});

// ---------------------------------------------------------------------------
// What goes, what stays

test('a read notice goes after 12 months; an unread one and one touched since stay, in both workspaces', { skip }, async () => {
  for (const [org, person] of [[fx.orgId, ann], [fx.otherOrgId, fx.people.outsider]] as const) {
    const notice = (created: number, updated: number, isRead: boolean) => add('notifications', {
      org_id: org, user_id: person, type: 'task_updated', title: 'Moved', is_read: isRead, created_at: monthsAgo(created), updated_at: monthsAgo(updated),
    });
    const [old, recent, unread, ancient, touched] = [await notice(13, 13, true), await notice(11, 11, true), await notice(13, 13, false), await notice(60, 60, false), await notice(13, 1, true)];
    await run();
    assert.equal(await there('notifications', old), false);
    for (const kept of [recent, unread, ancient, touched]) assert.equal(await there('notifications', kept), true);
  }
});

test('technical logs go after 12 months, and unfinished ones stay, in both workspaces', { skip }, async () => {
  for (const org of [fx.orgId, fx.otherOrgId]) {
    const employee = randomUUID();
    const turn = (months: number, outcome = 'dispatched') => add('agent_heartbeat_turns', { org_id: org, agent_employee_id: employee, fired_at: monthsAgo(months), outcome });
    const ran = (months: number, status = 'success') => add('workflow_runs', { rule_id: randomUUID(), executed_at: monthsAgo(months), status });
    const gone = [['agent_heartbeat_turns', await turn(13)], ['workflow_runs', await ran(13)], ['workflow_runs', await ran(13, 'failed')]] as const;
    const kept = [['agent_heartbeat_turns', await turn(11)], ['workflow_runs', await ran(11)], ['workflow_runs', await ran(13, 'running')],
      // The latest turn with this outcome, which the next one is compared with.
      ['agent_heartbeat_turns', await turn(14, 'skipped_unhealthy')]] as const;
    await run();
    for (const [table, id] of gone) assert.equal(await there(table, id), false, `${table}: 13 months old`);
    for (const [table, id] of kept) assert.equal(await there(table, id), true, `${table}: stays`);
  }
});

test('an agent that was stopped long ago for repeating itself is not stopped again for the same old messages', { skip }, async () => {
  const { handleAgentEmployeeHeartbeat } = await import('../src/workers/handlers/agent-employee-heartbeat.js');
  for (let at = 0; at < 5; at += 1) {
    await add('agent_actions', { org_id: fx.orgId, user_id: ann, agent_employee_id: agent, action: 'send_message', approval_tier: 'quick', params: JSON.stringify({ content: 'Same words' }), created_at: monthsAgo(14) });
  }
  await add('agent_heartbeat_turns', { org_id: fx.orgId, agent_employee_id: agent, fired_at: monthsAgo(13), outcome: 'skipped_unhealthy' });
  await q('UPDATE agent_employees SET heartbeat_enabled = true, last_heartbeat_at = NULL, unhealthy = false WHERE id = $1', [agent]);
  await run();
  await handleAgentEmployeeHeartbeat({} as never);
  const [{ unhealthy }] = await q('SELECT unhealthy FROM agent_employees WHERE id = $1', [agent]);
  await q('UPDATE agent_employees SET heartbeat_enabled = false WHERE id = $1', [agent]);
  const made = await q('SELECT id FROM agent_heartbeat_turns WHERE agent_employee_id = $1', [agent]);
  assert.equal(unhealthy, false);
  assert.ok(made.length >= 2, 'the agent was looked at');
  await q('DELETE FROM agent_heartbeat_turns WHERE agent_employee_id = $1', [agent]);
  await q('DELETE FROM agent_actions WHERE agent_employee_id = $1', [agent]);
});

test('nothing outside the list is deleted: every other table has the same rows before and after', { skip }, async () => {
  const old = monthsAgo(20);
  const { rows: columns } = await bare.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'");
  for (const table of KEPT) {
    const own = columns.filter((column) => column.table_name === table);
    assert.ok(own.length > 0, `${table} is a table`);
    const values: Record<string, unknown> = Object.fromEntries(own.filter((column) => column.data_type.startsWith('timestamp')).map((column) => [column.column_name, old]));
    if (own.some((column) => column.column_name === 'org_id')) values.org_id = fx.orgId;
    await add(table, { ...values, ...CHECKED[table] });
  }
  const count = async () => {
    const { rows } = await bare.query("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const counts: Record<string, number> = {};
    for (const { name } of rows) if (!TABLES.includes(name)) counts[name] = (await bare.query(`SELECT count(*)::int AS n FROM "${name}"`)).rows[0].n;
    return counts;
  };
  const sent = await add('notifications', { org_id: fx.orgId, user_id: ann, type: 'system', title: 'Old', is_read: true, created_at: old, updated_at: old });
  const earlier = await count();
  assert.ok(Object.keys(earlier).length > 100);
  assert.ok(KEPT.every((table) => earlier[table]! > 0));
  await run();
  assert.equal(await there('notifications', sent), false);
  assert.deepEqual(await count(), earlier);
});

test('records of what AI agents did stay intact regardless of age', { skip }, async () => {
  const old = monthsAgo(18);
  const taskId = randomUUID();
  const actionParams = { title: 'Prepare quarterly review', priority: 'p1' };
  const actionResult = { task_id: taskId, status: 'created' };
  const auditAfter = { title: 'Prepare quarterly review', status: 'todo' };
  const toolMeta = { task_id: taskId, duration_ms: 42 };
  const receiptSignature = 'a'.repeat(64);
  let actionId = '', receiptId = '', auditId = '', toolAuditId = '', oldNoticeId = '';

  try {
    actionId = await add('agent_actions', {
      org_id: fx.orgId, user_id: ann, agent_employee_id: agent, source: 'native', action: 'create_task',
      params: JSON.stringify(actionParams), result: JSON.stringify(actionResult),
      approval_tier: 'quick', approval_status: 'approved', approved_at: old, approved_by_user_id: ann,
      executed_at: old, created_at: old, updated_at: old,
    });
    receiptId = await add('action_receipts', {
      org_id: fx.orgId, action_id: actionId, employee_id: agent, proposer: 'employee', proposer_id: agent,
      approver_id: ann, decision: 'approved', decision_reason: 'Approved in review', action_name: 'create_task',
      action_params_json: JSON.stringify(actionParams), result_json: JSON.stringify(actionResult),
      signature_hmac: receiptSignature, signed_at: old, created_at: old, updated_at: old,
    });
    auditId = await add('audit_log', {
      org_id: fx.orgId, actor_type: 'agent', actor_id: agent, action: 'task.created',
      entity_type: 'task', entity_id: taskId, after_state: JSON.stringify(auditAfter),
      metadata: JSON.stringify({ action_id: actionId, source: 'agent_action' }), created_at: old,
    });
    toolAuditId = await add('agent_mcp_call_audit', {
      org_id: fx.orgId, employee_id: agent, tool_name: 'create_task', success: true, error: null,
      metadata: JSON.stringify({ ...toolMeta, action_id: actionId }), created_at: old, updated_at: old,
    });
    oldNoticeId = await add('notifications', {
      org_id: fx.orgId, user_id: ann, type: 'task_updated', title: 'Old read notice',
      is_read: true, created_at: old, updated_at: old,
    });

    const records = [
      ['agent_actions', actionId], ['action_receipts', receiptId],
      ['audit_log', auditId], ['agent_mcp_call_audit', toolAuditId],
    ] as const;
    const readRecords = async () => {
      const rows = [];
      for (const [table, id] of records) {
        const [row] = await q(`SELECT * FROM ${table} WHERE id = $1 AND org_id = $2`, [id, fx.orgId]);
        assert.ok(row, table);
        rows.push(row);
      }
      return rows;
    };
    const beforeRun = await readRecords();
    assert.equal(await there('notifications', oldNoticeId), true);
    await run();
    assert.equal(await there('notifications', oldNoticeId), false, 'the old read notice was removed');
    assert.deepEqual(await readRecords(), beforeRun);
  } finally {
    // Remove child receipt before parent action so later tests that clear agent_actions do not hit action_receipts FK.
    for (const [table, id] of [
      ['action_receipts', receiptId],
      ['agent_actions', actionId],
      ['audit_log', auditId],
      ['agent_mcp_call_audit', toolAuditId],
      ['notifications', oldNoticeId],
    ]) {
      if (id) await q(`DELETE FROM ${table} WHERE id = $1`, [id]);
    }
  }
});

test('on 29 February, 12 months ago is 28 February, not 1 March', { skip }, async () => {
  const notice = (at: string) => add('notifications', { org_id: fx.orgId, user_id: ann, type: 'system', title: 'Old', is_read: true, created_at: at, updated_at: at });
  const [gone, kept] = [await notice('2023-02-28 04:59:00'), await notice('2023-03-01 00:30:00')];
  await deleteOldRecords(new Date('2024-02-29T05:00:00Z'), { batchSize: 10_000 });
  assert.deepEqual([await there('notifications', gone), await there('notifications', kept)], [false, true]);
});

// ---------------------------------------------------------------------------
// The job

test('more rows than one run may delete go over the next days', { skip }, async () => {
  const ids = await Promise.all(Array.from({ length: 5 }, () => add('workflow_runs', { executed_at: monthsAgo(13), status: 'success' })));
  const left = async () => (await Promise.all(ids.map((id) => there('workflow_runs', id)))).filter(Boolean).length;
  const day = { batchSize: 1, maxBatches: 3 };
  assert.equal((await deleteOldRecords(new Date(), day)).workflow_runs, 3);
  assert.equal(await left(), 2);
  assert.equal((await deleteOldRecords(new Date(), day)).workflow_runs, 2);
  assert.equal(await left(), 0);
});

test('it runs once a day however often it is scheduled, and the worker keeps the next day queued', { skip }, async () => {
  const queued = () => q("SELECT id, dedupe_key, status, run_at FROM job_queue WHERE dedupe_key LIKE 'old-records-retention:%' ORDER BY dedupe_key");
  await q("DELETE FROM job_queue WHERE dedupe_key LIKE 'old-records-retention:%'");
  assert.equal(oldRecordsRetentionKey(nextOldRecordsRetentionRun(new Date('2026-12-31T04:59:00Z'))), 'old-records-retention:2026-12-31');
  assert.equal(oldRecordsRetentionKey(nextOldRecordsRetentionRun(new Date('2026-12-31T05:00:00Z'))), 'old-records-retention:2027-01-01');
  await _runUpkeepForTest();
  await ensureOldRecordsRetention();
  await ensureOldRecordsRetention();
  const [first, ...more] = await queued();
  assert.equal(first.dedupe_key, oldRecordsRetentionKey(nextOldRecordsRetentionRun(new Date())));
  assert.equal(more.length, 0);

  // Its hour has come: the worker runs it, and the day's key stays taken.
  const old = await add('workflow_runs', { executed_at: monthsAgo(13), status: 'success' });
  await q("UPDATE job_queue SET run_at = now() - interval '1 minute' WHERE id = $1", [first.id]);
  const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { jobName: 'old-records-retention' } as never);
  assert.equal(job?.id, first.id);
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job!);
  assert.equal(await there('workflow_runs', old), false);
  await handleOldRecordsRetention({} as never);
  const after = await queued();
  assert.deepEqual(after.map((row) => [row.dedupe_key, row.status]), [[first.dedupe_key, 'completed']]);
});

// ---------------------------------------------------------------------------
// Nobody is told twice

const JOBS = [
  [QUEUE_NAMES.SCHEDULED_JOBS, 'message-alerts'], [QUEUE_NAMES.AGENT_JOBS, 'native-mention-publish'], [QUEUE_NAMES.AGENT_JOBS, 'native-mention-deliver'],
  [QUEUE_NAMES.SCHEDULED_JOBS, 'document-notice'], [QUEUE_NAMES.SCHEDULED_JOBS, 'notification-attention-sync'],
] as const;
/** The jobs a write queued, as the worker runs them. */
async function settle(): Promise<void> {
  for (let found = true; found;) {
    found = false;
    for (const [queue, jobName] of JOBS) {
      const job = await dequeueJob(queue, { orgId: fx.orgId, jobName });
      if (!job) continue;
      found = true;
      await _processDequeuedJobForTest(queue, job);
      const [row] = await q('SELECT status, error FROM job_queue WHERE id = $1', [job.id]);
      assert.equal(row.status, 'completed', `${jobName}: ${row.error}`);
    }
  }
}
async function call(user: string, method: string, path: string, body?: unknown) {
  const response = await fx.request(user, method, path, body);
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const post = async (content: string, parent?: string): Promise<string> => {
  const { id } = await call(ann, 'POST', `/api/messages/${room}`, { content, ...(parent ? { parent_id: parent } : {}) });
  await settle();
  return id;
};
const noticesOf = (user: string) => q('SELECT id, type::text AS type, is_read, title, body FROM notifications WHERE org_id = $1 AND user_id = $2 ORDER BY created_at, id', [fx.orgId, user]);
const itemsOf = (user: string) => q('SELECT id, dedupe_key, state, event_count, body, title FROM attention_items WHERE org_id = $1 AND user_id = $2 ORDER BY created_at, id', [fx.orgId, user]);
/** What waits for `user`, with the Inbox opened: its counts, the older count, and the unread notices, which the email about missed messages counts too. */
const waits = async (user: string) => ({
  // The whole Inbox, not only its badge: opening it raises unread notices that have no entry.
  badge: (await call(user, 'GET', '/api/attention')).counts,
  inbox: (await call(user, 'GET', '/api/inbox?count_only=1')).unread_count,
  unread: (await call(user, 'GET', '/api/notifications')).unread_count,
});
async function fresh(): Promise<void> {
  for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'job_queue']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
}
const readNotices = (user: string) => call(user, 'POST', '/api/notifications/read-all');
const clear = async (user: string) => { for (const item of await itemsOf(user)) await call(user, 'POST', `/api/attention/${item.id}/resolve`, {}); };
/** 13 months go by. The queue keeps no finished jobs that long. */
async function yearPasses(): Promise<void> {
  const own = [fx.orgId];
  await q('DELETE FROM job_queue WHERE org_id = $1', own);
  await q("UPDATE messages SET created_at = created_at - interval '13 months' WHERE org_id = $1", own);
  await q("UPDATE space_members SET joined_at = joined_at - interval '13 months', last_read_at = last_read_at - interval '13 months' WHERE space_id = $1", [room]);
  await q("UPDATE attention_items SET created_at = created_at - interval '13 months', last_event_at = last_event_at - interval '13 months', resolved_at = resolved_at - interval '13 months' WHERE org_id = $1", own);
  for (const table of ['notifications', 'native_mention_deliveries', 'document_comments']) {
    await q(`UPDATE ${table} SET created_at = created_at - interval '13 months', updated_at = updated_at - interval '13 months' WHERE org_id = $1`, own);
  }
}

test('a tag in a message a year old: its edit tells nobody again, and the Inbox entry gets the new words', { skip }, async () => {
  for (const [kind, tag] of [['published', nativeMentionToken(nativeMentionRef('person', ben))], ['ordinary', `<@${ben}|Ben>`]] as const) {
    for (const closed of [false, true]) {
      await fresh();
      const id = await post(`${tag} the launch is on Tuesday`);
      const [notice] = await noticesOf(ben);
      assert.match(notice.body, /Tuesday/);
      // Read in chat as well: nothing else keeps the notice.
      await q('UPDATE space_members SET last_read_at = now() WHERE space_id = $1 AND user_id = $2', [room, ben]);
      await readNotices(ben);
      if (closed) await clear(ben);
      await yearPasses();
      const waiting = await waits(ben);
      await run();
      assert.deepEqual(await noticesOf(ben), [], `${kind}: the notice is gone`);
      const [entry] = await itemsOf(ben);
      assert.equal(entry.state === 'resolved', closed);
      assert.deepEqual(await waits(ben), waiting);

      await call(ann, 'PATCH', `/api/messages/${id}`, { content: `${tag} the launch moved to Thursday` });
      await settle();
      assert.deepEqual(await noticesOf(ben), [], `${kind}: nobody is told again`);
      assert.deepEqual(await waits(ben), waiting);
      const items = await itemsOf(ben);
      assert.equal(items.length, 1);
      assert.deepEqual([items[0].id, items[0].state, items[0].event_count], [entry.id, entry.state, entry.event_count]);
      assert.match(items[0].body, /Thursday/, `${kind}: the entry shows the message as it is now`);
    }
  }
});

test('an Inbox entry closed a year ago does not come back as new, and its notice goes; an open one stays', { skip }, async () => {
  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  // Made up above with values no real approval has: the maintenance below reads every pending one.
  await q('DELETE FROM agent_actions WHERE org_id = $1', [fx.orgId]);
  for (const tag of [nativeMentionToken(nativeMentionRef('person', ben)), `<@${ben}|Ben>`]) {
    await fresh();
    await post(`${tag} closed in the Inbox`);
    await clear(ben);
    await post(`${tag} still open`);
    const [closed, open] = await noticesOf(ben);
    // Closing the entry leaves its notice unread.
    assert.deepEqual([closed.is_read, open.is_read], [false, false]);
    await q('UPDATE space_members SET last_read_at = now() WHERE space_id = $1 AND user_id = $2', [room, ben]);
    await yearPasses();
    const waiting = await waits(ben);
    assert.equal((await itemsOf(ben)).length, 2);

    assert.ok((await maintainAttentionSystem()).cleaned >= 1);
    assert.deepEqual((await noticesOf(ben)).map((row) => [row.id, row.is_read]), [[closed.id, true], [open.id, false]]);
    assert.deepEqual((await waits(ben)).badge, waiting.badge);
    await run();
    assert.deepEqual((await noticesOf(ben)).map((row) => row.id), [open.id]);
    assert.deepEqual((await waits(ben)).badge, waiting.badge);
    const items = await itemsOf(ben);
    assert.equal(items.length, 1);
    assert.match(items[0].body, /still open/);
  }
});

test('the clean-up of a closed entry while its person opens the Inbox: it does not come back', { skip }, async () => {
  await fresh();
  await post(`<@${ben}|Ben> closed long ago`);
  await clear(ben);
  const [notice] = await noticesOf(ben);
  assert.equal(notice.is_read, false);
  let opened: Promise<unknown> | undefined;
  await bare.query('BEGIN');
  try {
    // The Inbox has read its unread notices and waits to look for their entries.
    await bare.query('LOCK TABLE attention_events IN ACCESS EXCLUSIVE MODE');
    opened = call(ben, 'GET', '/api/attention');
    for (let waiting = 0, tries = 0; waiting === 0; tries += 1) {
      assert.ok(tries < 500, 'the Inbox waits for the entries');
      await new Promise((resolve) => setTimeout(resolve, 10));
      [{ waiting }] = await q("SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND relation = 'attention_events'::regclass");
    }
    // What the clean-up commits.
    await bare.query('UPDATE notifications SET is_read = true WHERE id = $1', [notice.id]);
    await bare.query('DELETE FROM attention_events WHERE org_id = $1', [fx.orgId]);
    await bare.query('DELETE FROM attention_items WHERE org_id = $1', [fx.orgId]);
    await bare.query('COMMIT');
  } finally {
    await bare.query('ROLLBACK');
    await opened;
  }
  assert.deepEqual(await itemsOf(ben), []);
});

test('only entries closed over a year ago go, and only their own person\'s notices count as read', { skip }, async () => {
  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  await fresh();
  const notice = (org_id: string, user_id: string) => add('notifications', { org_id, user_id, type: 'system', title: 'Told', is_read: false });
  const entry = (state: string, months: number) => add('attention_items', { org_id: fx.orgId, user_id: ben, dedupe_key: randomUUID(), state, resolved_at: monthsAgo(months) });
  const [gone, recent, open] = [await entry('resolved', 13), await entry('resolved', 11), await entry('open_seen', 13)];
  const own = await notice(fx.orgId, ben);
  const others = [await notice(fx.orgId, ann), await notice(fx.otherOrgId, ben)];
  for (const id of [own, ...others]) {
    await add('attention_events', { org_id: fx.orgId, user_id: ben, attention_item_id: gone, event_type: 'source_event', source_event_id: `notification:${id}` });
  }
  await maintainAttentionSystem();
  assert.deepEqual([await there('attention_items', gone), await there('attention_items', recent), await there('attention_items', open)], [false, true, true]);
  const unread = await q('SELECT id FROM notifications WHERE id = ANY($1::text[]) AND NOT is_read', [[own, ...others]]);
  assert.deepEqual(unread.map((row) => row.id).sort(), others.sort());
});

test('an edit of a tagged message takes the Inbox entry before its notice, as the maintenance does: neither waits for the other', { skip }, async () => {
  await fresh();
  const tag = nativeMentionToken(nativeMentionRef('person', ben));
  const id = await post(`${tag} on Tuesday`);
  const [notice] = await noticesOf(ben);
  await call(ann, 'PATCH', `/api/messages/${id}`, { content: `${tag} on Thursday` });
  let edited: Promise<void> | undefined;
  await bare.query('BEGIN');
  try {
    // The entry is held, as while the maintenance deletes it.
    await bare.query('SELECT 1 FROM attention_items WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [fx.orgId, ben]);
    edited = settle();
    for (let waiting = 0, tries = 0; waiting === 0; tries += 1) {
      assert.ok(tries < 500, 'the edit waits for the entry');
      await new Promise((resolve) => setTimeout(resolve, 10));
      [{ waiting }] = await q("SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND pg_backend_pid() <> pid AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())");
    }
    await bare.query('SELECT 1 FROM notifications WHERE id = $1 FOR UPDATE NOWAIT', [notice.id]);
  } finally {
    await bare.query('ROLLBACK');
    await edited;
  }
  assert.match((await noticesOf(ben))[0].body, /Thursday/);
});

test('an edit gives no words back to an entry closed so long ago that it has none, with its notice or without', { skip }, async () => {
  await q("UPDATE users SET notification_preferences = '{}' WHERE id = $1", [ben]);
  // Without a tag it is the room's own entry.
  for (const tag of [nativeMentionToken(nativeMentionRef('person', ben)), `<@${ben}|Ben>`, 'plain']) {
    for (const kept of [true, false]) {
      await fresh();
      const id = await post(`${tag} on Tuesday`);
      await clear(ben);
      await q("UPDATE attention_items SET title = 'Resolved attention item', body = NULL, link = NULL, metadata = '{\"retention_redacted_at\": \"x\"}' WHERE org_id = $1", [fx.orgId]);
      if (!kept) await q('DELETE FROM notifications WHERE org_id = $1', [fx.orgId]);
      await call(ann, 'PATCH', `/api/messages/${id}`, { content: `${tag} on Thursday` });
      await settle();
      assert.deepEqual((await itemsOf(ben)).map((item) => [item.state, item.body]), [['resolved', null]]);
      if (kept) assert.match((await noticesOf(ben))[0].body, /Thursday/);
    }
  }
});

test('a tag delivered a year ago is not delivered again, in a message or a document', { skip }, async () => {
  const { deliverNativeMention } = await import('../src/lib/native-mentions.js');
  await fresh();
  await post(`${nativeMentionToken(nativeMentionRef('person', ben))} look at this`);
  await q('UPDATE space_members SET last_read_at = now() WHERE space_id = $1 AND user_id = $2', [room, ben]);
  const [{ id: delivery }] = await noticesOf(ben);
  await readNotices(ben);
  await yearPasses();
  // An entry closed for a year is gone, with its record of the notice; the notice itself goes later that day.
  await q('DELETE FROM attention_items WHERE org_id = $1', [fx.orgId]);
  await deliverNativeMention(fx.orgId, delivery);
  assert.deepEqual([(await noticesOf(ben)).length, await itemsOf(ben)], [1, []]);
  await run();
  await deliverNativeMention(fx.orgId, delivery);
  assert.deepEqual([await noticesOf(ben), await itemsOf(ben)], [[], []]);

  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Plan', json: { type: 'doc', content: [
    { type: 'paragraph', attrs: { id: 'tagged' }, content: [{ type: 'nativeMention', attrs: { kind: 'person', id: ben } }] }] } });
  const state = await add('native_reference_states', { org_id: fx.orgId, source_kind: 'document', source_id: document,
    current_refs: JSON.stringify([{ resource_type: 'person', resource_id: ben, added_by: ann }]), published_person_ids: JSON.stringify([ben]) });
  const told = await add('native_mention_deliveries', { org_id: fx.orgId, source_state_id: state, publication_revision: 1, recipient_user_id: ben, actor_user_id: ann, status: 'pending' });
  await deliverNativeMention(fx.orgId, told);
  assert.deepEqual((await noticesOf(ben)).map((row) => row.type), ['document_mention'], 'told the first time');
  await readNotices(ben);
  await yearPasses();
  await run();
  assert.deepEqual(await noticesOf(ben), []);
  await deliverNativeMention(fx.orgId, told);
  assert.deepEqual(await noticesOf(ben), []);
});

test('a tag in a document comment: taken out and put back a year later, it tells nobody again', { skip }, async () => {
  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  await fresh();
  const body = (text: string, people: string[]) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }, ...people.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }] });
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Budget', json: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'block' }, content: [{ type: 'text', text: 'Alpha' }] }] } });
  const path = `/api/documents/${document}/comments`;
  const { id: thread } = await call(ann, 'POST', path, { block_id: 'block', body_json: body('See this', [ben]) });
  await call(ben, 'POST', `${path}/${thread}/replies`, { body_json: body('Seen', []) });
  await settle();
  const told = await noticesOf(ben);
  assert.deepEqual(told.map((row) => row.type), ['document_mention']);
  assert.ok((await noticesOf(ann)).some((row) => row.type === 'document_comment'));
  await readNotices(ben);
  await readNotices(ann);
  await clear(ben);
  await yearPasses();
  const waiting = await waits(ben);
  await run();
  assert.deepEqual((await noticesOf(ann)).filter((row) => row.type === 'document_comment'), [], 'a notice of a reply goes');
  // The closed entry goes as well, with its record of the notice.
  await maintainAttentionSystem();
  assert.deepEqual(await itemsOf(ben), []);
  for (const people of [[], [ben]]) {
    await call(ann, 'PATCH', `${path}/${thread}`, { body_json: body('See this now', people) });
    await settle();
  }
  assert.deepEqual((await noticesOf(ben)).map((row) => row.id), told.map((row) => row.id));
  assert.deepEqual(await itemsOf(ben), []);
  assert.deepEqual(await waits(ben), waiting);
  assert.deepEqual(await noticesOf(ann), []);
});

test('a room message that had a notice of its own is not counted as unread once the notice is old', { skip }, async () => {
  await fresh();
  await q('UPDATE users SET notification_preferences = $2 WHERE id = $1', [ben, JSON.stringify({ keywords: ['crates'] })]);
  await q('UPDATE space_members SET last_read_at = NULL WHERE space_id = $1 AND user_id = $2', [room, ben]);
  await post('one');
  await post('the crates are here');
  const shown = async () => (await itemsOf(ben)).find((item) => item.dedupe_key === `room:${room}`)!.event_count;
  assert.equal(await shown(), 1);
  const keyword = (await noticesOf(ben)).find((row) => row.type === 'mention')!;
  await readNotices(ben);
  await yearPasses();
  await run();
  await post('two');
  assert.equal(await shown(), 2, 'the two plain messages');
  // Once the room is read, the notice may go.
  await q('UPDATE space_members SET last_read_at = now() WHERE space_id = $1 AND user_id = $2', [room, ben]);
  await run();
  assert.equal(await there('notifications', keyword.id), false);
});

test('a room whose old notice is gone opens one entry for the next message, as before', { skip }, async () => {
  await fresh();
  await q("UPDATE users SET notification_preferences = '{}' WHERE id = $1", [ben]);
  await post('first');
  await call(ben, 'POST', `/api/spaces/${room}/read`, {});
  await settle();
  await yearPasses();
  await run();
  assert.deepEqual(await noticesOf(ben), []);
  await post('second');
  assert.equal((await noticesOf(ben)).filter((row) => !row.is_read).length, 1);
  assert.deepEqual((await itemsOf(ben)).map((item) => [item.state, item.event_count]), [['open_unseen', 1]]);
});

test('requests and reminders settled a year ago tell nobody again', { skip }, async () => {
  await fresh();
  const { requestDocumentAccess } = await import('../src/lib/document-access-requests.js');
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: ann }, 'full');
  const document = await fx.insertDocument({ driveId: drive, title: 'Closed plan' });
  const ask = () => requestDocumentAccess({ orgId: fx.orgId, userId: ben, documentId: document, role: 'view' });
  await ask();
  await settle();
  assert.deepEqual((await noticesOf(ann)).map((row) => row.type), ['document_access_request']);

  const { reminderFireHandler } = await import('../src/workers/handlers/reminder-fire.js');
  const reminder = await add('reminders', { org_id: fx.orgId, user_id: ann, message: 'Call back', remind_at: new Date() });
  await reminderFireHandler({ data: { reminderId: reminder } } as never);
  assert.equal((await noticesOf(ann)).length, 2);

  await readNotices(ann);
  await yearPasses();
  const waiting = await waits(ann);
  await run();
  assert.deepEqual(await noticesOf(ann), []);
  await ask();
  await settle();
  await reminderFireHandler({ data: { reminderId: reminder } } as never);
  assert.deepEqual(await noticesOf(ann), []);
  assert.deepEqual(await waits(ann), waiting);
});

test('a question an agent never answered: looking at it again a year later tells nobody again', { skip }, async () => {
  await fresh();
  const { publishAgentChannelEvent } = await import('../src/lib/agent-channel.js');
  const { refreshDeliveryLine } = await import('../src/lib/agent-delivery-line.js');
  // The agent has no seat in the room, and a guest there may not read its name: the person who asked is told by a notice.
  await fx.removeSpaceMember(room, fx.people.agentUser);
  const question = await add('messages', { org_id: fx.orgId, space_id: room, user_id: ann, content: '@agent three names please' });
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: agent, kind: 'message.created', sourceKind: 'message', sourceId: question, spaceId: room, threadId: null,
    actorUserId: ann, idempotencyKey: `message:${question}:employee:${agent}`, payload: { message_id: question },
  });
  await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [agent]);
  assert.equal(await refreshDeliveryLine(event!.id), 'paused');
  const told = await noticesOf(ann);
  assert.deepEqual(told.map((row) => row.title), ['Your message']);
  await readNotices(ann);
  await yearPasses();
  await run();
  await refreshDeliveryLine(event!.id);
  assert.deepEqual((await noticesOf(ann)).map((row) => [row.id, row.is_read]), told.map((row) => [row.id, true]));
});

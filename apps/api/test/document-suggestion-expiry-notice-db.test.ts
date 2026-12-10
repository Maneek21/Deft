/**
 * Connected Documents A5: the asker is told when an agent's suggestion
 * expires (lib/document-suggestions.ts, workers/handlers/document-suggestion-
 * expired-notice.ts, lib/attention.ts).
 *
 * The daily expiry closes a workspace's expired actions in one transaction
 * and queues, in that same transaction, one `document-suggestion-expired-
 * notice` job; the job sends each asker a `document_suggestion_expired`
 * notification (B4; A5 wrote a `system` notification with that subtype, and
 * such rows still map the same way) that becomes a `document` Inbox item, shown
 * only while the asker can open the document.
 *
 * The failure tests inject their failure into the real functions the job
 * calls (createNotificationIfAllowed inside the notice's transaction, and
 * emitVisibleNotifications, through module mocks), so the job's own error
 * handling is what they check; the overlap test runs two deliveries of one
 * job at once.
 *
 * The expiry passes run at a fixed time in 2001, with this file's actions
 * made that old, so they close only this file's actions, never another
 * test's rows in the shared test database.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-suggestion-expiry-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import { closeDb, db } from '../src/lib/db.js';
import type { ExpiredSuggestionNotice } from '../src/lib/document-suggestions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/**
 * Set by a test to hold or fail the job's own steps, through the real
 * functions it calls: `hold` runs in a notice's transaction, under its lock,
 * before the real insert; `write` runs in it after the real insert, so a throw
 * rolls the insert back as a database error would; `emit` runs in place of the
 * live event, so a throw fails it. Each gets the notice's action id.
 */
const inject: { hold?: (actionId: string) => Promise<void>; write?: (actionId: string) => Promise<void>; emit?: () => Promise<void> } = {};
const actualPolicy = await import('../src/lib/notification-policy.js');
mock.module(new URL('../src/lib/notification-policy.ts', import.meta.url).href, { namedExports: {
  ...actualPolicy,
  createNotificationIfAllowed: async (...args: Parameters<typeof actualPolicy.createNotificationIfAllowed>) => {
    const metadata = (args[0].metadata ?? {}) as Record<string, unknown>;
    const actionId = metadata.subtype === 'document_suggestion_expired' ? String(metadata.action_id) : null;
    if (actionId && inject.hold) await inject.hold(actionId);
    const row = await actualPolicy.createNotificationIfAllowed(...args);
    if (actionId && inject.write) await inject.write(actionId);
    return row;
  },
} });
const actualDelivery = await import('../src/lib/notification-delivery.js');
mock.module(new URL('../src/lib/notification-delivery.ts', import.meta.url).href, { namedExports: {
  ...actualDelivery,
  emitVisibleNotifications: async (...args: Parameters<typeof actualDelivery.emitVisibleNotifications>) => {
    if (inject.emit) await inject.emit();
    return actualDelivery.emitVisibleNotifications(...args);
  },
} });
const { setVersionClockForTest } = await import('../src/lib/document-versions.js');
const suggestions = await import('../src/lib/document-suggestions.js');
const { ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { dequeueJob, QUEUE_NAMES } = await import('../src/lib/queues.js');
const { attentionRoutes } = await import('../src/routes/attention.js');
const { inboxRoutes } = await import('../src/routes/inbox.js');
const { notificationRoutes } = await import('../src/routes/notifications.js');
const { _getScheduledJobHandlerForTest, _processDequeuedJobForTest } = await import('../src/workers/index.js');
const { socketHarness, waitFor } = await import('./fixtures/drives-socket.js');

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

/** The job's name, as the brief gives it. */
const NOTICE_JOB = 'document-suggestion-expired-notice';
/** When this file's actions were made (timestamps carry no zone), and when its expiry passes run: 19 days later. */
const THEN = '2001-01-01T00:00:00';
const NOW = new Date('2001-01-20T00:00:00Z');
const DEFTY_BODY = 'Defty\'s suggestion wasn\'t reviewed within 14 days. The document is unchanged.';
const AGENT_BODY = 'An agent\'s suggestion wasn\'t reviewed within 14 days. The document is unchanged.';

let fx: DrivesFixture | undefined;
let deftyId = '';
let employeeId = '';

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('expired-notice', {
    routes: [
      { path: '/api/notifications', app: notificationRoutes },
      { path: '/api/inbox', app: inboxRoutes },
      { path: '/api/attention', app: attentionRoutes },
    ],
  });
  deftyId = await ensureDeftyMembership(fx.orgId);
  ({ rows: [{ agent_employee_id: employeeId }] } = await fx.client.query('SELECT agent_employee_id FROM users WHERE id = $1', [fx.people.agentUser]));
});

after(async () => {
  delete inject.hold;
  delete inject.write;
  delete inject.emit;
  if (fx) {
    for (const table of ['document_suggestions', 'agent_actions', 'job_queue']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.teardown();
  }
  await closeDb();
});

// ---------------------------------------------------------------------------
// Helpers

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });

/** A document of one paragraph, titled `title`, in the Workspace drive or `driveId`. */
async function documentTitled(title: string, driveId?: string): Promise<string> {
  return fx!.insertDocument({ driveId: driveId ?? fx!.workspaceDriveId, title, json: { type: 'doc', content: [paragraph(randomUUID(), 'Alpha')] } });
}

type Suggested = { actionId: string; suggestionId: string };

/** Makes the action (and its suggestion) as old as THEN. */
async function makeOld(actionId: string): Promise<void> {
  await fx!.client.query('UPDATE agent_actions SET created_at = $2::timestamp, updated_at = $2::timestamp WHERE id = $1', [actionId, THEN]);
  await fx!.client.query('UPDATE document_suggestions SET created_at = $2::timestamp, updated_at = $2::timestamp WHERE action_id = $1', [actionId, THEN]);
}

/**
 * A pending `edit_document` action and its suggestion, made at THEN: Defty's
 * for the asker in reply to a mention (as M7 stores it), or the fixture's
 * agent employee's over MCP (M8).
 */
async function suggest(documentId: string, i: { asker?: string; by?: 'defty' | 'employee' } = {}): Promise<Suggested> {
  const asker = i.asker ?? fx!.people.member;
  const byEmployee = i.by === 'employee';
  const actionId = randomUUID();
  await fx!.client.query(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, agent_employee_id)
    VALUES ($1, $2, $3, $4, 'edit_document', $5, 'quick', 'pending', $6)`,
  [actionId, fx!.orgId, asker, byEmployee ? 'mcp' : 'mention', JSON.stringify({ document_id: documentId, summary: 'Add a point' }),
    byEmployee ? employeeId : null]);
  const { suggestionId } = await db.transaction((tx) => suggestions.proposeDocumentEdit(tx, {
    orgId: fx!.orgId, documentId, actionId, askerId: asker, agentUserId: byEmployee ? fx!.people.agentUser : deftyId,
    ops: [{ op: 'append', markdown: 'A new point' }],
  }));
  await makeOld(actionId);
  return { actionId, suggestionId };
}

type Notice = { id: string; user_id: string; type: string; title: string; body: string | null; link: string | null; metadata: Record<string, unknown> };

/** Every notification about the action, to anyone. */
async function noticesOf(actionId: string): Promise<Notice[]> {
  const { rows } = await fx!.client.query(`SELECT id, user_id, type::text AS type, title, body, link, metadata FROM notifications
    WHERE org_id = $1 AND metadata->>'action_id' = $2 ORDER BY created_at`, [fx!.orgId, actionId]);
  return rows;
}

type Job = { id: string; status: string; dedupe_key: string; data: { orgId: string; notices: Array<Record<string, unknown>> }; attempts: number; error: string | null };

/** The notice jobs that carry the action's notice. */
async function jobsOf(actionId: string): Promise<Job[]> {
  const { rows } = await fx!.client.query(`SELECT id, status, dedupe_key, data, attempts, error FROM job_queue
    WHERE org_id = $1 AND name = $2 AND data->'notices' @> $3::jsonb`, [fx!.orgId, NOTICE_JOB, JSON.stringify([{ actionId }])]);
  return rows;
}

/** Runs `fn` with the worker's own log lines kept off the test output; returns them. */
async function quietly(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

/** Claims and runs, through the worker, every notice job of this workspace that is due. Returns how many ran. */
async function runNoticeJobs(): Promise<number> {
  let ran = 0;
  await quietly(async () => {
    for (;;) {
      const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: fx!.orgId, jobName: NOTICE_JOB });
      if (!job) return;
      await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
      ran++;
    }
  });
  return ran;
}

/** Makes a job the worker put back after a failure due now, instead of after its backoff. */
async function dueNow(jobId: string): Promise<void> {
  await fx!.client.query('UPDATE job_queue SET run_at = now() WHERE id = $1', [jobId]);
}

/** How many sessions of this database wait for an advisory lock now. */
async function advisoryWaiters(): Promise<number> {
  const { rows: [{ waiting }] } = await fx!.client.query(`SELECT count(*)::int AS waiting FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  return waiting;
}

/** The registered handler, run on a queued job's data as a delivery of that job would be. */
async function deliver(queued: Job, attempts = 1): Promise<void> {
  const handler = await _getScheduledJobHandlerForTest(NOTICE_JOB);
  assert.ok(handler, 'the notice job is registered');
  await handler({ id: queued.id, name: NOTICE_JOB, data: queued.data, attempts, orgId: fx!.orgId });
}

const call = async (userId: string, path: string) => {
  const response = await fx!.request(userId, 'GET', path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
};

// ---------------------------------------------------------------------------
// The brief's tests

test('an expired agent suggestion sends its asker one notice, "Suggested edit expired: <title>", linking /d/<id>', { skip: !url && SKIP }, async () => {
  const doc = await documentTitled('Launch plan');
  const s = await suggest(doc);

  await suggestions.expireStaleSuggestions(NOW);
  assert.equal((await noticesOf(s.actionId)).length, 0, 'the expiry itself sends nothing');
  assert.ok(await runNoticeJobs() >= 1);

  const notices = await noticesOf(s.actionId);
  assert.equal(notices.length, 1, 'one notice');
  const [notice] = notices;
  assert.equal(notice!.user_id, fx!.people.member, 'to the asker');
  assert.equal(notice!.type, 'document_suggestion_expired');
  assert.equal(notice!.title, 'Suggested edit expired: Launch plan');
  assert.equal(notice!.body, DEFTY_BODY);
  assert.equal(notice!.link, `/d/${doc}`);
  assert.equal(notice!.metadata.subtype, 'document_suggestion_expired');
  assert.equal(notice!.metadata.subtype, suggestions.EXPIRED_SUGGESTION_SUBTYPE);
  assert.equal(notice!.metadata.document_id, doc);
  assert.equal(notice!.metadata.action_id, s.actionId);
  assert.equal(notice!.metadata.suggestion_id, s.suggestionId);
  assert.equal(notice!.metadata.attention_dedupe_key, `document_suggestion_expired:${s.actionId}:${fx!.people.member}`);

  // Its Inbox item is a document item, in updates, keyed by the notice's own key.
  const { rows: items } = await fx!.client.query(`SELECT source_type, source_id, lane, dedupe_key, title FROM attention_items
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'legacy_notification_id' = $3`, [fx!.orgId, fx!.people.member, notice!.id]);
  assert.deepEqual(items, [{
    source_type: 'document', source_id: doc, lane: 'updates',
    dedupe_key: `document_suggestion_expired:${s.actionId}:${fx!.people.member}`, title: 'Suggested edit expired: Launch plan',
  }]);
  const listed = await call(fx!.people.member, '/api/notifications');
  assert.ok((listed.notifications as Notice[]).some((row) => row.id === notice!.id), 'in the asker\'s list');
});

test('Defty\'s reads "Defty\'s suggestion"; another agent\'s reads "An agent\'s suggestion"', { skip: !url && SKIP }, async () => {
  assert.deepEqual(suggestions.expiredSuggestionNotice('Plan', true), { title: 'Suggested edit expired: Plan', body: DEFTY_BODY });
  assert.deepEqual(suggestions.expiredSuggestionNotice('  ', false), { title: 'Suggested edit expired: Untitled', body: AGENT_BODY });

  const doc = await documentTitled('Roadmap');
  const defty = await suggest(doc);
  const employee = await suggest(doc, { asker: fx!.people.member2, by: 'employee' });
  await suggestions.expireStaleSuggestions(NOW);
  await runNoticeJobs();

  const [fromDefty] = await noticesOf(defty.actionId);
  assert.equal(fromDefty?.user_id, fx!.people.member);
  assert.equal(fromDefty?.body, DEFTY_BODY);
  const [fromEmployee] = await noticesOf(employee.actionId);
  assert.equal(fromEmployee?.user_id, fx!.people.member2);
  assert.equal(fromEmployee?.title, 'Suggested edit expired: Roadmap');
  assert.equal(fromEmployee?.body, AGENT_BODY);
});

test('a second expiry pass sends nothing more', { skip: !url && SKIP }, async () => {
  const doc = await documentTitled('Second pass');
  const s = await suggest(doc);
  await suggestions.expireStaleSuggestions(NOW);
  await runNoticeJobs();
  assert.equal((await noticesOf(s.actionId)).length, 1);

  await suggestions.expireStaleSuggestions(NOW);
  assert.equal((await jobsOf(s.actionId)).length, 1, 'no second job for the action');
  assert.equal(await runNoticeJobs(), 0, 'nothing new to run');
  assert.equal((await noticesOf(s.actionId)).length, 1, 'still one notice');
});

test('a pending edit_document action with no suggestion row tells its requester, using params.document_id', { skip: !url && SKIP }, async () => {
  const doc = await documentTitled('Budget');
  // A capture action: its requester is the message author its params name (member2), not its own user (the owner).
  const actionId = randomUUID();
  await fx!.client.query(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, 'defty_capture', 'edit_document', $4, 'quick', 'pending')`,
  [actionId, fx!.orgId, fx!.people.owner, JSON.stringify({ document_id: doc, source_user_id: fx!.people.member2, summary: 'Add a point' })]);
  await makeOld(actionId);

  await suggestions.expireStaleSuggestions(NOW);
  const [job] = await jobsOf(actionId);
  assert.deepEqual(job?.data.notices.find((notice) => notice.actionId === actionId),
    { actionId, suggestionId: null, documentId: doc, askerId: fx!.people.member2, byDefty: true });
  await runNoticeJobs();

  const notices = await noticesOf(actionId);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.user_id, fx!.people.member2, 'the requester, not the action\'s own user');
  assert.equal(notices[0]!.title, 'Suggested edit expired: Budget');
  assert.equal(notices[0]!.link, `/d/${doc}`);
  assert.equal(notices[0]!.metadata.document_id, doc);
  assert.equal(notices[0]!.metadata.suggestion_id, null);
});

test('a suggestion being applied, accepted, rejected or cancelled sends nothing', { skip: !url && SKIP }, async () => {
  const doc = await documentTitled('Settled');
  const applying = await suggest(doc);
  await fx!.client.query("UPDATE document_suggestions SET status = 'applying' WHERE id = $1", [applying.suggestionId]);
  const settled: Array<[string, string]> = [['approved', 'accepted'], ['rejected', 'rejected'], ['expired', 'cancelled']];
  const others: Suggested[] = [];
  for (const [actionStatus, suggestionStatus] of settled) {
    const s = await suggest(doc);
    await fx!.client.query('UPDATE agent_actions SET approval_status = $2 WHERE id = $1', [s.actionId, actionStatus]);
    await fx!.client.query('UPDATE document_suggestions SET status = $2 WHERE id = $1', [s.suggestionId, suggestionStatus]);
    others.push(s);
  }

  await suggestions.expireStaleSuggestions(NOW);
  await runNoticeJobs();
  for (const s of [applying, ...others]) {
    assert.equal((await jobsOf(s.actionId)).length, 0, 'no job carries it');
    assert.equal((await noticesOf(s.actionId)).length, 0, 'nobody is told');
  }
  const { rows: [left] } = await fx!.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [applying.actionId]);
  assert.equal(left.approval_status, 'pending', 'the one being applied is left to its approval');
  // Done with it: a later pass of this file must not meet it.
  await fx!.client.query("UPDATE agent_actions SET approval_status = 'rejected' WHERE id = $1", [applying.actionId]);
  await fx!.client.query("UPDATE document_suggestions SET status = 'rejected' WHERE id = $1", [applying.suggestionId]);
});

test('a person who can\'t open a document never sees its title: once the asker loses access, the notice leaves their list, their unread count and the Inbox', { skip: !url && SKIP }, async () => {
  const drive = await fx!.insertDrive({ kind: 'private' });
  await fx!.addDriveMember(drive, { user: fx!.people.member }, 'edit');
  const title = `Private plan ${randomUUID()}`;
  const doc = await documentTitled(title, drive);
  const s = await suggest(doc);
  await suggestions.expireStaleSuggestions(NOW);
  await runNoticeJobs();
  const [notice] = await noticesOf(s.actionId);
  assert.ok(notice);

  const member = fx!.people.member;
  const state = async () => {
    const list = await call(member, '/api/notifications');
    const inbox = await call(member, '/api/inbox?kind=system');
    const inboxCount = await call(member, '/api/inbox?kind=system&count_only=1');
    const attention = await call(member, '/api/attention?lane=updates');
    return {
      listed: (list.notifications as Notice[]).some((row) => row.id === notice.id),
      unread: list.unread_count as number,
      inInbox: (inbox.items as Array<{ id: string }>).some((item) => item.id === `notif:${notice.id}`),
      inboxUnread: inboxCount.unread_count as number,
      attention: (attention.items as Array<{ source_type: string; source_id: string }>)
        .some((item) => item.source_type === 'document' && item.source_id === doc),
      titleShown: [list, inbox, inboxCount, attention].some((body) => JSON.stringify(body).includes(title)),
    };
  };
  const shown = await state();
  assert.deepEqual([shown.listed, shown.inInbox, shown.attention, shown.titleShown], [true, true, true, true], 'shown while they can open it');

  // The asker leaves the private drive: they can no longer open the document.
  await fx!.client.query("DELETE FROM drive_members WHERE drive_id = $1 AND principal_type = 'user' AND principal_id = $2", [drive, member]);
  const lost = await state();
  assert.deepEqual([lost.listed, lost.inInbox, lost.attention], [false, false, false], 'gone from the list, the Inbox and the attention list');
  assert.equal(lost.unread, shown.unread - 1, 'the notification count');
  assert.equal(lost.inboxUnread, shown.inboxUnread - 1, 'the Inbox count');
  assert.equal(lost.titleShown, false, 'the title appears in no response');

  // Someone who loses access after the expiry but before the job runs is sent nothing: no row holds the title for them.
  await fx!.addDriveMember(drive, { user: fx!.people.member2 }, 'edit');
  const later = await suggest(await documentTitled(`Later plan ${randomUUID()}`, drive), { asker: fx!.people.member2 });
  await suggestions.expireStaleSuggestions(NOW);
  assert.equal((await jobsOf(later.actionId)).length, 1);
  await fx!.client.query("DELETE FROM drive_members WHERE drive_id = $1 AND principal_type = 'user' AND principal_id = $2", [drive, fx!.people.member2]);
  await runNoticeJobs();
  assert.deepEqual(await noticesOf(later.actionId), [], 'no notice, so no title, for someone who can no longer open it');
});

test('a failure to store a notice doesn\'t stop the expiry, and fails the job: the retry stores the missing notice, and one stored before the failure stays single', { skip: !url && SKIP }, async () => {
  const member = fx!.people.member;
  const member2 = fx!.people.member2;
  const docs = { [member]: await documentTitled('Retry plan'), [member2]: await documentTitled('Retry list') };
  const byAsker = { [member]: await suggest(docs[member]!), [member2]: await suggest(docs[member2]!, { asker: member2 }) };
  await suggestions.expireStaleSuggestions(NOW);

  // The expiry itself is done: both actions closed, each document's named version made.
  for (const [asker, s] of Object.entries(byAsker)) {
    const { rows: [action] } = await fx!.client.query('SELECT approval_status, error FROM agent_actions WHERE id = $1', [s.actionId]);
    assert.deepEqual(action, { approval_status: 'expired', error: suggestions.SUGGESTION_EXPIRED_REASON });
    const { rows: [suggestion] } = await fx!.client.query('SELECT status FROM document_suggestions WHERE id = $1', [s.suggestionId]);
    assert.equal(suggestion.status, 'expired');
    const { rows: versions } = await fx!.client.query("SELECT name FROM document_versions WHERE document_id = $1 AND kind = 'named'", [docs[asker]]);
    assert.deepEqual(versions, [{ name: 'Defty\'s suggestion from 1 Jan 2001 expired without review' }]);
  }

  // One job carries both notices. The second it writes fails in its own transaction, after the real insert, as a
  // database error would: after the first is stored.
  const [queued] = await jobsOf(byAsker[member]!.actionId);
  assert.ok(queued, 'the job is queued');
  assert.equal((await jobsOf(byAsker[member2]!.actionId))[0]?.id, queued.id, 'one job carries both');
  const ours = new Set(Object.values(byAsker).map((s) => s.actionId));
  const [storedFirst, failing] = queued.data.notices.map((notice) => String(notice.actionId)).filter((id) => ours.has(id));
  let failures = 0;
  inject.write = async (actionId) => {
    if (actionId === failing && failures === 0) {
      failures++;
      throw new Error('the notice could not be stored');
    }
  };
  try {
    assert.equal(await runNoticeJobs(), 1);
    const [failed] = await jobsOf(storedFirst!);
    assert.equal(failed?.status, 'pending', 'the error reached the queue, which put the job back');
    assert.equal(failed?.attempts, 1);
    assert.equal(failed?.error, 'the notice could not be stored');
    assert.equal((await noticesOf(storedFirst!)).length, 1, 'the notice before the failure is stored');
    assert.equal((await noticesOf(failing!)).length, 0, 'the failed one isn\'t');

    // The retry stores the missing notice and leaves the stored one single.
    await dueNow(failed!.id);
    assert.equal(await runNoticeJobs(), 1);
  } finally {
    delete inject.write;
  }
  assert.equal(failures, 1);
  const [retried] = await jobsOf(storedFirst!);
  assert.equal(retried?.status, 'completed');
  for (const [asker, s] of Object.entries(byAsker)) {
    const notices = await noticesOf(s.actionId);
    assert.equal(notices.length, 1, 'one notice each');
    assert.equal(notices[0]!.user_id, asker);
    const { rows: items } = await fx!.client.query('SELECT id FROM attention_items WHERE org_id = $1 AND dedupe_key = $2',
      [fx!.orgId, `document_suggestion_expired:${s.actionId}:${asker}`]);
    assert.equal(items.length, 1, 'one Inbox item each');
  }
  assert.equal((await noticesOf(byAsker[member]!.actionId))[0]!.title, 'Suggested edit expired: Retry plan');
});

test('the notice job is committed with the expiry: when the expiry transaction rolls back, no job is queued; when it commits, the job exists before any notice is sent', { skip: !url && SKIP }, async () => {
  // Only this file's actions are old enough at NOW, so the failing pass below runs this workspace's transaction.
  const { rows: [{ elsewhere }] } = await fx!.client.query(`SELECT count(*)::int AS elsewhere FROM agent_actions
    WHERE action = 'edit_document' AND approval_status = 'pending' AND created_at <= $1::timestamp AND org_id <> $2`, [THEN, fx!.orgId]);
  assert.equal(elsewhere, 0);
  const title = `Rollback plan ${randomUUID()}`;
  const doc = await documentTitled(title);
  const s = await suggest(doc);

  // The version is made after the job is queued, in the same transaction: making it fail rolls the job back.
  let versionsTried = 0;
  const restore = setVersionClockForTest(() => {
    versionsTried++;
    throw new Error('the version could not be stored');
  });
  try {
    await assert.rejects(suggestions.expireStaleSuggestions(NOW), /the version could not be stored/);
  } finally {
    restore();
  }
  assert.equal(versionsTried, 1, 'the transaction reached the version, after queueing the job');
  assert.deepEqual(await jobsOf(s.actionId), [], 'no job');
  const { rows: [action] } = await fx!.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [s.actionId]);
  assert.equal(action.approval_status, 'pending', 'the closing rolled back too');
  assert.equal((await fx!.client.query("SELECT 1 FROM document_versions WHERE document_id = $1 AND kind = 'named'", [doc])).rowCount, 0);

  // Committed: the job is there, with references only, before anything is sent.
  await suggestions.expireStaleSuggestions(NOW);
  const jobs = await jobsOf(s.actionId);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.status, 'pending');
  assert.equal(jobs[0]!.dedupe_key, `${NOTICE_JOB}:${fx!.orgId}:${jobs[0]!.data.notices[0]!.actionId}`);
  assert.equal(jobs[0]!.data.orgId, fx!.orgId);
  assert.deepEqual(jobs[0]!.data.notices.find((notice) => notice.actionId === s.actionId),
    { actionId: s.actionId, suggestionId: s.suggestionId, documentId: doc, askerId: fx!.people.member, byDefty: true });
  assert.ok(!JSON.stringify(jobs[0]!.data).includes(title), 'the job holds no title');
  assert.equal((await noticesOf(s.actionId)).length, 0, 'nothing sent yet');
  await runNoticeJobs();
  assert.equal((await noticesOf(s.actionId)).length, 1);
});

test('running the notice job twice sends one notice', { skip: !url && SKIP }, async () => {
  const doc = await documentTitled('Twice');
  const s = await suggest(doc);
  await suggestions.expireStaleSuggestions(NOW);
  const [queued] = await jobsOf(s.actionId);
  assert.ok(queued, 'the job is queued');

  // The registered handler, run on the queued job's data twice, as a redelivered job would be.
  const handler = await _getScheduledJobHandlerForTest(NOTICE_JOB);
  assert.ok(handler, 'the notice job is registered');
  const job = { id: queued.id, name: NOTICE_JOB, data: queued.data, attempts: 1, orgId: fx!.orgId };
  await handler(job);
  await handler({ ...job, attempts: 2 });
  await suggestions.tellAskersSuggestionsExpired(fx!.orgId, queued.data.notices as unknown as ExpiredSuggestionNotice[]);

  assert.equal((await noticesOf(s.actionId)).length, 1, 'one notice');
  const { rows: items } = await fx!.client.query('SELECT id FROM attention_items WHERE org_id = $1 AND dedupe_key = $2',
    [fx!.orgId, `document_suggestion_expired:${s.actionId}:${fx!.people.member}`]);
  assert.equal(items.length, 1, 'one Inbox item');
  // A job of another workspace's row sends nothing for this one.
  await handler({ ...job, orgId: fx!.otherOrgId });
  assert.equal((await noticesOf(s.actionId)).length, 1);
  await fx!.client.query("UPDATE job_queue SET status = 'completed' WHERE id = $1", [queued.id]);
});

test('two deliveries of the notice job running at once send each asker one notice', { skip: !url && SKIP }, async () => {
  const member = fx!.people.member;
  const member2 = fx!.people.member2;
  const byAsker = {
    [member]: await suggest(await documentTitled('Overlap one')),
    [member2]: await suggest(await documentTitled('Overlap two'), { asker: member2 }),
  };
  await suggestions.expireStaleSuggestions(NOW);
  const [queued] = await jobsOf(byAsker[member]!.actionId);
  assert.ok(queued, 'the job is queued');
  assert.equal((await jobsOf(byAsker[member2]!.actionId))[0]?.id, queued.id, 'one job carries both');

  // The first delivery to reach a write holds there, inside its locked transaction, until the other waits on that lock.
  let held = false;
  let sawWaiter = false;
  inject.hold = async () => {
    if (held) return;
    held = true;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (await advisoryWaiters() > 0) {
        sawWaiter = true;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    // A delivery after a lost lease: the queue lets the same job run twice at once (queues.ts).
    await Promise.all([deliver(queued, 1), deliver(queued, 2)]);
  } finally {
    delete inject.hold;
  }
  for (const [asker, s] of Object.entries(byAsker)) {
    const notices = await noticesOf(s.actionId);
    assert.equal(notices.length, 1, 'one notice each');
    assert.equal(notices[0]!.user_id, asker);
    const { rows: items } = await fx!.client.query('SELECT id FROM attention_items WHERE org_id = $1 AND dedupe_key = $2',
      [fx!.orgId, `document_suggestion_expired:${s.actionId}:${asker}`]);
    assert.equal(items.length, 1, 'one Inbox item each');
  }
  assert.equal(sawWaiter, true, 'the deliveries overlapped: one waited on the other\'s lock');
  await fx!.client.query("UPDATE job_queue SET status = 'completed' WHERE id = $1", [queued.id]);
});

test('a failure to deliver the notice live fails the job: the retry delivers the stored notice without storing it again, and delivering it again changes no list or count', { skip: !url && SKIP }, async () => {
  const member = fx!.people.member;
  const harness = await socketHarness(fx!.orgId, [member]);
  try {
    const doc = await documentTitled('Deliver plan');
    const s = await suggest(doc);
    await suggestions.expireStaleSuggestions(NOW);
    const liveOf = (id: string) => harness.received(member, 'notification:new').filter((row) => row.id === id);

    let failures = 0;
    inject.emit = async () => {
      if (failures === 0) {
        failures++;
        throw new Error('the live event could not be sent');
      }
    };
    let storedId = '';
    try {
      assert.equal(await runNoticeJobs(), 1);
      const [failed] = await jobsOf(s.actionId);
      assert.equal(failed?.status, 'pending', 'the error reached the queue, which put the job back');
      assert.equal(failed?.attempts, 1);
      assert.equal(failed?.error, 'the live event could not be sent');
      const stored = await noticesOf(s.actionId);
      assert.equal(stored.length, 1, 'the notice is stored');
      storedId = stored[0]!.id;
      assert.equal(liveOf(storedId).length, 0, 'not delivered yet');

      // The retry finds the notice stored and delivers it.
      await dueNow(failed!.id);
      assert.equal(await runNoticeJobs(), 1);
    } finally {
      delete inject.emit;
    }
    assert.equal(failures, 1);
    await waitFor(() => liveOf(storedId).length === 1, 'the retry delivers the stored notice');
    const [retried] = await jobsOf(s.actionId);
    assert.equal(retried?.status, 'completed');
    assert.deepEqual((await noticesOf(s.actionId)).map((row) => row.id), [storedId], 'not stored again');

    const shownOnce = async () => {
      const list = await call(member, '/api/notifications');
      const inbox = await call(member, '/api/inbox?kind=system');
      assert.equal((list.notifications as Notice[]).filter((row) => row.id === storedId).length, 1, 'once in the list');
      assert.equal((inbox.items as Array<{ id: string }>).filter((item) => item.id === `notif:${storedId}`).length, 1, 'once in the Inbox');
      return { unread: list.unread_count as number, inboxUnread: (await call(member, '/api/inbox?kind=system&count_only=1')).unread_count as number };
    };
    const counts = await shownOnce();

    // Delivered again, as a later redelivery would: the same id again, and nothing changes on the server.
    await deliver(retried!, 3);
    await waitFor(() => liveOf(storedId).length === 2, 'delivered again, with the same id');
    assert.deepEqual((await noticesOf(s.actionId)).map((row) => row.id), [storedId]);
    assert.deepEqual(await shownOnce(), counts, 'the counts are unchanged');
  } finally {
    await harness.close();
  }
});

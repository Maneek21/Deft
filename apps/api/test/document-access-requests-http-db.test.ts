/**
 * Requests for access to a document over HTTP (Connected Docs B3;
 * routes/document-access-requests.ts, lib/document-access-requests.ts):
 * asking, who is asked, Grant and Decline, the notices and Inbox items they
 * make, and the audience rule (someone who can't open a document never learns
 * its title, nor whether it exists).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --config.enable-pre-post-scripts=false test test/document-access-requests-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { dequeueJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { _getScheduledJobHandlerForTest, _processDequeuedJobForTest } from '../src/workers/index.js';
import { documentRoleFor } from '../src/lib/document-access.js';
import * as accessRequestsLib from '../src/lib/document-access-requests.js';
import { accessRequestReviewers, MAX_ACCESS_REQUEST_REVIEWERS, MAX_PENDING_ACCESS_REQUESTS } from '../src/lib/document-access-requests.js';
import { shareDocument } from '../src/lib/document-shares.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { documentAccessRequestRoutes } from '../src/routes/document-access-requests.js';
import { documentRoutes } from '../src/routes/documents.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const ROUTES = [
  // As apps/api/src/index.ts mounts them: the requests before the document routes.
  { path: '/api/documents/:id/access-requests', app: documentAccessRequestRoutes },
  { path: '/api/documents', app: documentRoutes },
  { path: '/api/notifications', app: notificationRoutes },
  { path: '/api/attention', app: attentionRoutes },
  { path: '/api/inbox', app: inboxRoutes },
];
let fx: DrivesFixture | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('document-access-requests', { routes: ROUTES });
});

after(async () => {
  try {
    await fx?.teardown();
  } finally {
    await closeDb();
  }
});

async function json(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** `request` that asserts the status and returns the parsed body. */
async function call(userId: string, method: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await fx!.request(userId, method, path, body);
  const parsed = await json(res);
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(parsed)}`);
  return parsed;
}

// The round 3 hooks and the cap window, read loosely so a missing one fails only the tests that need it.
const lib: Partial<typeof accessRequestsLib> = accessRequestsLib;

/** Rejects after `ms` with `label`, for a race; `clear` stops the timer. */
function deadline(ms: number, label: string): { timedOut: Promise<never>; clear: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms); });
  return { timedOut, clear: () => clearTimeout(timer) };
}

/** The job that writes the request notices (owner review (a)): queued with the request, and with a decline. */
const NOTICE_JOB = 'document-notice';

/** Runs `fn` with the worker's own log lines kept off the test output. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error, warn } = console;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
    console.warn = warn;
  }
}

/**
 * Runs, as the worker would, every notice job of this workspace that is due
 * (ruling 17: the 202 doesn't wait for them; owner review (a): the reviewers
 * are told only by the job). Returns how many ran.
 */
async function noticesSettled(): Promise<number> {
  return quietly(async () => {
    let ran = 0;
    for (;;) {
      const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: fx!.orgId, jobName: NOTICE_JOB });
      if (!job) return ran;
      await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
      ran++;
    }
  });
}

type NoticeJob = { id: string; status: string; data: Record<string, unknown> };

/** The notice jobs queued about the request `requestId`. */
async function noticeJobsOf(requestId: string): Promise<NoticeJob[]> {
  const { rows } = await fx!.client.query(`SELECT id, status, data FROM job_queue WHERE org_id = $1 AND name = $2 AND data->>'requestId' = $3
    ORDER BY created_at, id`, [fx!.orgId, NOTICE_JOB, requestId]);
  return rows;
}

/** The registered handler, run on a queued job's data as another delivery of that job would be. */
async function deliverAgain(job: NoticeJob): Promise<void> {
  const handler = await _getScheduledJobHandlerForTest(NOTICE_JOB);
  assert.ok(handler, 'the notice job is registered');
  await quietly(() => handler({ id: job.id, name: NOTICE_JOB, data: job.data, attempts: 2, orgId: fx!.orgId }));
}

const base = (document: string) => `/api/documents/${document}/access-requests`;
async function ask(userId: string, document: string, role?: 'view' | 'edit', status = 202): Promise<any> {
  const body = await call(userId, 'POST', base(document), role ? { role } : {}, status);
  await noticesSettled();
  return body;
}
const grant = (userId: string, document: string, requestId: string, role: string, status = 200) =>
  call(userId, 'POST', `${base(document)}/${requestId}/grant`, { role }, status);
const decline = (userId: string, document: string, requestId: string, status = 200) =>
  call(userId, 'POST', `${base(document)}/${requestId}/decline`, {}, status);

/** A person of the workspace with this name (an active human member by default). */
async function person(name: string, options: Parameters<DrivesFixture['addPerson']>[0] = {}): Promise<string> {
  const id = await fx!.addPerson(options);
  await fx!.client.query('UPDATE users SET name = $1 WHERE id = $2', [name, id]);
  return id;
}

/** A private drive with `manager` at full access (none when null), a document in it, created by `creator` (the drive's creator by default). */
async function documentOf(manager: string | null, title = 'Quarterly plan', creator?: string): Promise<{ drive: string; document: string }> {
  const drive = await fx!.insertDrive({ kind: 'private', name: `${title} drive` });
  if (manager) await fx!.addDriveMember(drive, { user: manager }, 'full');
  const document = await fx!.insertDocument({ driveId: drive, title });
  if (creator) await fx!.client.query('UPDATE documents SET created_by = $1 WHERE id = $2', [creator, document]);
  return { drive, document };
}

async function requestRows(document: string): Promise<Array<Record<string, any>>> {
  const { rows } = await fx!.client.query(`SELECT id, requester_user_id, role_requested, status, decided_by, decided_at
    FROM document_access_requests WHERE document_id = $1 ORDER BY created_at, id`, [document]);
  return rows;
}

async function onlyRequest(document: string): Promise<Record<string, any>> {
  const rows = await requestRows(document);
  assert.equal(rows.length, 1, `one request: ${JSON.stringify(rows)}`);
  return rows[0]!;
}

/** The access-request notices sent about `requestId`, by recipient. */
async function noticesOf(requestId: string): Promise<Array<Record<string, any>>> {
  const { rows } = await fx!.client.query(`SELECT id, user_id, type, title, body, link, metadata FROM notifications
    WHERE org_id = $1 AND metadata->>'access_request_id' = $2 ORDER BY user_id`, [fx!.orgId, requestId]);
  return rows;
}

/** The access-request notices sent about any request for `documentId`. */
async function noticesOfDocument(documentId: string): Promise<Array<Record<string, any>>> {
  const { rows } = await fx!.client.query(`SELECT id, user_id FROM notifications
    WHERE org_id = $1 AND type::text = 'document_access_request' AND metadata->>'document_id' = $2`, [fx!.orgId, documentId]);
  return rows;
}

const toldAbout = async (requestId: string) => (await noticesOf(requestId))
  .filter((row) => row.metadata.subtype === 'access_request').map((row) => row.user_id as string).sort();

async function itemsOf(requestId: string): Promise<Array<Record<string, any>>> {
  const { rows } = await fx!.client.query(`SELECT id, user_id, kind, lane, state, source_type, source_id, dedupe_key, resolution FROM attention_items
    WHERE org_id = $1 AND source_type = 'document_access_request' AND source_id = $2 ORDER BY user_id`, [fx!.orgId, requestId]);
  return rows;
}

async function needsYou(userId: string): Promise<Array<Record<string, any>>> {
  return (await call(userId, 'GET', '/api/attention?lane=needs_you', undefined, 200)).items as Array<Record<string, any>>;
}

async function shareRows(document: string): Promise<Array<[string, string, string]>> {
  const { rows } = await fx!.client.query('SELECT principal_type, principal_id, role FROM document_shares WHERE document_id = $1 ORDER BY principal_id',
    [document]);
  return rows.map((row) => [row.principal_type, row.principal_id, row.role]);
}

async function lockHolder(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url!, connectionTimeoutMillis: 3000 });
  await client.connect();
  return client;
}

/** Waits until at least `n` backends of this database wait on a lock. */
async function waitForLockWaiters(n: number, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows: [row] } = await fx!.client.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (row.n >= n) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${n} lock waiter(s): ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ── Asking ──────────────────────────────────────────────────────────────────

test('someone who can\'t open a document asks: 202, one pending row, and each reviewer gets one notice and one needs_you Inbox item', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const { document } = await documentOf(member, 'Board deck');
  assert.deepEqual(await ask(member2, document), { status: 'requested' });
  const request = await onlyRequest(document);
  assert.equal(request.requester_user_id, member2);
  assert.equal(request.role_requested, 'view', 'Can view by default');
  assert.equal(request.status, 'pending');
  assert.equal(request.decided_by, null);
  assert.equal(request.decided_at, null);

  const notices = await noticesOf(request.id);
  assert.deepEqual(notices.map((row) => row.user_id), [member], 'the drive manager is told, never the requester');
  const [notice] = notices;
  assert.equal(notice!.type, 'document_access_request');
  assert.equal(notice!.title, 'Request to open Board deck', 'no name stored (ruling 19): the Inbox composes it for its reader');
  assert.equal(notice!.body, 'Wants to view');
  assert.equal(notice!.link, `/d/${document}`);
  const { delivery_policy: _policy, ...metadata } = notice!.metadata;
  assert.deepEqual(metadata, {
    subtype: 'access_request', document_id: document, document_title: 'Board deck', access_request_id: request.id,
    requester_user_id: member2, role_requested: 'view', requester_is_guest: false,
  });

  const [item, ...more] = await itemsOf(request.id);
  assert.equal(more.length, 0, 'one item');
  assert.equal(item!.user_id, member);
  assert.equal(item!.kind, 'document_access_request');
  assert.equal(item!.lane, 'needs_you');
  assert.equal(item!.dedupe_key, `document_access_request:${request.id}:${member}`);
  assert.ok((await needsYou(member)).some((row) => row.id === item!.id), 'the reviewer sees it in Needs you');
  assert.ok(!(await needsYou(member2)).some((row) => row.source_id === request.id), 'the requester has no item');

  // Can edit, asked for, is said so.
  const other = await documentOf(member, 'Edit me');
  await ask(member2, other.document, 'edit');
  const edit = await onlyRequest(other.document);
  assert.equal(edit.role_requested, 'edit');
  assert.equal((await noticesOf(edit.id))[0]!.body, 'Wants to edit');
});

test('the reviewers are the creator, Can edit shares and the drive\'s Full access and Can edit members, at most 10; never the requester, a viewer, a commenter, an agent, or someone who can\'t see the requester', async (t) => {
  if (!fx) return t.skip(SKIP);
  const requester = fx.people.member2;
  const creator = await person('Zed Creator');
  const fullA = await person('Al Full');
  const fullB = await person('Bea Full');
  const editC = await person('Cy Edit');
  const shareD = await person('Di Share');
  const commenter = await person('Commenter');
  const viewer = await person('Viewer');
  const commentShare = await person('Comment Share');
  const inactive = await person('Aaa Inactive', { active: false });
  // A guest who shares no chat with the requester can't see them.
  const hiddenGuest = await person('Aab Hidden Guest', { role: 'guest' });
  const { drive, document } = await documentOf(null, 'Reviewers', creator);
  await fx.addDriveMember(drive, { user: creator }, 'edit');
  await fx.addDriveMember(drive, { user: fullB }, 'full');
  await fx.addDriveMember(drive, { user: fullA }, 'full');
  await fx.addDriveMember(drive, { user: editC }, 'edit');
  await fx.addDriveMember(drive, { user: commenter }, 'comment');
  await fx.addDriveMember(drive, { user: viewer }, 'view');
  await fx.addDriveMember(drive, { user: fx.people.agentUser }, 'edit');
  await fx.addDriveMember(drive, { user: inactive }, 'full');
  await fx.share(document, { user: shareD }, 'edit');
  await fx.share(document, { user: commentShare }, 'comment');
  await fx.share(document, { user: hiddenGuest }, 'edit');
  const extras: string[] = [];
  for (let at = 1; at <= 8; at += 1) {
    const id = await person(`Ed ${String(at).padStart(2, '0')}`);
    await fx.addDriveMember(drive, { user: id }, 'edit');
    extras.push(id);
  }

  // The creator first, then Full access, then Can edit, each by name; at most 10.
  const expected = [creator, fullA, fullB, editC, shareD, ...extras].slice(0, MAX_ACCESS_REQUEST_REVIEWERS);
  assert.equal(MAX_ACCESS_REQUEST_REVIEWERS, 10);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, requester), expected);

  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  assert.deepEqual(await toldAbout(request.id), [...expected].sort(), 'exactly the reviewers are told');
  for (const never of [requester, commenter, viewer, commentShare, fx.people.agentUser, inactive, hiddenGuest]) {
    assert.ok(!(await toldAbout(request.id)).includes(never), `${never} is never asked`);
  }

  // A creator who can't edit the document now isn't asked.
  const { document: orphan } = await documentOf(fx.people.member, 'Creator left the drive', fx.people.owner);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, orphan, requester), [fx.people.member], 'the owner created it but isn\'t in the private drive');
});

test('with none of those able to edit, everyone who can edit through a linked chat is asked; with none of them either, the workspace\'s owners and admins who can edit are asked', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, admin, member, member2, guest } = fx.people;
  // A private drive reached only through the team chat (member, member2, guest, agentUser). The requester shares no chat with
  // the guest, so the guest can't see them and isn't asked; the agent never is. The owner created it but can't open it.
  const requester = await person('Chatless requester');
  const { drive, document } = await documentOf(null, 'Through a chat', owner);
  await fx.addDriveMember(drive, { space: fx.spaces.team }, 'edit');
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, requester), [member, member2]);
  await ask(requester, document);
  assert.deepEqual(await toldAbout((await onlyRequest(document)).id), [member, member2].sort());
  assert.ok(!(await toldAbout((await onlyRequest(document)).id)).includes(guest));

  // An open drive whose members can only view: nobody is named and no grant gives edit, so the owners and admins are asked.
  // The guest can't open an open drive, so they may ask. Its creator (member) can only view.
  const open = await fx.insertDrive({ kind: 'open', defaultRole: 'view', name: 'Read-only open drive' });
  const openDocument = await fx.insertDocument({ driveId: open, title: 'Handbook' });
  await fx.client.query('UPDATE documents SET created_by = $1 WHERE id = $2', [member, openDocument]);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, openDocument, guest), [admin, owner]);
  await ask(guest, openDocument, 'edit');
  const request = await onlyRequest(openDocument);
  assert.deepEqual(await toldAbout(request.id), [admin, owner].sort());
  const [notice] = (await noticesOf(request.id)).filter((row) => row.user_id === owner);
  assert.equal(notice!.title, 'Request to open Handbook');
  assert.equal(notice!.metadata.requester_is_guest, true);
});

test('with nobody able to edit, the request is stored, the requester gets the same 202, nobody is told, and GET lists it to the next person who gains edit', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member, member2 } = fx.people;
  const { drive, document } = await documentOf(null, 'Nobody edits', owner);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, member2), []);
  assert.deepEqual(await ask(member2, document, 'edit'), { status: 'requested' });
  const request = await onlyRequest(document);
  assert.equal(request.status, 'pending');
  assert.deepEqual(await noticesOf(request.id), [], 'nobody is told now');
  assert.deepEqual(await itemsOf(request.id), []);

  await fx.addDriveMember(drive, { user: member }, 'full');
  const listed = await call(member, 'GET', base(document), undefined, 200);
  assert.equal(listed.requests.length, 1);
  assert.equal(listed.requests[0].id, request.id);
  assert.deepEqual(listed.requests[0].requester, { id: member2, name: 'member2' });
  assert.equal(listed.requests[0].role_requested, 'edit');
  assert.ok(listed.requests[0].created_at);
});

test('GET /api/documents/:id/access-requests is 403 below edit and 404 for someone who can\'t open the document; it names the requester only where the reader can see them', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2, outsider } = fx.people;
  const requester = await person('Seen by members only');
  // A guest editor who shares no chat with the requester can't see them.
  const guestEditor = await person('Guest editor', { role: 'guest' });
  const commenter = await person('Commenter reader');
  const { drive, document } = await documentOf(member, 'Listed');
  await fx.addDriveMember(drive, { user: member2 }, 'view');
  await fx.addDriveMember(drive, { user: commenter }, 'comment');
  await fx.share(document, { user: guestEditor }, 'edit');
  await ask(requester, document);
  const request = await onlyRequest(document);

  const forbidden = await call(member2, 'GET', base(document), undefined, 403);
  assert.equal(forbidden.code, 'FORBIDDEN_ROLE');
  await call(commenter, 'GET', base(document), undefined, 403);
  const hidden = await call(fx.people.guest, 'GET', base(document), undefined, 404);
  assert.equal(hidden.code, 'NOT_FOUND');
  await call(outsider, 'GET', base(document), undefined, 404);

  const byMember = await call(member, 'GET', base(document), undefined, 200);
  assert.deepEqual(byMember.requests.map((row: any) => [row.id, row.requester]), [[request.id, { id: requester, name: 'Seen by members only' }]]);
  const byGuest = await call(guestEditor, 'GET', base(document), undefined, 200);
  assert.deepEqual(byGuest.requests.map((row: any) => [row.id, row.requester]), [[request.id, null]], 'a person the guest can\'t see is hidden whole');
  assert.ok(!JSON.stringify(byGuest).includes(requester), 'not even the id');
});

test('a missing, deleted or other workspace\'s document also gets 202 and stores nothing; the answers can\'t be told apart', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, outsider } = fx.people;
  // A requester of their own, so "nothing else" counts this test's requests only.
  const requester = await person('Asks into nothing');
  const real = await documentOf(member, 'Real one');
  const deleted = await fx.insertDocument({ driveId: real.drive, title: 'Gone', deleted: true });
  const otherDrive = randomUUID();
  const otherDocument = randomUUID();
  await fx.client.query(`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES ($1, $2, 'Elsewhere', 'private', $3)`,
    [otherDrive, fx.otherOrgId, outsider]);
  await fx.client.query(`INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, size_bytes, created_by)
    VALUES ($1, $2, $3, 'Other workspace', '{"type":"doc","content":[]}'::jsonb, '', 0, $4)`, [otherDocument, fx.otherOrgId, otherDrive, outsider]);
  try {
    const answers: string[] = [];
    for (const id of [real.document, randomUUID(), deleted, otherDocument]) {
      const res = await fx.request(requester, 'POST', base(id), { role: 'view' });
      answers.push(`${res.status} ${res.headers.get('content-type')} ${await res.text()}`);
    }
    await noticesSettled();
    assert.equal(new Set(answers).size, 1, `the same answer every time: ${JSON.stringify(answers)}`);
    assert.match(answers[0]!, /^202 /);
    assert.equal((await requestRows(real.document)).length, 1);
    assert.deepEqual(await requestRows(deleted), []);
    assert.deepEqual(await requestRows(otherDocument), []);
    const { rows: [count] } = await fx.client.query('SELECT count(*)::int AS n FROM document_access_requests WHERE requester_user_id = $1 AND document_id <> $2',
      [requester, real.document]);
    assert.equal(count.n, 0, 'nothing else is stored for the requester');
  } finally {
    await fx.client.query('DELETE FROM document_access_requests WHERE document_id = $1', [otherDocument]);
    await fx.client.query('DELETE FROM documents WHERE id = $1', [otherDocument]);
    await fx.client.query('DELETE FROM drives WHERE id = $1', [otherDrive]);
  }
});

test('someone who can open it gets 409 ALREADY_HAS_ACCESS; someone who can\'t hold access gets 403 CANNOT_HOLD_ACCESS', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const { drive, document } = await documentOf(member, 'Open to them');
  await fx.addDriveMember(drive, { user: member2 }, 'view');
  const has = await ask(member2, document, 'edit', 409);
  assert.equal(has.code, 'ALREADY_HAS_ACCESS');
  assert.deepEqual(await requestRows(document), []);

  // An inactive member (left the workspace) can't hold access, whatever the document: asked before it is looked up.
  const left = await person('Left already', { active: false });
  for (const id of [document, randomUUID()]) {
    const refused = await ask(left, id, 'view', 403);
    assert.equal(refused.code, 'CANNOT_HOLD_ACCESS');
  }
  assert.deepEqual(await requestRows(document), []);

  const invalid = await call(member2, 'POST', base(document), { role: 'full' }, 400);
  assert.equal(invalid.code, 'VALIDATION_ERROR');
});

test('asking again while pending tells no one again; within 24 hours of a decline nothing is stored; the 21st pending request gets the same 202 and stores nothing', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Persistent asker');
  const { document } = await documentOf(member, 'Asked twice');
  await ask(requester, document, 'view');
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  assert.equal(request.role_requested, 'view', 'the first request, with its role, stands');
  assert.deepEqual(await toldAbout(request.id), [member], 'told once');
  assert.equal((await noticesOf(request.id)).length, 1);

  await decline(member, document, request.id);
  assert.deepEqual(await ask(requester, document, 'view'), { status: 'requested' });
  assert.equal((await requestRows(document)).length, 1, 'nothing new within 24 hours of the decline');
  // A day later, a new request is a new row.
  await fx.client.query("UPDATE document_access_requests SET decided_at = now() - interval '25 hours' WHERE id = $1", [request.id]);
  await ask(requester, document, 'view');
  const rows = await requestRows(document);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.status, 'pending');

  // 20 pending at once is the most; this one is the 20th (the request above is pending), then the 21st is refused.
  assert.equal(MAX_PENDING_ACCESS_REQUESTS, 20);
  const { drive: many } = await documentOf(member, 'Many');
  const documents: string[] = [];
  for (let at = 0; at < MAX_PENDING_ACCESS_REQUESTS; at += 1) documents.push(await fx.insertDocument({ driveId: many, title: `Many ${at}` }));
  for (const id of documents.slice(0, MAX_PENDING_ACCESS_REQUESTS - 1)) await ask(requester, id);
  const { rows: [pending] } = await fx.client.query("SELECT count(*)::int AS n FROM document_access_requests WHERE requester_user_id = $1 AND status = 'pending'", [requester]);
  assert.equal(pending.n, MAX_PENDING_ACCESS_REQUESTS);
  // Ruling 12: at the cap the answer is the same 202, and nothing is stored, for every id.
  const last = documents[MAX_PENDING_ACCESS_REQUESTS - 1]!;
  assert.deepEqual(await ask(requester, last, 'view'), { status: 'requested' });
  assert.deepEqual(await requestRows(last), [], 'nothing stored past the cap');
  assert.deepEqual(await noticesOfDocument(last), [], 'and nobody told');
  assert.deepEqual(await ask(requester, randomUUID(), 'view'), { status: 'requested' });
  const { rows: [still] } = await fx.client.query("SELECT count(*)::int AS n FROM document_access_requests WHERE requester_user_id = $1 AND status = 'pending'", [requester]);
  assert.equal(still.n, MAX_PENDING_ACCESS_REQUESTS);
  // Ruling 12a: at the cap, a document the caller can open still gets 409 ALREADY_HAS_ACCESS.
  const { drive: theirs, document: openable } = await documentOf(member, 'Theirs at the cap');
  await fx.addDriveMember(theirs, { user: requester }, 'view');
  assert.equal((await ask(requester, openable, 'view', 409)).code, 'ALREADY_HAS_ACCESS');
});

test('at 19 pending, asking for an unknown id or for a real document leaves the requester unable to tell which: every later answer and everything they can read is the same (ruling 12)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  /**
   * One run: 19 pending, then `probe` (an unknown id, or a real document they can't open), then a document they can
   * open (ruling 12a: 409 ALREADY_HAS_ACCESS whatever the count), then a further real document.
   */
  const run = async (label: string, probeIsReal: boolean) => {
    const requester = await person(`Prober ${label}`);
    const { drive } = await documentOf(member, `Probe drive ${label}`);
    for (let at = 0; at < MAX_PENDING_ACCESS_REQUESTS - 1; at += 1) await ask(requester, await fx!.insertDocument({ driveId: drive, title: `Probe ${label} ${at}` }));
    const probe = probeIsReal ? await fx!.insertDocument({ driveId: drive, title: `Probe ${label} real` }) : randomUUID();
    const further = await fx!.insertDocument({ driveId: drive, title: `Probe ${label} further` });
    const mine = await documentOf(member, 'Openable');
    await fx!.addDriveMember(mine.drive, { user: requester }, 'view');
    const replace = (text: string) => text.split(requester).join('<requester>').split(probe).join('<probe>').split(further).join('<further>')
      .split(mine.document).join('<openable>');
    const answers: string[] = [];
    for (const id of [probe, mine.document, further, randomUUID(), further]) {
      const res = await fx!.request(requester, 'POST', base(id), { role: 'view' });
      answers.push(`${res.status} ${res.headers.get('content-type')} ${await res.text()}`);
    }
    await noticesSettled();
    // Everything the requester can read afterwards, with their own ids masked.
    const read = async (method: string, path: string, body?: unknown) => {
      const res = await fx!.request(requester, method, path, body);
      const parsed = await json(res);
      if (parsed && typeof parsed === 'object') delete (parsed as Record<string, unknown>).session_scope;
      return `${res.status} ${replace(JSON.stringify(parsed))}`;
    };
    return {
      answers,
      notifications: await read('GET', '/api/notifications'),
      inbox: await read('GET', '/api/inbox'),
      needsYou: await read('GET', '/api/attention?lane=needs_you'),
      updates: await read('GET', '/api/attention?lane=updates'),
      cards: await read('POST', '/api/documents/cards', { ids: [probe, further] }),
    };
  };
  const unknown = await run('unknown', false);
  const real = await run('real', true);
  assert.deepEqual(unknown.answers.map((answer) => answer.slice(0, 3)), ['202', '409', '202', '202', '202'],
    `202, but 409 for the openable document: ${JSON.stringify(unknown.answers)}`);
  assert.match(unknown.answers[1]!, /ALREADY_HAS_ACCESS/);
  assert.deepEqual(real, unknown, 'the two runs read the same');
});

/** `requester`'s pending requests, all made `daysAgo` days ago (null: every one of them). */
async function agePending(requester: string, daysAgo: number, ids?: string[]): Promise<void> {
  await fx!.client.query(`UPDATE document_access_requests SET created_at = now() - make_interval(days => $2)
    WHERE requester_user_id = $1 AND status = 'pending' AND ($3::text[] IS NULL OR id::text = ANY($3::text[]))`, [requester, daysAgo, ids ?? null]);
}

/** `count` real documents `requester` asks for, in a drive `member` manages; their request ids, oldest first. */
async function pendingFor(requester: string, label: string, count: number): Promise<string[]> {
  const { drive } = await documentOf(fx!.people.member, `${label} drive`);
  for (let at = 0; at < count; at += 1) await ask(requester, await fx!.insertDocument({ driveId: drive, title: `${label} ${at}` }));
  const { rows } = await fx!.client.query("SELECT id FROM document_access_requests WHERE requester_user_id = $1 AND status = 'pending' ORDER BY created_at, id",
    [requester]);
  assert.equal(rows.length, count);
  return rows.map((row) => row.id as string);
}

test('the cap counts pending requests younger than 30 days: 20 older ones don\'t block a new request, which is stored and its reviewers told (ruling 18)', async (t) => {
  if (!fx) return t.skip(SKIP);
  assert.equal(lib.ACCESS_REQUEST_CAP_WINDOW_DAYS, 30);
  const requester = await person('Stale asker');
  await pendingFor(requester, 'Stale', MAX_PENDING_ACCESS_REQUESTS);
  await agePending(requester, 31);
  const { document } = await documentOf(fx.people.member, 'After the stale ones');
  assert.deepEqual(await ask(requester, document), { status: 'requested' });
  const request = await onlyRequest(document);
  assert.deepEqual(await toldAbout(request.id), [fx.people.member], 'its reviewer is told');
});

test('the cap window\'s boundary: a pending request 31 days old doesn\'t count, one 29 days old does (ruling 18 a)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  for (const [daysAgo, stored] of [[31, true], [29, false]] as const) {
    const requester = await person(`Boundary asker ${daysAgo}`);
    const [oldest] = await pendingFor(requester, `Boundary ${daysAgo}`, MAX_PENDING_ACCESS_REQUESTS);
    // 19 recent, and one `daysAgo` days old.
    await agePending(requester, daysAgo, [oldest!]);
    const { document } = await documentOf(member, `Past the boundary ${daysAgo}`);
    assert.deepEqual(await ask(requester, document), { status: 'requested' });
    if (stored) {
      const request = await onlyRequest(document);
      assert.deepEqual(await toldAbout(request.id), [member], `${daysAgo} days: stored and its reviewer told`);
    } else {
      assert.deepEqual(await requestRows(document), [], `${daysAgo} days: still at the cap, nothing stored`);
      assert.deepEqual(await noticesOfDocument(document), []);
    }
  }
});

test('either side of the cap window the answers are the same: 202, then 409 ALREADY_HAS_ACCESS; only the store differs (ruling 18 b)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  /** 20 pending, the oldest made `oldestDaysAgo` days ago; then a further real document, then one they can open. */
  const run = async (label: string, oldestDaysAgo: number | null) => {
    const requester = await person(`Window asker ${label}`);
    const [oldest] = await pendingFor(requester, `Window ${label}`, MAX_PENDING_ACCESS_REQUESTS);
    if (oldestDaysAgo !== null) await agePending(requester, oldestDaysAgo, [oldest!]);
    const { document: further } = await documentOf(member, `Window further ${label}`);
    const { drive: theirs, document: openable } = await documentOf(member, `Window openable ${label}`);
    await fx!.addDriveMember(theirs, { user: requester }, 'view');
    const answers: string[] = [];
    for (const id of [further, openable]) {
      const res = await fx!.request(requester, 'POST', base(id), { role: 'view' });
      answers.push(`${res.status} ${await res.text()}`);
    }
    await noticesSettled();
    return { answers, stored: (await requestRows(further)).length };
  };
  const recent = await run('recent', null);
  const across = await run('across', 31);
  assert.equal(recent.answers[0], `202 ${JSON.stringify({ status: 'requested' })}`);
  assert.match(recent.answers[1]!, /^409 /);
  assert.match(recent.answers[1]!, /ALREADY_HAS_ACCESS/);
  assert.deepEqual(across.answers, recent.answers, 'the same status and body either side of the window');
  assert.equal(recent.stored, 0, '20 recent: nothing stored');
  assert.equal(across.stored, 1, '19 recent and one 31 days old: stored');
});

test('the 202 doesn\'t wait for the reviewers to be told: the request is answered and stored, and the notices come only from its queued job (ruling 17; owner review (a))', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Answered first');
  const { document } = await documentOf(member, 'Answered before telling');
  const limit = deadline(5_000, 'the 202 before anyone is told');
  try {
    const res = await Promise.race([fx.request(requester, 'POST', base(document), { role: 'view' }), limit.timedOut]);
    assert.equal(res.status, 202);
    assert.deepEqual(await json(res), { status: 'requested' });
  } finally {
    limit.clear();
  }
  const requestId = (await onlyRequest(document)).id as string;
  assert.deepEqual(await noticesOf(requestId), [], 'nobody is told by the request itself');
  const [job, ...more] = await noticeJobsOf(requestId);
  assert.ok(job, 'the request queued its notice job in its own transaction');
  assert.equal(more.length, 0);
  assert.equal(job.status, 'pending');
  for (const secret of ['Answered before telling', 'Answered first']) assert.ok(!JSON.stringify(job.data).includes(secret), `the job carries ids only (${secret})`);
  assert.ok(await noticesSettled() >= 1);
  assert.deepEqual(await toldAbout(requestId), [member], 'told by the job');
});

test('owner review (a): the request job run twice, or twice at once, tells each reviewer once; a request decided before it runs tells nobody', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const second = await person('Twice reviewer');
  const requester = await person('Twice asker');
  const { drive, document } = await documentOf(member, 'Told once');
  await fx.addDriveMember(drive, { user: second }, 'edit');
  await call(requester, 'POST', base(document), { role: 'edit' }, 202);
  const request = await onlyRequest(document);
  const [job] = await noticeJobsOf(request.id);
  assert.ok(job, 'queued');
  await noticesSettled();
  await deliverAgain(job);
  await Promise.all([deliverAgain(job), deliverAgain(job)]);
  assert.deepEqual(await toldAbout(request.id), [member, second].sort(), 'each reviewer once');
  assert.equal((await itemsOf(request.id)).length, 2, 'one item each');

  // Decided before the job runs: the job tells no reviewer.
  const late = await documentOf(member, 'Decided first');
  await call(requester, 'POST', base(late.document), { role: 'view' }, 202);
  const decided = await onlyRequest(late.document);
  assert.deepEqual(await decline(member, late.document, decided.id), { status: 'declined' });
  await noticesSettled();
  assert.deepEqual(await toldAbout(decided.id), [], 'no reviewer notice for a closed request');
  assert.deepEqual((await itemsOf(decided.id)).filter((item) => item.state !== 'resolved'), [], 'no open item');
});

test('a reviewer\'s stored notice doesn\'t name the requester (ruling 19)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const requester = await person('Quentin Distinctname');
  const { document } = await documentOf(fx.people.member, 'Nameless notice');
  await ask(requester, document, 'edit');
  const [notice, ...more] = await noticesOf((await onlyRequest(document)).id);
  assert.equal(more.length, 0);
  assert.equal(notice!.title, 'Request to open Nameless notice');
  assert.equal(notice!.body, 'Wants to edit');
  for (const part of ['Quentin', 'Distinctname']) {
    assert.ok(!`${notice!.title} ${notice!.body}`.includes(part), `the stored title and body never name the requester (${part})`);
  }
});

// ── Grant and Decline ───────────────────────────────────────────────────────

test('Grant at Can view or Can edit shares this page only, closes the request, sends document_shared, and clears every reviewer\'s item', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  for (const role of ['view', 'edit'] as const) {
    const requester = await person(`Granted ${role}`);
    const second = await person(`Second reviewer ${role}`);
    const { drive, document } = await documentOf(member, `Grant ${role}`);
    await fx.addDriveMember(drive, { user: second }, 'edit');
    const subpage = await fx.insertDocument({ driveId: drive, parentDocumentId: document, title: `Sub-page ${role}` });
    await ask(requester, document, 'edit');
    const request = await onlyRequest(document);
    assert.deepEqual(await toldAbout(request.id), [member, second].sort());
    assert.equal((await itemsOf(request.id)).length, 2);

    assert.deepEqual(await grant(member, document, request.id, role), { status: 'granted' });
    assert.deepEqual(await shareRows(document), [['user', requester, role]]);
    assert.deepEqual(await shareRows(subpage), [], 'this page only');
    const closed = await onlyRequest(document);
    assert.equal(closed.status, 'granted');
    assert.equal(closed.decided_by, member);
    assert.ok(closed.decided_at);
    const { rows: shared } = await fx.client.query(`SELECT type, metadata FROM notifications WHERE user_id = $1 AND metadata->>'document_id' = $2`,
      [requester, document]);
    assert.deepEqual(shared.map((row) => [row.type, row.metadata.subtype]), [['document_shared', 'document_share']], 'the requester hears through the share');
    const items = await itemsOf(request.id);
    assert.deepEqual(items.map((item) => [item.state, item.resolution]), [['resolved', 'granted'], ['resolved', 'granted']]);
    assert.ok(!(await needsYou(second)).some((row) => row.source_id === request.id), 'cleared for every reviewer');
  }
});

test('Grant at Full access gets 400 ROLE_TOO_HIGH; a reviewer at Can view or Can comment gets 403, someone who can\'t open it 404, and nothing changes', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2, guest } = fx.people;
  const commenter = await person('Grant commenter');
  const departed = await person('Departed editor');
  const requester = await person('Waiting');
  const { drive, document } = await documentOf(member, 'Refused grants');
  await fx.addDriveMember(drive, { user: member2 }, 'view');
  await fx.addDriveMember(drive, { user: commenter }, 'comment');
  await fx.addDriveMember(drive, { user: departed }, 'full');
  await ask(requester, document);
  const request = await onlyRequest(document);

  assert.equal((await grant(member, document, request.id, 'full', 400)).code, 'ROLE_TOO_HIGH');
  assert.equal((await grant(member, document, request.id, 'comment', 400)).code, 'VALIDATION_ERROR');
  for (const reviewer of [member2, commenter]) {
    assert.equal((await grant(reviewer, document, request.id, 'view', 403)).code, 'FORBIDDEN_ROLE');
    assert.equal((await decline(reviewer, document, request.id, 403)).code, 'FORBIDDEN_ROLE');
  }
  assert.equal((await grant(guest, document, request.id, 'view', 404)).code, 'NOT_FOUND');
  assert.equal((await decline(guest, document, request.id, 404)).code, 'NOT_FOUND');
  // A decider must be able to edit now: one who left the workspace can't open it any more.
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, departed]);
  assert.equal((await grant(departed, document, request.id, 'edit', 404)).code, 'NOT_FOUND');
  assert.equal((await decline(departed, document, request.id, 404)).code, 'NOT_FOUND');
  // A request that isn't this document's is 404.
  const { document: elsewhere } = await documentOf(member, 'Not this one');
  assert.equal((await grant(member, elsewhere, request.id, 'view', 404)).code, 'NOT_FOUND');
  assert.equal((await decline(member, elsewhere, request.id, 404)).code, 'NOT_FOUND');
  assert.equal((await grant(member, document, randomUUID(), 'view', 404)).code, 'NOT_FOUND');

  const unchanged = await onlyRequest(document);
  assert.equal(unchanged.status, 'pending');
  assert.equal(unchanged.decided_by, null);
  assert.deepEqual(await shareRows(document), []);
});

test('a decided request gets 409 ALREADY_DECIDED; a grant and a decline at once leave one decision, and a share only if the grant won', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const second = await person('Racing reviewer');
  const requester = await person('Raced requester');
  const { drive, document } = await documentOf(member, 'Decided');
  await fx.addDriveMember(drive, { user: second }, 'full');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await decline(member, document, request.id);
  assert.equal((await grant(second, document, request.id, 'view', 409)).code, 'ALREADY_DECIDED');
  assert.equal((await decline(second, document, request.id, 409)).code, 'ALREADY_DECIDED');
  assert.deepEqual(await shareRows(document), []);

  for (let round = 0; round < 3; round += 1) {
    const racer = await person(`Racer ${round}`);
    const { drive: raceDrive, document: raced } = await documentOf(member, `Race ${round}`);
    await fx.addDriveMember(raceDrive, { user: second }, 'full');
    await ask(racer, raced);
    const pending = await onlyRequest(raced);
    // Hold the request row so both decisions queue behind it, then let them go together.
    const holder = await lockHolder();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM document_access_requests WHERE id = $1 FOR UPDATE', [pending.id]);
      const racing = Promise.all([
        fx.request(member, 'POST', `${base(raced)}/${pending.id}/grant`, { role: 'edit' }),
        fx.request(second, 'POST', `${base(raced)}/${pending.id}/decline`, {}),
      ]);
      await waitForLockWaiters(2, `round ${round}`);
      await holder.query('COMMIT');
      const [granted, declined] = await racing;
      const statuses = [granted.status, declined.status].sort();
      assert.deepEqual(statuses, [200, 409], `one decision: grant ${granted.status}, decline ${declined.status}`);
      const decided = await onlyRequest(raced);
      if (granted.status === 200) {
        assert.equal(decided.status, 'granted');
        assert.deepEqual(await shareRows(raced), [['user', racer, 'edit']]);
        assert.equal((await json(declined)).code, 'ALREADY_DECIDED');
      } else {
        assert.equal(decided.status, 'declined');
        assert.deepEqual(await shareRows(raced), [], 'the grant rolled its share back');
        assert.equal((await json(granted)).code, 'ALREADY_DECIDED');
      }
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  }
});

test('shareDocument\'s inTransaction runs after the share is written, and a throw there rolls the share back', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const { document } = await documentOf(member, 'Rolled back');
  let sawShare = false;
  await assert.rejects(shareDocument({
    orgId: fx.orgId, userId: member, documentId: document, principalType: 'user', principalId: member2, role: 'view', includeSubpages: false,
    inTransaction: async (tx) => {
      const result = await tx.execute(sql`SELECT count(*)::int AS n FROM document_shares
        WHERE document_id = ${document} AND principal_id = ${member2}`);
      sawShare = (result.rows[0] as { n: number }).n === 1;
      throw new Error('decision refused');
    },
  }), /decision refused/);
  assert.equal(sawShare, true, 'the share was written before it ran');
  assert.deepEqual(await shareRows(document), [], 'and rolled back');
  const { rows } = await fx.client.query('SELECT 1 FROM notifications WHERE user_id = $1 AND metadata->>\'document_id\' = $2', [member2, document]);
  assert.equal(rows.length, 0, 'nobody is told of a share that never committed');
});

test('a requester who left: Grant gets 409 REQUESTER_GONE, the request closes as declined with no decider, no share is made and nobody is told', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Leaves soon');
  const { document } = await documentOf(member, 'Left behind');
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, requester]);
  assert.equal((await grant(member, document, request.id, 'edit', 409)).code, 'REQUESTER_GONE');
  const closed = await onlyRequest(document);
  assert.equal(closed.status, 'declined');
  assert.equal(closed.decided_by, null, 'closed without naming a decider');
  assert.ok(closed.decided_at);
  assert.deepEqual(await shareRows(document), []);
  const { rows } = await fx.client.query('SELECT id FROM notifications WHERE user_id = $1', [requester]);
  assert.equal(rows.length, 0, 'the requester is not told');
  assert.deepEqual((await itemsOf(request.id)).map((item) => item.state), ['resolved'], 'the reviewer\'s item is cleared');
  assert.equal((await grant(member, document, request.id, 'edit', 409)).code, 'ALREADY_DECIDED');
});

test('a requester who left, and a decider who loses edit while waiting on the request: nothing closes, and the decider is refused (I2)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const decider = await person('Demoted while waiting');
  const requester = await person('Left while asked');
  const { drive, document } = await documentOf(member, 'Closing under a lock');
  await fx.addDriveMember(drive, { user: decider }, 'full');
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, requester]);

  // Hold the request row; the decider's Grant passes its first check, then waits on the row. Meanwhile they lose edit.
  const holder = await lockHolder();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM document_access_requests WHERE id = $1 FOR UPDATE', [request.id]);
    const granting = fx.request(decider, 'POST', `${base(document)}/${request.id}/grant`, { role: 'edit' });
    await waitForLockWaiters(1, 'the grant waits on the request');
    await holder.query("UPDATE drive_members SET role = 'view', updated_at = now() WHERE drive_id = $1 AND principal_type = 'user' AND principal_id = $2",
      [drive, decider]);
    await holder.query('COMMIT');
    const res = await granting;
    const body = await json(res);
    assert.equal(res.status, 403, `the decider is refused: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'FORBIDDEN_ROLE');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
  const still = await onlyRequest(document);
  assert.equal(still.status, 'pending', 'nothing closed');
  assert.equal(still.decided_at, null);
  assert.equal(still.decided_by, null);
  assert.deepEqual((await itemsOf(request.id)).map((item) => item.state).filter((state) => state === 'resolved'), [], 'no item cleared');
  // Someone who can still edit closes it.
  assert.equal((await grant(member, document, request.id, 'edit', 409)).code, 'REQUESTER_GONE');
});

test('through a grant, Full access comes before Can edit, then by name, past the cap of 10: no full-access reviewer is dropped for an editor (I3 b)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const requester = await person('Asks the chats');
  const { drive, document } = await documentOf(null, 'Mixed chat grants', fx.people.owner);
  /** A chat of `names`, a member of the drive at `role`. */
  const chat = async (role: 'full' | 'edit', names: string[]) => {
    const space = randomUUID();
    await fx!.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
      [space, fx!.orgId, `chat-${space}`, fx!.people.owner]);
    const ids: string[] = [];
    for (const name of names) {
      const id = await person(name);
      await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, id]);
      ids.push(id);
    }
    await fx!.addDriveMember(drive, { space }, role);
    return ids;
  };
  // Editors whose names sort first, and more full-access reviewers than editors' places would leave.
  const editors = await chat('edit', ['Aa Editor 1', 'Aa Editor 2', 'Aa Editor 3', 'Aa Editor 4', 'Aa Editor 5', 'Aa Editor 6']);
  const full = await chat('full', ['Zz Full 1', 'Zz Full 2', 'Zz Full 3', 'Zz Full 4', 'Zz Full 5', 'Zz Full 6']);
  const expected = [...full, ...editors].slice(0, MAX_ACCESS_REQUEST_REVIEWERS);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, requester), expected);
  await ask(requester, document);
  assert.deepEqual(await toldAbout((await onlyRequest(document)).id), [...expected].sort());
});

test('reviewers rank by their effective role: an admin with Full access on an open drive, reached through a Can edit chat with ten editors whose names sort first, is asked (ruling 14a)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { admin, guest } = fx.people;
  // A guest can't open an open drive, so they may ask; the creator (a guest too) can't edit it, and nobody is named.
  const requester = await person('Asks an open drive', { role: 'guest' });
  const open = await fx.insertDrive({ kind: 'open', defaultRole: 'view', name: 'Open drive with an edit chat' });
  const document = await fx.insertDocument({ driveId: open, title: 'Reached by a chat' });
  await fx.client.query('UPDATE documents SET created_by = $1 WHERE id = $2', [guest, document]);
  const space = randomUUID();
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
    [space, fx.orgId, `chat-${space}`, fx.people.owner]);
  const editors: string[] = [];
  for (let at = 1; at <= 10; at += 1) editors.push(await person(`Aa Chat editor ${String(at).padStart(2, '0')}`));
  for (const id of [...editors, admin]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, id]);
  }
  await fx.addDriveMember(open, { space }, 'edit');
  // The admin's grant here is Can edit, but their access is Full: they come first.
  const expected = [admin, ...editors].slice(0, MAX_ACCESS_REQUEST_REVIEWERS);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, requester), expected);
  await ask(requester, document);
  assert.ok((await toldAbout((await onlyRequest(document)).id)).includes(admin), 'the admin is told');
});

test('an open drive whose members edit by its default role: with no explicit grant and a creator who can\'t edit, the owners and admins are asked, and no member is named or told (ruling 13)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, admin, member, member2, guest } = fx.people;
  // A guest can't open an open drive, so they may ask; the creator (a guest too) can't edit it.
  const requester = await person('Open drive guest', { role: 'guest' });
  const open = await fx.insertDrive({ kind: 'open', defaultRole: 'edit', name: 'Edit-by-default drive' });
  const document = await fx.insertDocument({ driveId: open, title: 'Everyone edits' });
  await fx.client.query('UPDATE documents SET created_by = $1 WHERE id = $2', [guest, document]);
  assert.deepEqual(await accessRequestReviewers(fx.orgId, document, requester), [admin, owner]);
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  const told = await toldAbout(request.id);
  assert.deepEqual(told, [admin, owner].sort());
  for (const editor of [member, member2]) assert.ok(!told.includes(editor), 'a member who edits only by the default role is not told');
  const { rows } = await fx.client.query("SELECT count(*)::int AS n FROM notifications WHERE metadata->>'access_request_id' = $1 AND user_id = ANY($2::text[])",
    [request.id, [member, member2]]);
  assert.equal(rows[0].n, 0);
});

test('a requester who already holds a direct share is granted with no new share', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Shared meanwhile');
  const { document } = await documentOf(member, 'Shared meanwhile');
  await ask(requester, document);
  const request = await onlyRequest(document);
  // Shared while the request waited (directly, as another editor might).
  await fx.share(document, { user: requester }, 'view');
  assert.deepEqual(await grant(member, document, request.id, 'edit'), { status: 'granted' });
  assert.deepEqual(await shareRows(document), [['user', requester, 'view']], 'no new share');
  assert.equal((await onlyRequest(document)).status, 'granted');
});

test('Decline closes the request, clears the items, and tells the requester without the title, the document id or the reviewer\'s name', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Declined asker');
  const second = await person('Other reviewer');
  const { drive, document } = await documentOf(member, 'Secret Merger Plan');
  await fx.addDriveMember(drive, { user: second }, 'edit');
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  assert.deepEqual(await decline(second, document, request.id), { status: 'declined' });
  const closed = await onlyRequest(document);
  assert.equal(closed.status, 'declined');
  assert.equal(closed.decided_by, second);
  assert.ok(closed.decided_at);
  assert.deepEqual(await shareRows(document), []);
  assert.deepEqual((await itemsOf(request.id)).map((item) => [item.state, item.resolution]), [['resolved', 'declined'], ['resolved', 'declined']]);

  const { rows: told } = await fx.client.query('SELECT id, type, title, body, link, metadata FROM notifications WHERE user_id = $1', [requester]);
  assert.equal(told.length, 1, 'one notice');
  const [notice] = told;
  assert.equal(notice.type, 'document_access_request');
  assert.equal(notice.title, 'Your request for access was declined');
  assert.equal(notice.body, 'Ask the person who posted it if you still need it.');
  assert.equal(notice.link, null);
  const { delivery_policy: _policy, ...metadata } = notice.metadata;
  assert.deepEqual(metadata, { subtype: 'access_request_declined', access_request_id: request.id });
  const everything = JSON.stringify(notice);
  for (const secret of [document, 'Secret Merger Plan', second, 'Other reviewer']) assert.ok(!everything.includes(secret), `the notice never names ${secret}`);
  // Its Inbox item is an update, under the notification rule, and names nothing either.
  const { rows: [item] } = await fx.client.query(`SELECT lane, source_type, title, body, link, metadata FROM attention_items
    WHERE user_id = $1 AND metadata->>'legacy_notification_id' = $2`, [requester, notice.id]);
  assert.equal(item.lane, 'updates');
  assert.equal(item.source_type, 'notification');
  for (const secret of [document, 'Secret Merger Plan', second]) assert.ok(!JSON.stringify(item).includes(secret));
  const listed = await call(requester, 'GET', '/api/notifications', undefined, 200);
  assert.ok((listed.notifications as any[]).some((row) => row.id === notice.id), 'the requester sees it');

  // Owner review (a): the decline queued its notice job with the decision; run again, or twice at once, it tells nobody twice.
  const jobs = (await noticeJobsOf(request.id)).filter((job) => job.data.kind === 'access_request_declined');
  assert.equal(jobs.length, 1, 'the decline queued one notice job');
  for (const secret of [document, 'Secret Merger Plan', second]) assert.ok(!JSON.stringify(jobs[0]!.data).includes(secret), 'ids of the request only');
  await noticesSettled();
  await deliverAgain(jobs[0]!);
  await Promise.all([deliverAgain(jobs[0]!), deliverAgain(jobs[0]!)]);
  const { rows: again } = await fx.client.query('SELECT id FROM notifications WHERE user_id = $1', [requester]);
  assert.equal(again.length, 1, 'still one notice');
});

test('owner review (a): a decline whose first notice attempt left nothing is told by its queued job, once', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Declined, then told by the job');
  const { document } = await documentOf(member, 'Declined by the job');
  await ask(requester, document);
  const request = await onlyRequest(document);
  // As if the first attempt after the commit had failed: the notice is not there.
  assert.deepEqual(await decline(member, document, request.id), { status: 'declined' });
  await fx.client.query('DELETE FROM attention_items WHERE user_id = $1', [requester]);
  await fx.client.query('DELETE FROM notifications WHERE user_id = $1', [requester]);
  const [job] = (await noticeJobsOf(request.id)).filter((row) => row.data.kind === 'access_request_declined');
  assert.ok(job, 'queued with the decline');
  await deliverAgain(job);
  await deliverAgain(job);
  const { rows } = await fx.client.query(`SELECT id FROM notifications WHERE user_id = $1 AND metadata->>'subtype' = 'access_request_declined'`, [requester]);
  assert.equal(rows.length, 1, 'the job delivers the decline once');
});

test('a reviewer who loses edit stops seeing the item; a deleted document\'s item is hidden', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const second = await person('Demoted reviewer');
  const requester = await person('Watching');
  const { drive, document } = await documentOf(member, 'Changing hands');
  await fx.addDriveMember(drive, { user: second }, 'edit');
  await ask(requester, document);
  const request = await onlyRequest(document);
  const shown = async (userId: string) => (await needsYou(userId)).some((row) => row.source_id === request.id);
  assert.equal(await shown(second), true);
  assert.equal(await shown(member), true);
  await fx.addDriveMember(drive, { user: second }, 'view');
  assert.equal(await shown(second), false, 'Can view is not enough');
  assert.equal(await shown(member), true);
  await fx.client.query('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = $1', [document]);
  assert.equal(await shown(member), false, 'a deleted document\'s item is hidden');
  const listed = await call(member, 'GET', '/api/notifications', undefined, 200);
  assert.ok(!(listed.notifications as any[]).some((row) => row.metadata?.access_request_id === request.id), 'and its notice');
});

// ── Owner review (c): a request's notice lives as long as the request, for its editors ──

/** What `userId` reads of the request's notice: in /api/notifications (rows and unread count) and /api/inbox (rows and count). */
async function noticeSeenBy(userId: string, requestId: string): Promise<{ listed: boolean; unread: number; inbox: boolean; inboxCount: number; raw: string }> {
  const notices = await call(userId, 'GET', '/api/notifications', undefined, 200);
  const ids = (await noticesOf(requestId)).filter((row) => row.user_id === userId).map((row) => row.id as string);
  const listed = (notices.notifications as any[]).some((row) => ids.includes(row.id));
  const inbox = await call(userId, 'GET', '/api/inbox', undefined, 200);
  const counted = await call(userId, 'GET', '/api/inbox?count_only=1', undefined, 200);
  return {
    listed,
    unread: notices.unread_count,
    inbox: JSON.stringify(inbox).includes(ids[0] ?? 'none'),
    inboxCount: Number(counted.unread_count),
    raw: JSON.stringify(notices) + JSON.stringify(inbox),
  };
}

test('owner review (c): a reviewer lowered to Can view, or reading a decided request, no longer gets its notice from /api/notifications or /api/inbox, nor in their counts', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const lowered = await person('Lowered reviewer');
  const requester = await person('Asker of a closing request');
  const { drive, document } = await documentOf(member, 'Closing request');
  await fx.addDriveMember(drive, { user: lowered }, 'edit');
  await ask(requester, document);
  const request = await onlyRequest(document);
  const before = await noticeSeenBy(lowered, request.id);
  assert.equal(before.listed, true, 'an editor gets it');
  assert.equal(before.inbox, true, 'in the Inbox too');
  const memberBefore = await noticeSeenBy(member, request.id);
  assert.equal(memberBefore.listed, true);

  await fx.addDriveMember(drive, { user: lowered }, 'view');
  const after = await noticeSeenBy(lowered, request.id);
  assert.equal(after.listed, false, 'Can view: not in /api/notifications');
  assert.equal(after.unread, before.unread - 1, 'nor in its unread count');
  assert.equal(after.inbox, false, 'nor in /api/inbox');
  assert.equal(after.inboxCount, before.inboxCount - 1, 'nor in its count');

  // Decided: gone for the reviewer who can still edit.
  assert.deepEqual(await decline(member, document, request.id), { status: 'declined' });
  const decided = await noticeSeenBy(member, request.id);
  assert.equal(decided.listed, false, 'a decided request: not in /api/notifications');
  assert.equal(decided.unread, memberBefore.unread - 1);
  assert.equal(decided.inbox, false, 'nor in /api/inbox');
  assert.equal(decided.inboxCount, memberBefore.inboxCount - 1);
});

test('owner review (c): a guest reviewer who can no longer see the requester gets no requester_user_id or requester_is_guest from notifications, the Inbox or attention', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, guest } = fx.people;
  const requester = await person('Seen then hidden');
  // A chat of the guest and the requester only, so the guest sees the requester while it lasts.
  const chat = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [chat, fx.orgId, `seen-${chat.slice(0, 8)}`, 'private', member]);
  for (const user of [guest, requester]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, user]);
  }
  const { document } = await documentOf(member, 'Guest reviews');
  await fx.share(document, { user: guest }, 'edit');
  await ask(requester, document, 'edit');
  const request = await onlyRequest(document);
  assert.ok((await toldAbout(request.id)).includes(guest), 'the guest, who sees the requester, is asked');
  const attentionOf = async () => JSON.stringify((await call(guest, 'GET', '/api/attention?lane=needs_you', undefined, 200)).items
    .filter((row: any) => row.source_id === request.id));
  assert.ok((await attentionOf()).includes(requester), 'while the guest sees them, the item names the requester');

  await fx.removeSpaceMember(chat, guest);
  const notices = await call(guest, 'GET', '/api/notifications', undefined, 200);
  const mine = (notices.notifications as any[]).filter((row) => row.metadata?.access_request_id === request.id);
  assert.equal(mine.length, 1, 'the notice is still shown: the guest can still edit, and the request is pending');
  for (const field of ['requester_user_id', 'requester_is_guest']) {
    assert.equal(Object.hasOwn(mine[0].metadata, field), false, `notifications: no ${field}`);
  }
  assert.ok(!JSON.stringify(notices).includes(requester), 'notifications: nothing names the requester');
  const inbox = await call(guest, 'GET', '/api/inbox', undefined, 200);
  assert.ok(!JSON.stringify(inbox).includes(requester), 'Inbox: nothing names the requester');
  const items = await attentionOf();
  assert.ok(items.includes(request.id), 'the attention item is still shown');
  assert.ok(!items.includes(requester), 'attention: no requester id');
  assert.ok(!items.includes('requester_is_guest'), 'attention: no requester_is_guest');
  // The member, who sees everyone, still gets both.
  const memberItems = (await call(member, 'GET', '/api/notifications', undefined, 200)).notifications as any[];
  const memberNotice = memberItems.find((row) => row.metadata?.access_request_id === request.id);
  assert.equal(memberNotice?.metadata.requester_user_id, requester);
  assert.equal(memberNotice?.metadata.requester_is_guest, false);
});

// ── Decisions under shareDocument's lock order (rulings 15 and 16) ──────────

const ACTIVE_SQL = 'UPDATE org_members SET is_active = $3 WHERE org_id = $1 AND user_id = $2';

/**
 * Runs `decide` while a second transaction holds the request row FOR UPDATE
 * and makes `meanwhile` (uncommitted until the decision waits on a lock):
 * the interleaving is real. Returns the decision's status and body.
 */
async function decideWhile(requestId: string, decide: () => Promise<Response>, meanwhile: (holder: pg.Client) => Promise<void>,
  label: string): Promise<{ status: number; body: any }> {
  const holder = await lockHolder();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM document_access_requests WHERE id = $1 FOR UPDATE', [requestId]);
    await meanwhile(holder);
    const deciding = decide();
    await waitForLockWaiters(1, label);
    await holder.query('COMMIT');
    const res = await deciding;
    return { status: res.status, body: await json(res) };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

/** `requestId` closed for a requester who left: declined, no decider, items cleared, the requester told nothing. */
async function assertClosedGone(requestId: string, document: string, requester: string): Promise<void> {
  const closed = await onlyRequest(document);
  assert.equal(closed.id, requestId);
  assert.equal(closed.status, 'declined');
  assert.equal(closed.decided_by, null, 'no decider');
  assert.ok(closed.decided_at);
  const { rows } = await fx!.client.query('SELECT id FROM notifications WHERE user_id = $1', [requester]);
  assert.equal(rows.length, 0, 'the requester is told nothing');
  assert.deepEqual((await itemsOf(requestId)).map((item) => item.state), ['resolved'], 'the reviewer\'s item is cleared');
}

test('Grant with no share to write, and a decider who loses edit (their share removed) while it waits on the request: refused, still pending (ruling 15 a)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const decider = await person('Edits through a share');
  const requester = await person('Shared before the grant');
  const { document } = await documentOf(member, 'The decider loses their share');
  await fx.share(document, { user: decider }, 'edit');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await fx.share(document, { user: requester }, 'view');
  const answer = await decideWhile(request.id, () => fx!.request(decider, 'POST', `${base(document)}/${request.id}/grant`, { role: 'edit' }),
    (holder) => holder.query("DELETE FROM document_shares WHERE document_id = $1 AND principal_type = 'user' AND principal_id = $2", [document, decider])
      .then(() => undefined),
    'the grant waits on the request');
  // Their share was their only access: they can't open the page now, so 404 (403 is for below edit).
  assert.equal(answer.status, 404, `the decider is refused: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body.code, 'NOT_FOUND');
  const still = await onlyRequest(document);
  assert.equal(still.status, 'pending');
  assert.equal(still.decided_by, null);
  assert.deepEqual(await shareRows(document), [['user', requester, 'view']]);
});

test('Grant with no share to write, and a requester who leaves after the first reads: 409 REQUESTER_GONE, no decider (ruling 15 b)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Leaves during the grant');
  const { document } = await documentOf(member, 'The requester leaves');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await fx.share(document, { user: requester }, 'view');
  const answer = await decideWhile(request.id, () => fx!.request(member, 'POST', `${base(document)}/${request.id}/grant`, { role: 'edit' }),
    (holder) => holder.query(ACTIVE_SQL, [fx!.orgId, requester, false]).then(() => undefined),
    'the grant waits on the requester or the request');
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, 'REQUESTER_GONE');
  await assertClosedGone(request.id, document, requester);
  assert.deepEqual(await shareRows(document), [['user', requester, 'view']], 'their share is left as it was');
});

test('a requester whose only direct share is removed while the Grant waits: the Grant shares and decides together, and they can open the page (ruling 15 c)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Loses the share');
  const { document } = await documentOf(member, 'The share goes');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await fx.share(document, { user: requester }, 'view');
  // As removeShare does: the page FOR UPDATE, then the share deleted.
  const answer = await decideWhile(request.id, () => fx!.request(member, 'POST', `${base(document)}/${request.id}/grant`, { role: 'edit' }),
    async (holder) => {
      await holder.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [document]);
      await holder.query("DELETE FROM document_shares WHERE document_id = $1 AND principal_type = 'user' AND principal_id = $2", [document, requester]);
    },
    'the grant waits on the page or the request');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { status: 'granted' });
  assert.deepEqual(await shareRows(document), [['user', requester, 'edit']], 'shared at the role granted');
  const granted = await onlyRequest(document);
  assert.equal(granted.status, 'granted');
  assert.equal(granted.decided_by, member);
  assert.equal(await documentRoleFor(requester, fx.orgId, document), 'edit', 'the requester can open the page');
});

test('a requester reactivated while a requester-gone close waits: a normal Grant, not REQUESTER_GONE (ruling 15 d)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Comes back');
  const { document } = await documentOf(member, 'The requester returns');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await fx.client.query(ACTIVE_SQL, [fx.orgId, requester, false]);
  const answer = await decideWhile(request.id, () => fx!.request(member, 'POST', `${base(document)}/${request.id}/grant`, { role: 'view' }),
    (holder) => holder.query(ACTIVE_SQL, [fx!.orgId, requester, true]).then(() => undefined),
    'the grant waits on the requester or the request');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { status: 'granted' });
  assert.deepEqual(await shareRows(document), [['user', requester, 'view']]);
  const granted = await onlyRequest(document);
  assert.equal(granted.status, 'granted');
  assert.equal(granted.decided_by, member);
});

test('Decline of a requester who left: 409 REQUESTER_GONE, closed with no decider and no decline notice (ruling 16)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Left before the decline');
  const { document } = await documentOf(member, 'Declined after leaving');
  await ask(requester, document);
  const request = await onlyRequest(document);
  await fx.client.query(ACTIVE_SQL, [fx.orgId, requester, false]);
  assert.equal((await decline(member, document, request.id, 409)).code, 'REQUESTER_GONE');
  await assertClosedGone(request.id, document, requester);
  assert.equal((await decline(member, document, request.id, 409)).code, 'ALREADY_DECIDED');
});

test('a requester who leaves while Decline waits: 409 REQUESTER_GONE, closed with no decider and no decline notice (ruling 16)', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const requester = await person('Leaves during the decline');
  const { document } = await documentOf(member, 'Declined while leaving');
  await ask(requester, document);
  const request = await onlyRequest(document);
  const answer = await decideWhile(request.id, () => fx!.request(member, 'POST', `${base(document)}/${request.id}/decline`, {}),
    (holder) => holder.query(ACTIVE_SQL, [fx!.orgId, requester, false]).then(() => undefined),
    'the decline waits on the requester or the request');
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, 'REQUESTER_GONE');
  await assertClosedGone(request.id, document, requester);
});

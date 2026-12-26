// Sign-offs of tasks (lib/task-sign-offs.ts): who may ask, who may answer, what
// an answer counts for, and what everybody else sees of it.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-sign-offs-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { getVisibleAttachment } from '../src/lib/attachment-access.js';
import { executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { attentionItemStillVisible } from '../src/lib/attention.js';
import { emitVisibleNotification } from '../src/lib/notification-delivery.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskSignOffRoutes } from '../src/routes/task-sign-offs.js';
import { taskRoutes } from '../src/routes/tasks.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const id = () => randomUUID();
const org = id(), otherOrg = id(), tag = org.slice(0, 6);
const P = { owner: id(), admin: id(), member: id(), mei: id(), guest: id(), strangerGuest: id(), left: id(), agent: id(), outsider: id() };
const room = id(), project = id(), hiddenProject = id(), goneProject = id();
let task = '', count = 0;

type Answer = { status: number; body: any };
function appFor(userId: string, orgId: string) {
  const app = new Hono();
  app.use('*', async (ctx, next) => { ctx.set('user', { id: userId, org_id: orgId, email: 'x@test.local', sid: 's', role: 'owner' } as never); await next(); });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/tasks', taskSignOffRoutes);
  app.route('/api/projects', projectRoutes);
  app.route('/api/attention', attentionRoutes);
  app.route('/api/notifications', notificationRoutes);
  app.route('/api/inbox', inboxRoutes);
  return app;
}
async function call(user: string, method: string, path: string, body?: unknown, orgId = org): Promise<Answer> {
  const res = await appFor(user, orgId).request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const list = (user: string, of = task, orgId = org) => call(user, 'GET', `/api/tasks/${of}/sign-offs`, undefined, orgId);
const people = (user: string, of = task) => call(user, 'GET', `/api/tasks/${of}/sign-offs/people`);
const ask = (user: string, body: Record<string, unknown>, of = task, orgId = org) => call(user, 'POST', `/api/tasks/${of}/sign-offs`, body, orgId);
const answer = (user: string, request: any, body: Record<string, unknown>, of = task, orgId = org) =>
  call(user, 'POST', `/api/tasks/${of}/sign-offs/${request.id}/answer`, { version: request.version, ...body }, orgId);
const takeBack = (user: string, request: any, of = task, orgId = org) => call(user, 'POST', `/api/tasks/${of}/sign-offs/${request.id}/take-back`, {}, orgId);
const latest = async (user = P.member) => (await list(user)).body.requests.at(-1);
const inbox = async (user: string) => (await call(user, 'GET', '/api/attention?state=open')).body.items as any[];
const mark = async (user = P.member) => (await call(user, 'GET', `/api/projects/${project}/tasks?without=description`)).body.find((row: any) => row.id === task).sign_off;

async function newTask(where = project, fields: Record<string, unknown> = {}) {
  const made = id();
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, description, created_by, metadata) VALUES ($1, $2, $3, $4, 'Poster', '<p>Blue</p>', $5, $6)`,
    [made, org, where, ++count, P.owner, fields.metadata ?? null]);
  return made;
}
async function newFile(name = 'poster.pdf', of = task, uploadedBy = P.member, over: { id?: string; at?: string; linked?: boolean } = {}) {
  const made = over.id ?? id();
  // A later millisecond than the file before it: files of the same one are ordered by id.
  if (!over.at) await q('SELECT pg_sleep(0.002)');
  await q(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, task_id, created_at) VALUES ($1, $2, $3, $4, 'application/pdf', 3, $1, $5, COALESCE($6::timestamp, clock_timestamp()))`, [made, org, uploadedBy, name, of, over.at ?? null]);
  if (over.linked !== false) await q(`INSERT INTO task_attachments (org_id, task_id, file_id) VALUES ($1, $2, $3)`, [org, of, made]);
  return made;
}
const refuse = (file: string, status = 'blocked') => q(`UPDATE files SET processing_status = $2 WHERE id = $1`, [file, status]);

/** Every place that tells a person of the notices they have: how many each of them shows. */
async function told(user: string) {
  const items = await inbox(user);
  const all = (await call(user, 'GET', '/api/attention?state=open')).body.counts;
  const badge = (await call(user, 'GET', '/api/attention?count_only=1')).body.counts;
  const notices = (await call(user, 'GET', '/api/notifications')).body;
  const summary = (await call(user, 'GET', '/api/inbox?kind=task_updated')).body;
  const [stored] = await q(`SELECT id, org_id, user_id, version, source_type FROM attention_items WHERE org_id = $1 AND user_id = $2 AND state NOT IN ('resolved', 'expired')`, [org, user]);
  const [notice] = await q(`SELECT id, org_id, user_id FROM notifications WHERE org_id = $1 AND user_id = $2 AND is_read = false`, [org, user]);
  const seen = {
    inbox: items.length, counts: all.needs_you.count + all.updates.count, badge: badge.needs_you.count + badge.updates.count,
    list: notices.notifications.length, unread: notices.unread_count, summary: summary.items.length, summaryUnread: summary.unread_count,
    push: stored ? Number(await attentionItemStillVisible(stored as any)) : 0, live: notice ? Number(await emitVisibleNotification(notice as any)) : 0,
  };
  assert.equal(new Set(Object.values(seen)).size, 1, `every place says the same: ${JSON.stringify(seen)}`);
  return seen.inbox;
}

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Signs', $2), ($3, 'Elsewhere', $4)`, [org, `signs-${tag}`, otherOrg, `signs-x-${tag}`]);
  const everyone: Array<[string, string, string, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', 'human', org], [P.admin, 'Ada Admin', 'admin', 'human', org], [P.member, 'Mo Member', 'member', 'human', org],
    [P.mei, 'Mei Tan', 'member', 'human', org], [P.guest, 'Gus Guest', 'guest', 'human', org], [P.strangerGuest, 'Stu Stranger', 'guest', 'human', org],
    [P.left, 'Lee Left', 'member', 'human', org], [P.agent, 'Rob Agent', 'member', 'agent', org], [P.outsider, 'Otto Outsider', 'owner', 'human', otherOrg],
  ];
  for (const [who, name, role, kind, where] of everyone) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [who, `${who}@test.local`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [where, who, role, who !== P.left]);
  }
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'shared', 'private', $3)`, [room, org, P.owner]);
  for (const who of [P.guest, P.member, P.mei]) await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, who]);
  for (const [where, name, prefix, gone] of [[project, 'Launch', 'SGA', false], [hiddenProject, 'Inside', 'SGB', false], [goneProject, 'Gone', 'SGC', true]]) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, is_deleted) VALUES ($1, $2, $3, $4, $5)`, [where, org, name, prefix, gone]);
  }
  await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
});

async function clear() {
  await q(`UPDATE org_members SET is_active = (user_id <> $2) WHERE org_id = $1`, [org, P.left]);
  for (const table of ['task_sign_offs', 'notifications', 'attention_events', 'attention_deliveries', 'attention_items', 'task_activity', 'task_attachments', 'job_queue']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch((error) => { if (error.code !== '42P01' && error.code !== '42703') throw error; });
  }
  await q(`DELETE FROM files WHERE org_id = $1`, [org]);
  await q(`DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
  await q(`DELETE FROM tasks WHERE org_id = $1`, [org]);
}
beforeEach(async () => { await clear(); task = await newTask(); });
after(async () => {
  await clear();
  // A changed status writes its line in the linked room.
  await q(`DELETE FROM messages WHERE org_id = $1`, [org]);
  await q(`DELETE FROM project_spaces WHERE project_id = $1`, [project]);
  await q(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await q(`DELETE FROM space_members WHERE space_id = $1`, [room]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await q(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(P)]);
  await c.end();
  await closeDb();
});

test('a guest opens the task and the file, is asked, and signs off; both hear of it in the inbox', async () => {
  const file = await newFile();
  assert.equal((await call(P.guest, 'GET', `/api/tasks/${task}`)).status, 200);
  assert.equal((await getVisibleAttachment(file, org, P.guest))?.id, file);

  const asked = await ask(P.member, { person_id: P.guest, file_id: file, note: ' Print tonight ' });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const request = await latest(P.guest);
  assert.deepEqual([request.status, request.person.name, request.asked_by.name, request.file, request.note, request.version, request.can_answer, request.can_take_back, request.changed],
    ['waiting', 'Gus Guest', 'Mo Member', { id: file, name: 'poster.pdf' }, 'Print tonight', file, true, false, null]);
  const [told] = await inbox(P.guest);
  assert.match(told.title, /^Mo Member asked you to sign off SGA-\d+$/);
  assert.match(told.body, /Poster.*poster\.pdf/s);
  assert.equal(told.lane, 'needs_you');
  assert.match(told.link, /^\/tasks\?task=SGA-\d+$/);
  assert.deepEqual(await mark(), { state: 'waiting', person_name: 'Gus Guest' });

  assert.equal((await answer(P.guest, request, { answer: 'signed_off' })).status, 200);
  const signed = await latest();
  assert.deepEqual([signed.status, signed.changed, signed.comment, signed.can_answer], ['signed_off', null, null, false]);
  assert.ok(signed.closed_at);
  assert.equal((await inbox(P.guest)).length, 0, 'the question is done with');
  const [heard] = await inbox(P.member);
  assert.match(heard.title, /^Gus Guest signed off SGA-\d+$/);
  assert.deepEqual(await mark(), { state: 'signed_off', person_name: 'Gus Guest' });
  assert.equal((await q(`SELECT status FROM tasks WHERE id = $1`, [task]))[0].status, 'backlog', 'the status of the task stays');
  assert.deepEqual((await q(`SELECT action, user_id, field, new_value FROM task_activity WHERE task_id = $1 ORDER BY created_at`, [task])).map((row) => [row.action, row.user_id, row.field, row.new_value]),
    [['sign_off_asked', P.member, null, 'Gus Guest: poster.pdf'], ['signed_off', P.guest, null, 'poster.pdf']]);
});

test('asking for changes needs a comment, and the asker reads it', async () => {
  await ask(P.member, { person_id: P.mei });
  const request = await latest(P.mei);
  assert.deepEqual([(await answer(P.mei, request, { answer: 'changes_wanted' })).status, (await answer(P.mei, request, { answer: 'changes_wanted', comment: '  ' })).status], [400, 400]);
  assert.equal((await answer(P.mei, request, { answer: 'changes_wanted', comment: 'Make it red' })).status, 200);
  assert.deepEqual([(await latest()).status, (await latest()).comment], ['changes_wanted', 'Make it red']);
  const [heard] = await inbox(P.member);
  assert.match(heard.title, /^Mei Tan asked for changes on SGA-\d+$/);
  assert.match(heard.body, /Make it red/);
  assert.equal((await mark()).state, 'changes_wanted');
  const again = await answer(P.mei, request, { answer: 'signed_off' });
  assert.deepEqual([again.status, again.body.code], [409, 'SIGN_OFF_CLOSED']);
  // A new round: the old answer needs nothing any more.
  assert.equal((await ask(P.member, { person_id: P.mei })).status, 201);
  assert.equal((await inbox(P.member)).length, 0);
});

test('nobody answers for the person asked, and only who asked takes it back', async () => {
  await ask(P.member, { person_id: P.mei });
  const request = await latest();
  for (const who of [P.owner, P.admin, P.member, P.guest]) {
    const refused = await answer(who, request, { answer: 'signed_off' });
    assert.deepEqual([refused.status, refused.body.code], [403, 'NOT_YOUR_SIGN_OFF']);
  }
  for (const who of [P.owner, P.admin, P.mei, P.guest]) assert.equal((await takeBack(who, request)).status, 403);
  assert.equal((await latest()).status, 'waiting');
  assert.equal((await takeBack(P.member, request)).status, 200);
  assert.equal((await latest()).status, 'taken_back');
  assert.equal((await inbox(P.mei)).length, 0);
  assert.equal(await mark(), null);
  assert.equal((await answer(P.mei, request, { answer: 'signed_off' })).body.code, 'SIGN_OFF_CLOSED');
  assert.equal((await takeBack(P.member, request)).status, 409);
});

test('who may ask: everyone who can open the task; nobody else finds it', async () => {
  for (const who of [P.owner, P.admin, P.member, P.guest]) {
    assert.equal((await list(who)).body.can_ask, true);
    assert.equal((await ask(who, { person_id: P.mei })).status, 201);
    assert.equal((await takeBack(who, await latest(who))).status, 200);
  }
  const waiting = (await ask(P.member, { person_id: P.mei })) && await latest();
  for (const [who, where] of [[P.strangerGuest, org], [P.outsider, otherOrg]] as const) {
    assert.deepEqual([(await list(who, task, where)).status, (await ask(who, { person_id: who }, task, where)).status, (await answer(who, waiting, { answer: 'signed_off' }, task, where)).status,
      (await takeBack(who, waiting, task, where)).status, (await call(who, 'GET', `/api/tasks/${task}/sign-offs/people`, undefined, where)).status], [404, 404, 404, 404, 404]);
  }
  await q(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, P.admin]);
  assert.equal((await list(P.admin)).status, 404, 'a deactivated person');
  assert.equal((await list(P.agent)).status, 404, 'the account of an agent');
  assert.equal((await ask(P.agent, { person_id: P.mei })).status, 404);
  const guarded = new Hono();
  guarded.use('*', authMiddleware);
  guarded.route('/api/tasks', taskSignOffRoutes);
  for (const [method, path] of [['GET', ''], ['POST', ''], ['POST', `/${waiting.id}/answer`]] as const) {
    assert.equal((await guarded.request(`/api/tasks/${task}/sign-offs${path}`, { method, headers: { Authorization: 'Bearer dft_agent_key' } })).status, 401, 'an agent’s key');
  }
});

test('who can be asked: people who can open the task, guests too, never an agent', async () => {
  const names = async (who: string, of = task) => (await people(who, of)).body.people.map((person: any) => person.name);
  assert.deepEqual(await names(P.member), ['Ada Admin', 'Gus Guest', 'Mei Tan', 'Mo Member', 'Olive Owner']);
  assert.deepEqual(await names(P.guest), ['Gus Guest', 'Mei Tan', 'Mo Member'], 'a guest is told of nobody new');
  for (const person_id of [P.agent, P.left, P.strangerGuest, P.outsider, 'nobody']) {
    const refused = await ask(P.member, { person_id });
    assert.deepEqual([refused.status, refused.body.code], [400, 'PERSON_UNAVAILABLE']);
  }
  assert.equal((await ask(P.guest, { person_id: P.owner })).status, 400);
  const restricted = await newTask(project, { metadata: { visibility: 'restricted', visible_user_ids: [P.mei] } });
  assert.deepEqual(await names(P.mei, restricted), ['Mei Tan', 'Olive Owner']);
  assert.equal((await ask(P.owner, { person_id: P.member }, restricted)).status, 400);
  const inside = await newTask(hiddenProject);
  assert.equal((await ask(P.member, { person_id: P.guest }, inside)).status, 400);
});

test('input is checked, a file must be on the task, and a deleted project takes nothing', async () => {
  const elsewhere = await newFile('other.pdf', await newTask());
  for (const body of [{}, { person_id: 7 }, { person_id: P.mei, note: 'x'.repeat(2001) }, { person_id: P.mei, extra: 1 }]) assert.equal((await ask(P.member, body)).body.code, 'VALIDATION_ERROR');
  assert.deepEqual((await ask(P.member, { person_id: P.mei, file_id: elsewhere })).body.code, 'FILE_UNAVAILABLE');
  const old = await newFile('Plan.pdf');
  await newFile('plan.pdf');
  assert.equal((await ask(P.member, { person_id: P.mei, file_id: old })).body.code, 'FILE_REPLACED');
  const gone = await newTask(goneProject);
  assert.equal((await ask(P.member, { person_id: P.mei }, gone)).body.code, 'PROJECT_DELETED');
});

test('one open request at a time, also when two people ask at once', async () => {
  const both = await Promise.all([ask(P.member, { person_id: P.mei }), ask(P.owner, { person_id: P.guest })]);
  assert.deepEqual(both.map((one) => one.status).sort(), [201, 409]);
  assert.equal(both.find((one) => one.status === 409)!.body.code, 'SIGN_OFF_OPEN');
  assert.equal((await list(P.member)).body.can_ask, false);
  assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 1);
});

test('without a file it counts for the title and description as they were', async () => {
  await ask(P.member, { person_id: P.mei });
  await answer(P.mei, await latest(), { answer: 'signed_off' });
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { status: 'todo', priority: 'p0' });
  await newFile();
  assert.equal((await latest()).changed, null, 'only the text counts');
  assert.equal((await call(P.member, 'PATCH', `/api/tasks/${task}`, { description: '<p>Red</p>' })).status, 200);
  assert.deepEqual([(await latest()).status, (await latest()).changed], ['signed_off', 'text']);
  assert.equal((await mark()).state, 'changed');
  assert.equal((await list(P.member)).body.can_ask, true);
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { description: '<p>Blue</p>' });
  assert.equal((await latest()).changed, null, 'the same text again');
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Flyer' });
  assert.equal((await latest()).changed, 'text');
});

test('with a file it counts for exactly that version', async () => {
  const first = await newFile('Poster.pdf');
  await ask(P.member, { person_id: P.mei, file_id: first });
  await answer(P.mei, await latest(), { answer: 'signed_off' });
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Flyer' });
  await newFile('other.pdf');
  assert.equal((await latest()).changed, null);
  const second = await newFile('poster.pdf');
  assert.equal((await latest()).changed, 'file_newer');
  assert.equal((await mark()).state, 'changed');
  assert.equal((await ask(P.member, { person_id: P.mei, file_id: second })).status, 201);
  const { requests } = (await list(P.member)).body;
  assert.deepEqual(requests.map((one: any) => [one.status, one.changed, one.file.id]), [['signed_off', 'file_newer', first], ['waiting', null, second]]);
  await answer(P.mei, requests[1], { answer: 'signed_off' });
  assert.equal((await call(P.member, 'DELETE', `/api/tasks/${task}/attachments/${second}`)).status, 200);
  assert.deepEqual([(await latest()).changed, (await latest()).file], ['file_gone', { id: null, name: 'poster.pdf' }]);
});

test('an answer is refused when what was asked about is no longer there', async () => {
  await ask(P.member, { person_id: P.mei });
  const request = await latest(P.mei);
  const wrong = await answer(P.mei, { ...request, version: 'another' }, { answer: 'signed_off' });
  assert.deepEqual([wrong.status, wrong.body.code], [409, 'SIGN_OFF_CHANGED']);
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Flyer' });
  const late = await answer(P.mei, request, { answer: 'signed_off' });
  assert.deepEqual([late.status, late.body.code], [409, 'SIGN_OFF_CHANGED']);
  assert.match(late.body.error, /changed/);
  const opened = (await call(P.mei, 'GET', `/api/tasks/${task}`)).body;
  assert.match(opened.text_version, /^[0-9a-f]{64}$/);
  assert.notEqual(opened.text_version, request.version, 'the text a screen shows names its own version');
  assert.deepEqual([(await latest(P.mei)).can_answer, (await mark()).state], [false, 'changed']);
  // Asked again: the one that nobody can answer any more makes room.
  assert.equal((await ask(P.owner, { person_id: P.mei })).status, 201);
  assert.deepEqual((await list(P.member)).body.requests.map((one: any) => one.status), ['replaced', 'waiting']);
  assert.equal((await inbox(P.mei)).length, 1);
});

for (const kind of ['text', 'file'] as const) {
  test(`a change on its way while the person signs makes no false sign-off: ${kind}`, async () => {
    const file = kind === 'file' ? await newFile() : null;
    await ask(P.member, { person_id: P.mei, ...(file ? { file_id: file } : {}) });
    const request = await latest(P.mei);
    const other = new pg.Client({ connectionString: DATABASE_URL! });
    await other.connect();
    await other.query('BEGIN');
    if (file) {
      const next = id();
      await other.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, task_id) VALUES ($1, $2, $3, 'poster.pdf', 'application/pdf', 3, $1, $4)`, [next, org, P.member, task]);
      await other.query(`INSERT INTO task_attachments (org_id, task_id, file_id) VALUES ($1, $2, $3)`, [org, task, next]);
    } else await other.query(`UPDATE tasks SET title = 'Flyer' WHERE id = $1`, [task]);
    let settled = false;
    const answering = answer(P.mei, request, { answer: 'signed_off' }).finally(() => { settled = true; });
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(settled, false, 'the answer waits for the change');
    await other.query('COMMIT');
    await other.end();
    assert.deepEqual([(await answering).status, (await answering).body.code], [409, 'SIGN_OFF_CHANGED']);
    assert.equal((await latest()).status, 'waiting');
  });
}

test('when the person asked can no longer open it or has left, it says so and somebody else is asked', async () => {
  await ask(P.member, { person_id: P.guest });
  assert.equal((await latest()).person_unavailable, false);
  await q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}' WHERE id = $1`, [task]);
  assert.equal((await latest(P.owner)).person_unavailable, true);
  assert.equal((await answer(P.guest, await latest(P.owner), { answer: 'signed_off' })).status, 404);
  await q(`UPDATE tasks SET metadata = NULL WHERE id = $1`, [task]);
  assert.equal((await latest()).person_unavailable, false);
  await q(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, P.guest]);
  assert.deepEqual([(await latest()).person_unavailable, (await latest()).person.name, (await list(P.member)).body.can_ask], [true, 'Gus Guest', true]);
  assert.equal((await ask(P.owner, { person_id: P.mei })).status, 201);
  assert.deepEqual((await list(P.member)).body.requests.map((one: any) => [one.status, one.person.name]), [['replaced', 'Gus Guest'], ['waiting', 'Mei Tan']]);
});

test('the lists and the task carry the mark; an agent reads the state and no more', async () => {
  const file = await newFile();
  await ask(P.member, { person_id: P.mei, file_id: file, note: 'secret note' });
  await answer(P.mei, await latest(), { answer: 'changes_wanted', comment: 'secret comment' });
  const expected = { state: 'changes_wanted', person_name: 'Mei Tan' };
  await q(`UPDATE tasks SET assignee_id = $2 WHERE id = $1`, [task, P.member]);
  assert.deepEqual((await call(P.member, 'GET', '/api/tasks/my')).body[0].sign_off, expected);
  assert.deepEqual((await call(P.member, 'GET', `/api/tasks/table?project_id=${project}`)).body.data[0].sign_off, expected);
  assert.deepEqual((await call(P.member, 'GET', `/api/tasks/${task}`)).body.sign_off, expected);
  const { result } = await executeToolCall('get_task_detail', { task_identifier: task }, org, P.member) as any;
  assert.deepEqual([result.sign_off.state, result.sign_off.person_name, result.sign_off.file_name], ['changes_wanted', 'Mei Tan', 'poster.pdf']);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('other changes to the task leave the question in the inbox', async () => {
  await ask(P.member, { person_id: P.mei });
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { due_date: '2027-01-02', assignee_id: P.owner });
  assert.equal((await inbox(P.mei)).length, 1);
});

const HIDE: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
  ['limited to other people', () => q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}' WHERE id = $1`, [task]), () => q(`UPDATE tasks SET metadata = NULL WHERE id = $1`, [task])],
  ['in the trash', () => q(`UPDATE tasks SET is_deleted = true WHERE id = $1`, [task]), () => q(`UPDATE tasks SET is_deleted = false WHERE id = $1`, [task])],
];
for (const [role, who] of [['a member', P.mei], ['a guest', P.guest], ['an admin', P.admin]] as const) {
  for (const [state, hide, restore] of HIDE) {
    test(`${role} is told of a sign-off only while they may see the task: ${state}`, async () => {
      const file = await newFile();
      await ask(P.member, { person_id: who, file_id: file, note: 'Print tonight' });
      assert.equal(await told(who), 1);
      assert.equal((await inbox(who))[0].source_type, 'task_sign_off');
      await hide();
      assert.equal(await told(who), 0, 'the question');
      await restore();
      assert.equal(await told(who), 1, 'the question is back');

      // The other way round: this person asks, and reads the comment of the answer.
      await takeBack(P.member, await latest(who));
      await q(`DELETE FROM notifications WHERE org_id = $1`, [org]);
      await ask(who, { person_id: P.member, file_id: file });
      await answer(P.member, await latest(), { answer: 'changes_wanted', comment: 'Wrong blue' });
      assert.equal(await told(who), 1);
      assert.match((await inbox(who))[0].body, /Wrong blue/);
      await hide();
      assert.equal(await told(who), 0, 'the answer');
      await restore();
      assert.equal(await told(who), 1, 'the answer is back');
    });
  }
}

test('a file that Deft refuses to open is no newer version, and counts as gone when it is the one asked about', async () => {
  const good = await newFile(), bad = await newFile();
  await refuse(bad);
  const files = (await call(P.member, 'GET', `/api/tasks/${task}/attachments`)).body;
  assert.deepEqual(files.map((file: any) => [file.id, file.refused]).sort(), [[good, false], [bad, true]].sort());
  assert.deepEqual((await ask(P.member, { person_id: P.mei, file_id: bad })).body.code, 'FILE_UNAVAILABLE');
  assert.equal((await ask(P.member, { person_id: P.mei, file_id: good })).status, 201);
  const request = await latest(P.mei);
  assert.deepEqual([request.changed, request.can_answer], [null, true]);
  await refuse(good);
  const now = await latest(P.mei);
  assert.deepEqual([now.changed, now.can_answer, now.file], ['file_gone', false, { id: null, name: 'poster.pdf' }]);
  assert.equal((await mark()).state, 'changed');
  assert.equal((await answer(P.mei, request, { answer: 'signed_off' })).body.code, 'SIGN_OFF_CHANGED');
  await refuse(good, 'ready');
  assert.equal((await answer(P.mei, request, { answer: 'signed_off' })).status, 200);
});

test('files with one name: the later one by time, then by id, also when it is only named by files.task_id', async () => {
  const at = '2026-01-01 10:00:00.500', first = await newFile('Plan.pdf', task, P.member, { id: `a-${id()}`, at: `${at}900` });
  await ask(P.member, { person_id: P.mei, file_id: first });
  // The API tells times in milliseconds: this one is no later for the page, and its id comes first.
  await newFile('plan.pdf', task, P.member, { id: `0-${id()}`, at: `${at}999` });
  assert.equal((await latest()).changed, null);
  const last = await newFile('plan.pdf', task, P.member, { id: `b-${id()}`, at: `${at}100`, linked: false });
  assert.equal((await latest()).changed, 'file_newer');
  assert.ok((await call(P.member, 'GET', `/api/tasks/${task}/attachments`)).body.some((file: any) => file.id === last));
  assert.equal((await ask(P.member, { person_id: P.mei, file_id: last })).status, 201);
});

test('a change of the task answers with the version of its text and the mark', async () => {
  await ask(P.member, { person_id: P.mei });
  await answer(P.mei, await latest(), { answer: 'signed_off' });
  const { version } = await latest();
  const other = (await call(P.member, 'PATCH', `/api/tasks/${task}`, { priority: 'p0' })).body;
  assert.deepEqual([other.text_version, other.sign_off], [version, { state: 'signed_off', person_name: 'Mei Tan' }]);
  const { body } = await call(P.member, 'PATCH', `/api/tasks/${task}`, { description: '<p>Red</p>' });
  assert.deepEqual([body.text_version, body.sign_off], [(await call(P.member, 'GET', `/api/tasks/${task}`)).body.text_version, { state: 'changed', person_name: 'Mei Tan' }]);
  assert.notEqual(body.text_version, version);
});

const newestFile = () => newFile();
const agentTitle = async () => {
  const employee = id();
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, trust_level) VALUES ($1, $2, $3, 'Rob Agent', $1, 'custom', 'test', true, true, $4, 'autonomous')`, [employee, org, P.agent, P.owner]);
  const done = await executeTaskUpdate({ task_id: task, patch: { title: 'Flyer' } }, { org_id: org, employee_id: employee, trust_level: 'autonomous' } as never, { skipReceipt: true });
  assert.ok(!done.isError, JSON.stringify(done));
  await q(`DELETE FROM agent_employees WHERE id = $1`, [employee]);
};
const CHANGES: Array<[string, 'text' | 'file', (file: string) => Promise<unknown>, ((file: string) => Promise<unknown>) | null]> = [
  ['the title, on the page or in the list', 'text', () => call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Flyer' }), () => call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Poster' })],
  ['the description', 'text', () => call(P.member, 'PATCH', `/api/tasks/${task}`, { description: '<p>Red</p>' }), () => call(P.member, 'PATCH', `/api/tasks/${task}`, { description: '<p>Blue</p>' })],
  ['the title, by an agent', 'text', agentTitle, null],
  ['a newer version of the file', 'file', newestFile, null],
  ['the file is taken away', 'file', (file) => call(P.member, 'DELETE', `/api/tasks/${task}/attachments/${file}`), null],
  ['the file is refused', 'file', (file) => refuse(file), (file) => refuse(file, 'ready')],
  ['the task is taken away, as undoing an import does', 'text', () => q(`UPDATE tasks SET is_deleted = true WHERE id = $1`, [task]), null],
];
for (const [what, about, change, undo] of CHANGES) {
  test(`the question leaves the Inbox when there is nothing to answer any more: ${what}`, async () => {
    const file = await newFile();
    await ask(P.member, { person_id: P.mei, ...(about === 'file' ? { file_id: file } : {}) });
    assert.equal(await told(P.mei), 1);
    await change(file);
    assert.equal(await told(P.mei), 0);
    assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 1, 'no second notice');
    if (undo) {
      await undo(file);
      assert.equal(await told(P.mei), 1, 'it can be answered again');
    }
  });
}

test('a new round touches only unread notices, and the replaced question stays away', async () => {
  await ask(P.member, { person_id: P.mei });
  await q(`UPDATE notifications SET is_read = true WHERE org_id = $1`, [org]);
  const row = async () => (await q(`SELECT id, xmin::text FROM notifications WHERE org_id = $1 ORDER BY created_at`, [org]))[0];
  const before = await row();
  await call(P.member, 'PATCH', `/api/tasks/${task}`, { title: 'Flyer' });
  assert.equal((await ask(P.member, { person_id: P.mei })).status, 201);
  assert.deepEqual(await row(), before);
  assert.equal(await told(P.mei), 1);
});

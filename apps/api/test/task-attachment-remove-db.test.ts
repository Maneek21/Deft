/**
 * Removing a file from a task: who may, what is left of the file, and what
 * the other open screens of the task hear.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-attachment-remove-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { getVisibleAttachment } from '../src/lib/attachment-access.js';
import { closeDb } from '../src/lib/db.js';
import { localFileStore } from '../src/lib/file-store.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { fileServingRoutes, uploadRoutes } from '../src/routes/upload.js';
import { getIO, setupSocket } from '../src/socket.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), other = randomUUID(), guest = randomUUID(), stranger = randomUUID();
const people = [[owner, org, 'owner'], [admin, org, 'admin'], [member, org, 'member'], [other, org, 'member'], [guest, org, 'guest'], [stranger, otherOrg, 'owner']] as const;
const project = randomUUID(), gone = randomUUID(), space = randomUUID();
const open = randomUUID(), second = randomUUID(), restricted = randomUUID(), forGuest = randomUUID(), inGone = randomUUID(), deleted = randomUUID();
const stored = new Set<string>();
const server = createServer();
const heard: Array<{ room: string; event: string; payload: unknown }> = [];

before(async () => {
  await c.connect();
  for (const id of [org, otherOrg]) await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [id]);
  for (const [id, inOrg, role] of people) {
    await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@remove.test',$1)`, [id]);
    await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), inOrg, id, role]);
  }
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter) VALUES($1,$2,'Live','LIV',10)`, [project, org]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter,is_deleted,deleted_at) VALUES($1,$2,'Gone','GON',10,true,now())`, [gone, org]);
  await c.query(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Room','private',$3)`, [space, org, member]);
  await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, member]);
  const add = (id: string, inProject: string, number: number, metadata: unknown = null, isDeleted = false) => c.query(
    `INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,metadata,is_deleted) VALUES($1,$2,$3,$4,'Task','todo',$5,$6,$7)`,
    [id, org, inProject, number, member, metadata === null ? null : JSON.stringify(metadata), isDeleted]);
  await add(open, project, 1);
  await add(second, project, 2);
  await add(restricted, project, 3, { visibility: 'restricted' });
  await add(forGuest, project, 4, { visible_user_ids: [guest] });
  await add(deleted, project, 5, null, true);
  await add(inGone, gone, 1);
  setupSocket(server);
  const io = getIO()!;
  const to = io.to.bind(io);
  io.to = ((room: string) => ({ emit: (event: string, payload: unknown) => { heard.push({ room, event, payload }); return to(room).emit(event, payload); } })) as never;
});

after(async () => {
  for (const key of stored) await localFileStore.delete(key);
  for (const sql of [
    'DELETE FROM document_attachments WHERE org_id=$1', 'DELETE FROM drive_file_versions WHERE org_id=$1',
    'DELETE FROM message_attachments WHERE org_id=$1', 'DELETE FROM task_attachments WHERE org_id=$1', 'DELETE FROM files WHERE org_id=$1',
    'DELETE FROM messages WHERE org_id=$1', 'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', 'DELETE FROM spaces WHERE org_id=$1',
    'DELETE FROM task_activity WHERE org_id=$1', 'DELETE FROM tasks WHERE org_id=$1', 'DELETE FROM projects WHERE org_id=$1',
    'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1',
  ]) for (const id of [org, otherOrg]) await c.query(sql, [id]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [people.map(([id]) => id)]).catch(() => undefined);
  await c.end();
  getIO()?.close();
  await closeDb();
});

// Every session claims "member": only the membership row says who is an owner, an admin or a guest.
function app(user: string) {
  const hono = new Hono();
  hono.use('*', async (request, next) => {
    request.set('user' as never, { id: user, org_id: people.find(([id]) => id === user)![1], email: 'x@remove.test', role: 'member', sid: 's' } as never);
    await next();
  });
  hono.route('/tasks', taskRoutes);
  hono.route('/upload', uploadRoutes);
  hono.route('/files', fileServingRoutes);
  return hono;
}
async function call(as: string, method: string, path: string) {
  const res = await app(as).request(path, { method });
  return { status: res.status, body: await res.json() as any };
}
/** Adds a file the way the screen does, and answers its id. */
async function upload(as: string, taskId?: string): Promise<string> {
  const form = new FormData();
  form.set('file', new File(['the words'], 'notes.txt', { type: 'text/plain' }));
  const res = await app(as).request(`/upload${taskId ? `?task_id=${taskId}` : ''}`, { method: 'POST', body: form });
  assert.equal(res.status, 201);
  const { id } = await res.json() as { id: string };
  stored.add((await row(id))!.storage_key);
  return id;
}
const row = async (id: string) => (await c.query('SELECT storage_key, task_id FROM files WHERE id=$1', [id])).rows[0] as { storage_key: string; task_id: string | null } | undefined;
const onTask = async (as: string, taskId: string) => ((await call(as, 'GET', `/tasks/${taskId}/attachments`)).body as Array<{ id: string; can_remove: boolean }>);
const link = (table: 'task_attachments' | 'message_attachments', column: string, target: string, file: string) =>
  c.query(`INSERT INTO ${table}(org_id,${column},file_id,position) VALUES($1,$2,$3,0)`, [org, target, file]);
const remove = (as: string, taskId: string, file: string) => call(as, 'DELETE', `/tasks/${taskId}/attachments/${file}`);

const REMOVED = { status: 200, body: { success: true } };
const NO_TASK = { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } };
const NO_FILE = { status: 404, body: { error: 'File not found', code: 'NOT_FOUND' } };

test('the person who added a file, an owner and an admin remove it; the row and the stored file go with it', async () => {
  for (const who of [member, owner, admin]) {
    const file = await upload(member, open);
    const { storage_key: key } = (await row(file))!;
    assert.ok(await localFileStore.stat(key));
    assert.deepEqual(await remove(who, open, file), REMOVED);
    assert.equal(await row(file), undefined);
    assert.equal(await localFileStore.stat(key), null);
    assert.deepEqual(await onTask(member, open), []);
    assert.equal(await getVisibleAttachment(file, org, member), null);
    assert.deepEqual(await remove(who, open, file), NO_FILE, 'a second time there is nothing to remove');
  }
});

test('a guest removes the file they added to a task that names them, and nobody else\'s', async () => {
  const own = await upload(guest, forGuest), theirs = await upload(member, forGuest);
  assert.deepEqual((await onTask(guest, forGuest)).map(({ id, can_remove }) => [id, can_remove]).sort(), [[own, true], [theirs, false]].sort());
  assert.deepEqual(await remove(guest, forGuest, theirs), NO_FILE);
  assert.deepEqual(await remove(guest, forGuest, own), REMOVED);
  assert.deepEqual((await onTask(member, forGuest)).map(({ id }) => id), [theirs]);
});

test('everyone else gets the answer for a file or a task that does not exist, and the file stays', async () => {
  const file = await upload(member, open), hidden = await upload(member, restricted);
  assert.deepEqual(await remove(other, open, file), await remove(other, open, randomUUID()));
  assert.deepEqual(await remove(other, open, file), NO_FILE);
  // A guest outside the project, someone of another workspace, and an owner or admin the task does not name.
  for (const [who, task, id] of [[guest, open, file], [stranger, open, file], [owner, restricted, hidden], [admin, restricted, hidden], [other, restricted, hidden]] as const) {
    assert.deepEqual(await remove(who, task, id), NO_TASK);
    assert.deepEqual(await remove(who, randomUUID(), id), NO_TASK);
  }
  // The file is on another task.
  for (const who of [member, owner]) assert.deepEqual(await remove(who, second, file), NO_FILE);
  assert.ok(await row(file));
  assert.ok(await row(hidden));
  assert.deepEqual((await onTask(member, open)).map(({ id }) => id), [file]);
  assert.deepEqual(await remove(member, restricted, hidden), REMOVED);
  assert.deepEqual(await remove(member, open, file), REMOVED);
});

test('a person who lost their membership or the sight of the task removes nothing, also not their own file', async () => {
  const file = await upload(guest, forGuest), left = await upload(other, open);
  await c.query(`UPDATE tasks SET metadata=NULL WHERE id=$1`, [forGuest]);
  assert.deepEqual(await remove(guest, forGuest, file), NO_TASK);
  await c.query(`UPDATE tasks SET metadata=$2 WHERE id=$1`, [forGuest, JSON.stringify({ visible_user_ids: [guest] })]);
  await c.query('UPDATE org_members SET is_active=false WHERE user_id=$1', [other]);
  assert.equal((await remove(other, open, left)).status, 404);
  await c.query('UPDATE org_members SET is_active=true WHERE user_id=$1', [other]);
  assert.ok(await row(file));
  assert.deepEqual(await remove(other, open, left), REMOVED);
});

test('a task that takes no more changes keeps its files, and says none can be removed', async () => {
  const file = await upload(member, open), late = await upload(member, open);
  await c.query('UPDATE files SET task_id=$2 WHERE id=$1', [file, inGone]);
  await c.query('UPDATE task_attachments SET task_id=$2 WHERE file_id=$1', [file, inGone]);
  const refused = await remove(owner, inGone, file);
  assert.deepEqual([refused.status, refused.body.code], [409, 'PROJECT_DELETED']);
  assert.deepEqual((await onTask(owner, inGone)).map(({ id, can_remove }) => [id, can_remove]), [[file, false]]);
  await c.query('UPDATE files SET task_id=$2 WHERE id=$1', [late, deleted]);
  await c.query('UPDATE task_attachments SET task_id=$2 WHERE file_id=$1', [late, deleted]);
  assert.deepEqual(await remove(owner, deleted, late), NO_TASK);
  assert.ok(await row(file));
  assert.ok(await row(late));
});

test('the list says which files this person may remove', async () => {
  const mine = await upload(other, second), theirs = await upload(member, second);
  const seen = async (who: string) => Object.fromEntries((await onTask(who, second)).map(({ id, can_remove }) => [id, can_remove]));
  assert.deepEqual(await seen(other), { [mine]: true, [theirs]: false });
  assert.deepEqual(await seen(member), { [mine]: false, [theirs]: true });
  for (const who of [owner, admin]) assert.deepEqual(await seen(who), { [mine]: true, [theirs]: true });
  for (const file of [mine, theirs]) await remove(owner, second, file);
});

test('a file that another task or a message uses is kept for it, and is no longer on this task', async () => {
  const message = randomUUID();
  await c.query(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Here')`, [message, org, space, member]);
  const shared = await upload(member, open), sent = await upload(member, open), oldLink = await upload(member, open);
  await link('task_attachments', 'task_id', second, shared);
  await link('message_attachments', 'message_id', message, sent);
  await c.query('UPDATE files SET task_id=$2 WHERE id=$1', [oldLink, second]); // the older way a task holds a file
  for (const file of [shared, sent, oldLink]) {
    assert.deepEqual(await remove(member, open, file), REMOVED);
    assert.ok(await localFileStore.stat((await row(file))!.storage_key), 'the stored file is kept');
  }
  assert.deepEqual(await onTask(member, open), []);
  assert.deepEqual((await onTask(member, second)).map(({ id }) => id).sort(), [shared, oldLink].sort());
  assert.equal((await getVisibleAttachment(shared, org, other))?.id, shared, 'through the other task');
  assert.equal((await getVisibleAttachment(sent, org, member))?.id, sent, 'through the message');
  assert.equal(await getVisibleAttachment(sent, org, other), null, 'not through the task it left');
  // The last use goes: so does the file.
  assert.deepEqual(await remove(member, second, oldLink), REMOVED);
  assert.equal(await row(oldLink), undefined);
  await remove(member, second, shared);
});

test('a file that a document or a drive uses is kept', async () => {
  const document = randomUUID(), driveFile = randomUUID();
  const inDocument = await upload(member, open), inDrive = await upload(member, open);
  await c.query('BEGIN');
  await c.query('SET LOCAL session_replication_role = replica'); // only the links are of interest here
  await c.query(`INSERT INTO document_attachments(id,org_id,document_id,file_id,in_current) VALUES($1,$2,$3,$4,true)`, [randomUUID(), org, document, inDocument]);
  await c.query(`INSERT INTO drive_file_versions(id,org_id,drive_file_id,file_id,version_number) VALUES($1,$2,$3,$4,1)`, [randomUUID(), org, driveFile, inDrive]);
  await c.query('COMMIT');
  for (const file of [inDocument, inDrive]) {
    assert.deepEqual(await remove(member, open, file), REMOVED);
    const kept = await row(file);
    assert.equal(kept?.task_id, null);
    assert.ok(await localFileStore.stat(kept!.storage_key));
    assert.equal(await getVisibleAttachment(file, org, other), null);
  }
  assert.deepEqual(await onTask(member, open), []);
});

test('a file the task holds only the older way is removed too', async () => {
  const file = await upload(member, open);
  await c.query('DELETE FROM task_attachments WHERE file_id=$1', [file]);
  assert.deepEqual((await onTask(member, open)).map(({ id }) => id), [file]);
  assert.deepEqual(await remove(member, open, file), REMOVED);
  assert.equal(await row(file), undefined);
});

test('the open screens of the task are told once it is removed, and not when it is refused', async () => {
  const file = await upload(member, open);
  heard.length = 0;
  await remove(other, open, file);
  assert.deepEqual(heard, []);
  await remove(member, open, file);
  assert.deepEqual(heard, [{ room: `org:${org}`, event: 'task:updated', payload: { id: open, project_id: project, changed_fields: ['attachments'] } }]);
});

test('stored bytes that cannot be deleted do not bring the file back', async () => {
  const file = await upload(member, open);
  const original = localFileStore.delete;
  localFileStore.delete = async () => { throw new Error('disk'); };
  try { assert.deepEqual(await remove(member, open, file), REMOVED); } finally { localFileStore.delete = original; }
  assert.equal(await row(file), undefined);
});

test('the route for files not attached yet is unchanged: it deletes a draft and leaves a file on a task alone', async () => {
  const draft = await upload(member), attached = await upload(member, open);
  assert.deepEqual(await call(other, 'DELETE', `/files/${draft}`), NO_FILE);
  assert.deepEqual(await call(member, 'DELETE', `/files/${attached}`), NO_FILE);
  assert.deepEqual(await call(member, 'DELETE', `/files/${draft}`), { status: 200, body: { success: true, storage_cleanup: 'complete' } });
  assert.ok(await row(attached));
});

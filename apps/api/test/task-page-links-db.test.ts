import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { taskRoutes } from '../src/routes/tasks.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR } from '../src/lib/guest-org-memory.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const member = randomUUID();
const guest = randomUUID();
const owner = randomUUID();
const admin = randomUUID();
const roles: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = { [owner]: 'owner', [admin]: 'admin', [member]: 'member', [guest]: 'guest' };

const guestRoom = randomUUID();
const otherRoom = randomUUID();
const projectId = randomUUID();
const taskId = randomUUID();
const otherTaskId = randomUUID();

const orgPage = { id: randomUUID(), slug: `tpl-org-${run}` };
const roomPage = { id: randomUUID(), slug: `tpl-room-${run}` };
const hiddenSpacePage = { id: randomUUID(), slug: `tpl-hidden-space-${run}` };
const hiddenOrgPage = { id: randomUUID(), slug: `tpl-hidden-org-${run}` };
const guestsOwnPage = { id: randomUUID(), slug: `tpl-own-${run}` };
const deletedPage = { id: randomUUID(), slug: `tpl-deleted-${run}` };

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Task Page Links', $2)`, [org, `tpl-${run}`]);
  for (const [id, role] of Object.entries(roles)) {
    await c.query(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
      [id, `tpl-${run}-${role}@test.local`, `TPL ${role} ${run}`],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`,
      [org, id, role],
    );
  }
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES
      ($1, $3, 'tpl guest room', 'private', $4, false),
      ($2, $3, 'tpl other room', 'private', $4, false)`,
    [guestRoom, otherRoom, org, member],
  );
  for (const [room, user] of [[guestRoom, guest], [guestRoom, member], [otherRoom, member], [guestRoom, owner], [guestRoom, admin]]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
  const prefix = `L${run.slice(0, 4).toUpperCase()}`;
  await c.query(
    `INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, $3, $4, 10)`,
    [projectId, org, `tpl ${prefix}`, prefix],
  );
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [projectId, guestRoom]);
  await c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES
      ($1, $3, $4, 1, $5, $7, 'todo'),
      ($2, $3, $4, 2, $6, $7, 'todo')`,
    [taskId, otherTaskId, org, projectId, `tpl task ${run}`, `tpl other task ${run}`, guest],
  );
  await c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, user_id, type, title, slug, content, confidence, is_deleted) VALUES
      ($1, $5, 'org', null, $6, $8, 'fact', 'Company page', $9, 'body', 1, false),
      ($2, $5, 'space', $6, $6, $8, 'fact', 'Guest room page', $10, 'body', 1, false),
      ($3, $5, 'space', $7, $7, $8, 'fact', 'Other room page', $11, 'body', 1, false),
      ($4, $5, 'org', null, null, $8, 'fact', 'Outside company page', $12, 'body', 1, false)`,
    [orgPage.id, roomPage.id, hiddenSpacePage.id, hiddenOrgPage.id, org, guestRoom, otherRoom, member,
      orgPage.slug, roomPage.slug, hiddenSpacePage.slug, hiddenOrgPage.slug],
  );
  await c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, user_id, type, title, slug, content, confidence, is_deleted) VALUES
      ($1, $3, 'user', null, null, $5, 'fact', 'My page', $6, 'body', 1, false),
      ($2, $3, 'space', $4, $4, $5, 'fact', 'Deleted page', $7, 'body', 1, true)`,
    [guestsOwnPage.id, deletedPage.id, org, guestRoom, guest, guestsOwnPage.slug, deletedPage.slug],
  );
});

after(async () => {
  await c.query(`DELETE FROM wiki_citations WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM project_spaces WHERE project_id = $1`, [projectId]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id IN ($1, $2)`, [guestRoom, otherRoom]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.keys(roles)]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: `tpl-${run}-${roles[viewer]}@test.local`, sid: 's', role: roles[viewer] } as never);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  return hono;
}

async function call(viewer: string, method: string, path: string, body?: unknown) {
  const res = await app(viewer).request(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, text, body: json };
}

async function citationsFor(sourceId: string, pageId: string): Promise<string[]> {
  const { rows } = await c.query(
    `SELECT id FROM wiki_citations WHERE source_type = 'task' AND source_id = $1 AND page_id = $2`,
    [sourceId, pageId],
  );
  return rows.map((r) => r.id as string);
}

test('guest cannot link or unlink a readable company page; member can', async () => {
  const postGuest = await call(guest, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: orgPage.slug });
  assert.equal(postGuest.status, 403, postGuest.text);
  assert.equal(postGuest.body?.code, GUEST_ORG_MEMORY_CODE);
  assert.equal(postGuest.body?.error, GUEST_ORG_MEMORY_ERROR);
  assert.deepEqual(await citationsFor(taskId, orgPage.id), []);

  const postMember = await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: orgPage.slug });
  assert.equal(postMember.status, 200, postMember.text);
  const created = await citationsFor(taskId, orgPage.id);
  assert.equal(created.length, 1);
  const citationId = created[0]!;

  const delGuest = await call(guest, 'DELETE', `/api/tasks/${taskId}/wiki-links/${citationId}`);
  assert.equal(delGuest.status, 403, delGuest.text);
  assert.equal(delGuest.body?.code, GUEST_ORG_MEMORY_CODE);
  assert.equal(delGuest.body?.error, GUEST_ORG_MEMORY_ERROR);
  assert.deepEqual(await citationsFor(taskId, orgPage.id), [citationId]);

  const delMember = await call(member, 'DELETE', `/api/tasks/${taskId}/wiki-links/${citationId}`);
  assert.equal(delMember.status, 200, delMember.text);
  assert.deepEqual(await citationsFor(taskId, orgPage.id), []);
});

test('guest and member can both link and unlink a page of the guest room', async () => {
  const postGuest = await call(guest, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: roomPage.slug });
  assert.equal(postGuest.status, 200, postGuest.text);
  const guestLinks = await citationsFor(taskId, roomPage.id);
  assert.equal(guestLinks.length, 1);

  const delGuest = await call(guest, 'DELETE', `/api/tasks/${taskId}/wiki-links/${guestLinks[0]}`);
  assert.equal(delGuest.status, 200, delGuest.text);
  assert.deepEqual(await citationsFor(taskId, roomPage.id), []);

  const postMember = await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: roomPage.slug });
  assert.equal(postMember.status, 200, postMember.text);
  const memberLinks = await citationsFor(taskId, roomPage.id);
  assert.equal(memberLinks.length, 1);

  const delMember = await call(member, 'DELETE', `/api/tasks/${taskId}/wiki-links/${memberLinks[0]}`);
  assert.equal(delMember.status, 200, delMember.text);
  assert.deepEqual(await citationsFor(taskId, roomPage.id), []);
});

test('a page the person cannot see answers 404 on POST and DELETE and leaves the link in place', async () => {
  for (const hidden of [hiddenSpacePage, hiddenOrgPage]) {
    const postHidden = await call(guest, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: hidden.slug });
    assert.equal(postHidden.status, 404, hidden.slug);
    assert.deepEqual(await citationsFor(taskId, hidden.id), []);

    const postMember = await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: hidden.slug });
    assert.equal(postMember.status, 200, hidden.slug);
    const created = await citationsFor(taskId, hidden.id);
    assert.equal(created.length, 1);

    const delHidden = await call(guest, 'DELETE', `/api/tasks/${taskId}/wiki-links/${created[0]}`);
    assert.equal(delHidden.status, 404, hidden.slug);
    assert.deepEqual(delHidden.body, { error: 'Link not found', code: 'NOT_FOUND' });
    assert.deepEqual(await citationsFor(taskId, hidden.id), created);

    const cleanup = await call(member, 'DELETE', `/api/tasks/${taskId}/wiki-links/${created[0]}`);
    assert.equal(cleanup.status, 200, hidden.slug);
  }
});

test('a citation id belonging to another task answers 404 and leaves the row in place', async () => {
  const postOther = await call(member, 'POST', `/api/tasks/${otherTaskId}/wiki-links`, { slug: roomPage.slug });
  assert.equal(postOther.status, 200, postOther.text);
  const created = await citationsFor(otherTaskId, roomPage.id);
  assert.equal(created.length, 1);

  for (const viewer of [guest, member]) {
    const delWrong = await call(viewer, 'DELETE', `/api/tasks/${taskId}/wiki-links/${created[0]}`);
    assert.equal(delWrong.status, 404, viewer);
    assert.deepEqual(delWrong.body, { error: 'Link not found', code: 'NOT_FOUND' });
    assert.deepEqual(await citationsFor(otherTaskId, roomPage.id), created);
  }

  const cleanup = await call(member, 'DELETE', `/api/tasks/${otherTaskId}/wiki-links/${created[0]}`);
  assert.equal(cleanup.status, 200, cleanup.text);
  assert.deepEqual(await citationsFor(otherTaskId, roomPage.id), []);
});

test('the pages linked to a task are listed to everyone who may open them', async () => {
  const listed = async (viewer: string) => {
    const answer = await call(viewer, 'GET', `/api/tasks/${taskId}/wiki-links`);
    assert.equal(answer.status, 200, answer.text);
    return answer.body.wiki_links.map((link: { slug: string }) => link.slug).sort();
  };
  const linked = [orgPage, roomPage, hiddenSpacePage];
  for (const page of linked) assert.equal((await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: page.slug })).status, 200, page.slug);
  try {
    assert.deepEqual(await listed(member), linked.map((page) => page.slug).sort());
    assert.deepEqual(await listed(guest), [orgPage, roomPage].map((page) => page.slug).sort());
  } finally {
    await c.query(`DELETE FROM wiki_citations WHERE source_type = 'task' AND source_id = $1`, [taskId]);
  }
});

test('owners and admins link and unlink a company page, a guest a page of their own', async () => {
  for (const [viewer, page] of [[owner, orgPage], [admin, orgPage], [guest, guestsOwnPage]] as const) {
    const linked = await call(viewer, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: page.slug });
    assert.equal(linked.status, 200, `${roles[viewer]}: ${linked.text}`);
    const [link, ...more] = await citationsFor(taskId, page.id);
    assert.ok(link && more.length === 0, roles[viewer]);
    const removed = await call(viewer, 'DELETE', `/api/tasks/${taskId}/wiki-links/${link}`);
    assert.equal(removed.status, 200, `${roles[viewer]}: ${removed.text}`);
    assert.deepEqual(await citationsFor(taskId, page.id), [], roles[viewer]);
  }
});

test('a deleted page is linked by nobody', async () => {
  for (const viewer of [member, guest]) {
    const answer = await call(viewer, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: deletedPage.slug });
    assert.deepEqual([answer.status, answer.body.code], [404, 'NOT_FOUND'], roles[viewer]);
  }
  assert.deepEqual(await citationsFor(taskId, deletedPage.id), []);
});

test('non-JSON bodies, non-text or empty slugs, and slugs with a zero character get plain refusals in task-then-page order', async () => {
  const sendRaw = async (viewer: string, path: string, rawBody: string) => {
    const res = await app(viewer).request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawBody,
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, text, body: json };
  };

  for (const raw of ['{not json', '', 'null', '[]', '123']) {
    const res = await sendRaw(member, `/api/tasks/${taskId}/wiki-links`, raw);
    assert.equal(res.status, 400, `raw body ${JSON.stringify(raw)}: ${res.text}`);
    assert.equal(res.body?.code, 'VALIDATION_ERROR', raw);
  }

  for (const bad of [{}, { slug: null }, { slug: '' }, { slug: '   ' }, { slug: 123 }, { slug: true }, { slug: ['x'] }, { slug: { a: 1 } }]) {
    const res = await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, bad);
    assert.equal(res.status, 400, `bad slug ${JSON.stringify(bad)}: ${res.text}`);
    assert.deepEqual(res.body, { error: 'slug required', code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
  }

  for (const zeroSlug of ['abc\0def', '\0']) {
    const res = await call(member, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: zeroSlug });
    assert.equal(res.status, 404, `zero char slug ${JSON.stringify(zeroSlug)}: ${res.text}`);
    assert.deepEqual(res.body, { error: 'Wiki page not found', code: 'NOT_FOUND' }, JSON.stringify(zeroSlug));
  }

  // Task visibility still runs before the page check: a hidden task answers Task not found even for a zero-character slug.
  const restrictedTaskId = randomUUID();
  await c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, metadata) VALUES ($1, $2, $3, 3, 'tpl restricted', $4, 'todo', '{"visibility":"restricted"}'::jsonb)`,
    [restrictedTaskId, org, projectId, member],
  );
  const memberZero = await call(member, 'POST', `/api/tasks/${restrictedTaskId}/wiki-links`, { slug: 'abc\0def' });
  assert.equal(memberZero.status, 404, memberZero.text);
  assert.deepEqual(memberZero.body, { error: 'Wiki page not found', code: 'NOT_FOUND' });

  const guestPlain = await call(guest, 'POST', `/api/tasks/${restrictedTaskId}/wiki-links`, { slug: roomPage.slug });
  const guestZero = await call(guest, 'POST', `/api/tasks/${restrictedTaskId}/wiki-links`, { slug: 'abc\0def' });
  const guestUnknown = await call(guest, 'POST', `/api/tasks/${randomUUID()}/wiki-links`, { slug: 'abc\0def' });
  assert.equal(guestZero.status, 404, guestZero.text);
  assert.deepEqual(guestZero.body, { error: 'Task not found', code: 'NOT_FOUND' });
  assert.deepEqual(guestZero.body, guestPlain.body);
  assert.deepEqual(guestZero.body, guestUnknown.body);
});

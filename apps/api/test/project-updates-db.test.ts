// How a project is doing (lib/project-updates.ts): who may post, correct,
// delete and read an update, what a list shows, who a mention tells, and what
// an agent reads.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/project-updates-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import type { DeftyAudience } from '../src/lib/defty-audience.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { humanProjectGet, humanProjectProgress, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { projectProgress } from '../src/lib/mcp-tools/reports.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { projectRoutes } from '../src/routes/projects.js';
import { projectHealthRoutes, projectUpdateRoutes } from '../src/routes/project-updates.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const id = () => randomUUID();
const org = id(), otherOrg = id();
const tag = org.slice(0, 6);
const P = { owner: id(), admin: id(), lead: id(), member: id(), guest: id(), guestLead: id(), left: id(), agent: id(), employeeUser: id(), outsider: id(), scoped: id(), tasked: id(), named: id(), wasMember: id() };
const scopedEmployee = id(), defty = id();
const room = id(), hallway = id();
const openTask = id(), closedTask = id(), ownTask = id(), oldTask = id();
const project = id(), closedProject = id(), guestLed = id(), agentLed = id(), archived = id(), deleted = id(), elsewhere = id();

function as(userId: string, orgId = org) {
  const app = new Hono();
  // The session claims owner: only org_members counts.
  app.use('*', async (ctx, next) => { ctx.set('user', { id: userId, org_id: orgId, email: 'x@test.local', sid: 's', role: 'owner' } as never); await next(); });
  app.route('/api/projects', projectRoutes);
  app.route('/api/projects', projectUpdateRoutes);
  app.route('/api/project-health', projectHealthRoutes);
  app.route('/api/inbox', inboxRoutes);
  app.route('/api/attention', attentionRoutes);
  return app;
}
async function call(user: string, method: string, path: string, body?: unknown, options: { org?: string; key?: string } = {}) {
  const res = await as(user, options.org).request(path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json', ...(options.key ? { 'Idempotency-Key': options.key } : {}) },
  });
  return { status: res.status, body: await res.json() as any };
}
const at = (where: string, update = '') => `/api/projects/${where}/updates${update && `/${update}`}`;
const post = (user: string, health = 'on_track', note = '', where = project, options = {}) => call(user, 'POST', at(where), { health, note }, options);
const list = (user: string, where = project, options: { org?: string; cursor?: string } = {}) =>
  call(user, 'GET', at(where) + (options.cursor ? `?cursor=${options.cursor}` : ''), undefined, options);
const marks = async (user: string, orgId = org) => (await call(user, 'GET', '/api/project-health', undefined, { org: orgId })).body.projects as any[];
const mark = async (user: string, where = project) => (await marks(user)).find((row) => row.project_id === where)?.health ?? null;
/** What the Inbox page lists. */
const entries = async (user: string) => (await call(user, 'GET', '/api/attention')).body.items.map((item: any) => item.title) as string[];
const notices = () => q(`SELECT * FROM notifications WHERE org_id = $1 ORDER BY created_at`, [org]);

/** The text of every statement while `run` goes on; `after` is awaited when each has ended. */
async function statements(run: () => Promise<unknown>, after?: (text: string) => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const query = pg.Client.prototype.query as any;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    if (this === c) return query.apply(this, args);
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    seen.push(text);
    if (!after) return query.apply(this, args);
    // The pool hands a callback on; a transaction awaits a promise.
    const done = args.at(-1);
    if (typeof done === 'function') return query.apply(this, [...args.slice(0, -1), (...answer: unknown[]) => { void after(text).finally(() => done(...answer)); }]);
    return query.apply(this, args).then(async (result: unknown) => { await after(text); return result; });
  } as any;
  try { await run(); } finally { pg.Client.prototype.query = query; }
  return seen;
}

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Health', $2), ($3, 'Elsewhere', $4)`, [org, `health-${tag}`, otherOrg, `health-x-${tag}`]);
  const people: Array<[string, string, string, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', 'human', org], [P.admin, 'Ada Admin', 'admin', 'human', org], [P.lead, 'Lena Lead', 'member', 'human', org],
    [P.member, 'Mo Member', 'member', 'human', org], [P.guest, 'Gus Guest', 'guest', 'human', org], [P.guestLead, 'Gil Guestlead', 'guest', 'human', org],
    [P.left, 'Lee Left', 'admin', 'human', org], [P.agent, 'Rob Agent', 'admin', 'agent', org], [P.employeeUser, 'Emp Loyee', 'admin', 'human', org],
    [P.outsider, 'Otto Outsider', 'owner', 'human', otherOrg], [P.scoped, 'Sky Scoped', 'member', 'agent', org],
    [P.tasked, 'Tess Tasked', 'guest', 'human', org], [P.named, 'Nia Named', 'guest', 'human', org], [P.wasMember, 'Wes Wasmember', 'member', 'human', org],
  ];
  for (const [who, name, role, kind, where] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [who, `${name.split(' ')[0]!.toLowerCase()}-${tag}@test.local`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [where, who, role, who !== P.left]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by) VALUES ($1, $2, $3, 'Emp Loyee', $4, 'custom', 'x', 'x', $5)`, [id(), org, P.employeeUser, `emp-${tag}`, P.owner]);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by, project_ids) VALUES ($1, $2, $3, 'Sky Scoped', $4, 'custom', 'x', 'x', $5, $6)`, [scopedEmployee, org, P.scoped, `sky-${tag}`, P.owner, [project]]);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by, runtime_kind, is_byoa, is_deleted) VALUES ($1, $2, $3, 'Defty', $4, 'custom', 'x', 'x', $5, $6, false, true)`, [defty, org, P.agent, DEFTY_SYSTEM_EMPLOYEE_SLUG, P.owner, DEFTY_SYSTEM_RUNTIME_KIND]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'shared', 'private', $4), ($2, $3, 'hallway', 'private', $4)`, [room, hallway, org, P.owner]);
  for (const [where, who] of [[room, P.guest], [room, P.lead], [room, P.left], [hallway, P.guestLead]]) await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [where, who]);
  for (const [where, name, prefix, own, lead, old, gone] of [
    [project, 'Launch', 'HEA', org, P.lead, false, false], [closedProject, 'Board room', 'HEB', org, P.lead, false, false],
    [guestLed, 'Guest led', 'HEC', org, P.guestLead, false, false], [agentLed, 'Agent led', 'HED', org, P.agent, false, false],
    [archived, 'Old', 'HEE', org, P.lead, true, false], [deleted, 'Gone', 'HEF', org, P.lead, false, true], [elsewhere, 'Other', 'HEA', otherOrg, P.outsider, false, false],
  ]) await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [where, own, name, prefix, lead, old, gone]);
  for (const where of [project, archived, deleted]) await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [where, room]);
  for (const [task, where, title] of [[openTask, project, 'Print posters'], [closedTask, closedProject, 'Fire the vendor']]) {
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, $4, $5)`, [task, org, where, title, P.owner]);
  }
  for (const [task, number, title, who] of [[ownTask, 2, 'Fold flyers', P.tasked], [oldTask, 3, 'Book the hall', P.wasMember]]) {
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [task, org, project, number, title, P.owner, who]);
  }
});

async function clear() {
  for (const table of ['notifications', 'attention_events', 'attention_items', 'project_updates', 'native_create_requests', 'job_queue']) {
    await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]).catch((error) => { if (error.code !== '42703') throw error; });
  }
  await q(`UPDATE projects SET lead_id = $2, is_archived = false WHERE id = $1`, [project, P.lead]);
  await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [P.lead]);
}
beforeEach(clear);
after(async () => {
  await clear();
  await q(`DELETE FROM project_spaces WHERE project_id = ANY($1::text[])`, [[project, archived, deleted]]);
  await q(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await q(`DELETE FROM projects WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [[room, hallway]]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await q(`DELETE FROM agent_employees WHERE org_id = $1`, [org]);
  await q(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(P)]);
  await c.end();
  await closeDb();
});

test('the lead, an owner and an admin post; nobody else does', async () => {
  for (const user of [P.lead, P.owner, P.admin]) {
    const made = await post(user, 'at_risk', '<p>Two <strong>days</strong> late</p>');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.update.health, 'at_risk');
    assert.equal(made.body.update.note, '<p>Two <strong>days</strong> late</p>');
    assert.equal(made.body.update.author_id, user);
    assert.equal((await list(user)).body.can_post, true);
  }
  for (const user of [P.member, P.guest, P.agent, P.employeeUser]) {
    const refused = await post(user);
    assert.deepEqual([refused.status, refused.body.code], [403, 'FORBIDDEN']);
    assert.equal((await list(user)).body.can_post, false);
  }
  // Leading a project does not let a guest or an agent post.
  assert.equal((await post(P.guestLead, 'on_track', '', guestLed)).status, 403);
  assert.equal((await list(P.guestLead, guestLed)).body.can_post, false);
  assert.equal((await post(P.agent, 'on_track', '', agentLed)).status, 403);
  for (const [user, where] of [[P.left, org], [P.outsider, otherOrg], [P.outsider, org]] as const) {
    assert.deepEqual([(await post(user, 'on_track', '', project, { org: where })).status], [404]);
  }
  assert.equal((await q('SELECT count(*)::int AS n FROM project_updates WHERE org_id = $1', [org]))[0].n, 3);
});

test('everyone who may read the updates of a project does, and nobody else', async () => {
  await post(P.lead, 'on_track', '<p>All good</p>');
  await post(P.lead, 'off_track', '<p>Secret</p>', closedProject);
  for (const user of [P.owner, P.admin, P.lead, P.member, P.guest, P.agent]) {
    const read = await list(user);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.updates.map((u: any) => [u.health, u.note, u.author_name]), [['on_track', '<p>All good</p>', 'Lena Lead']]);
    assert.equal(await mark(user), 'on_track');
  }
  // The guest shares no room with the other project.
  assert.equal((await list(P.guest, closedProject)).status, 404);
  assert.deepEqual((await marks(P.guest)).map((row) => row.project_id), [project]);
  assert.equal((await list(P.guestLead)).status, 404);
  for (const [user, where] of [[P.left, org], [P.outsider, org], [P.outsider, otherOrg]] as const) {
    assert.equal((await list(user, project, { org: where })).status, 404);
    assert.deepEqual(await marks(user, where), []);
  }
  assert.equal((await list(P.owner, deleted)).status, 404);
});

test('a guest reads the name of the writer only when they share a room', async () => {
  await post(P.owner);
  const [seen] = (await list(P.guest)).body.updates;
  assert.deepEqual([seen.author_name, seen.author_id, seen.author_avatar], ['A collaborator', null, null]);
  assert.equal((await list(P.member)).body.updates[0].author_name, 'Olive Owner');
});

test('what is sent is checked', async () => {
  for (const body of [{}, { health: 'green' }, { health: 'on_track', note: 4 }, { health: 'on_track', extra: 1 }, { health: 'on_track', note: 'a\u0000b' }]) {
    assert.deepEqual([(await call(P.lead, 'POST', at(project), body)).status], [400]);
  }
  const long = await post(P.lead, 'on_track', `<p>${'a'.repeat(2001)}</p>`);
  assert.deepEqual([long.status, long.body.code], [400, 'TEXT_TOO_LONG']);
  assert.equal((await post(P.lead, 'on_track', `<p><em>${'a'.repeat(2000)}</em></p>`)).status, 201);
  assert.equal((await post(P.lead, 'on_track', '<p></p>')).body.update.note, '');
  assert.equal((await list(P.lead, project, { cursor: 'nothing' })).status, 400);
});

test('the same post sent twice is made once', async () => {
  const key = id();
  const [first, second] = [await post(P.lead, 'on_track', '<p>Once</p>', project, { key }), await post(P.lead, 'on_track', '<p>Once</p>', project, { key })];
  assert.deepEqual([first.status, second.status], [201, 200]);
  assert.equal(first.body.update.id, second.body.update.id);
  assert.equal((await list(P.lead)).body.updates.length, 1);
});

test('earlier updates come newest first, in pages', async () => {
  for (let i = 0; i < 45; i += 1) {
    // Pairs share a time: none may be left out or shown twice at a page's end.
    await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health, note, created_at) VALUES ($1, $2, $3, $4, 'on_track', $5, now() - make_interval(hours => $6))`, [id(), org, project, P.lead, String(i), Math.floor(i / 2)]);
  }
  const seen: any[] = [];
  let cursor: string | undefined;
  const sizes: number[] = [];
  do {
    const page = (await list(P.guest, project, { cursor })).body;
    seen.push(...page.updates); sizes.push(page.updates.length);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  assert.deepEqual(sizes, [20, 20, 5]);
  assert.equal(new Set(seen.map((u) => u.id)).size, 45);
  assert.deepEqual(seen.map((u) => Date.parse(u.created_at)), seen.map((u) => Date.parse(u.created_at)).sort((a, b) => b - a));
  // A cursor of another project names nothing here.
  const other = (await post(P.lead, 'on_track', '', closedProject)).body.update.id;
  assert.equal((await list(P.owner, project, { cursor: other })).status, 400);
});

test('only the writer corrects an update, and it then says so', async () => {
  const { update } = (await post(P.lead, 'on_track', '<p>Fine</p>')).body;
  assert.deepEqual([update.edited, update.can_edit, update.can_delete], [false, true, true]);
  const same = await call(P.lead, 'PATCH', at(project, update.id), { health: 'on_track', note: '<p>Fine</p>' });
  assert.deepEqual([same.status, same.body.update.edited], [200, false], 'nothing changed');
  const fixed = await call(P.lead, 'PATCH', at(project, update.id), { health: 'at_risk', note: '<p>Late</p>' });
  assert.deepEqual([fixed.status, fixed.body.update.edited, fixed.body.update.created_at], [200, true, update.created_at]);
  assert.equal(await mark(P.member), 'at_risk');
  for (const user of [P.owner, P.admin, P.member, P.guest, P.agent, P.employeeUser]) {
    assert.equal((await call(user, 'PATCH', at(project, update.id), { health: 'off_track', note: '' })).status, 403);
    assert.equal((await list(user)).body.updates[0].can_edit, false);
  }
  for (const [user, where] of [[P.left, org], [P.outsider, otherOrg]] as const) {
    assert.equal((await call(user, 'PATCH', at(project, update.id), { health: 'off_track', note: '' }, { org: where })).status, 404);
  }
  assert.equal((await call(P.lead, 'PATCH', at(closedProject, update.id), { health: 'off_track', note: '' })).status, 404, 'the update of another project');
  assert.equal((await call(P.lead, 'PATCH', at(project, update.id), { health: 'on_track', note: 'a'.repeat(2001) })).status, 400);
  assert.equal(await mark(P.member), 'at_risk');
});

test('the writer, an owner or an admin deletes one, and the mark follows the one before', async () => {
  const [first, second, third] = [await post(P.lead, 'off_track'), await post(P.lead, 'at_risk'), await post(P.lead, 'on_track')].map((made) => made.body.update.id);
  for (const user of [P.member, P.guest, P.agent, P.employeeUser]) assert.equal((await call(user, 'DELETE', at(project, third))).status, 403);
  for (const [user, where] of [[P.left, org], [P.outsider, otherOrg]] as const) assert.equal((await call(user, 'DELETE', at(project, third), undefined, { org: where })).status, 404);
  assert.equal(await mark(P.guest), 'on_track');
  assert.equal((await call(P.lead, 'DELETE', at(project, third))).status, 200);
  assert.equal(await mark(P.guest), 'at_risk');
  assert.equal((await call(P.lead, 'DELETE', at(project, third))).status, 404);
  assert.equal((await call(P.lead, 'PATCH', at(project, third), { health: 'on_track', note: '' })).status, 404);
  // The admin's own update is not the lead's to delete.
  const byAdmin = (await post(P.admin)).body.update.id;
  assert.equal((await call(P.lead, 'DELETE', at(project, byAdmin))).status, 403);
  assert.equal((await call(P.owner, 'DELETE', at(project, byAdmin))).status, 200);
  assert.equal((await call(P.admin, 'DELETE', at(project, second))).status, 200);
  assert.equal(await mark(P.guest), 'off_track');
  assert.equal((await call(P.owner, 'DELETE', at(project, first))).status, 200);
  assert.equal(await mark(P.guest), null);
  assert.deepEqual((await list(P.guest)).body.updates, []);
});

test('whoever stops being the lead posts no more, and what they wrote stays', async () => {
  const { update } = (await post(P.lead, 'at_risk', '<p>Mine</p>')).body;
  await q(`UPDATE projects SET lead_id = $2 WHERE id = $1`, [project, P.member]);
  assert.equal((await post(P.lead)).status, 403);
  assert.equal((await list(P.lead)).body.can_post, false);
  assert.equal((await post(P.member, 'on_track')).status, 201);
  const mine = async () => (await list(P.lead)).body.updates.find((row: any) => row.id === update.id);
  assert.deepEqual([(await mine()).can_edit, (await mine()).can_delete], [false, false]);
  for (const [method, body] of [['PATCH', { health: 'on_track', note: '' }], ['DELETE', undefined]] as const) {
    const refused = await call(P.lead, method, at(project, update.id), body);
    assert.deepEqual([refused.status, refused.body.code], [403, 'FORBIDDEN'], method);
  }
  assert.deepEqual([(await mine()).health, (await mine()).note, (await mine()).edited], ['at_risk', '<p>Mine</p>', false]);
  // The lead again: theirs to correct again.
  await q(`UPDATE projects SET lead_id = $2 WHERE id = $1`, [project, P.lead]);
  assert.deepEqual([(await mine()).can_edit, (await mine()).can_delete], [true, true]);
  assert.equal((await call(P.lead, 'PATCH', at(project, update.id), { health: 'at_risk', note: '<p>Mine still</p>' })).status, 200);
  // Made a guest: no more changes either.
  await q(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [P.lead]);
  assert.equal((await call(P.lead, 'PATCH', at(project, update.id), { health: 'on_track', note: '' })).status, 403);
  assert.equal((await call(P.lead, 'DELETE', at(project, update.id))).status, 403);
});

test('an admin who becomes a member corrects and deletes nothing in a project they do not lead', async () => {
  const { update } = (await post(P.admin, 'at_risk', '<p>Mine</p>')).body;
  await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [P.admin]);
  try {
    assert.equal((await call(P.admin, 'PATCH', at(project, update.id), { health: 'on_track', note: '' })).status, 403);
    assert.equal((await call(P.admin, 'DELETE', at(project, update.id))).status, 403);
    assert.equal(await mark(P.member), 'at_risk');
  } finally {
    await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [P.admin]);
  }
});

test('what someone wrote stays when they leave, and can still be deleted', async () => {
  const { update } = (await post(P.lead, 'at_risk', '<p>Mine</p>')).body;
  await q(`DELETE FROM org_members WHERE user_id = $1`, [P.lead]);
  try {
    assert.equal((await call(P.lead, 'DELETE', at(project, update.id))).status, 404);
    assert.equal((await list(P.member)).body.updates[0].author_name, 'Lena Lead');
    assert.equal((await call(P.admin, 'DELETE', at(project, update.id))).status, 200);
  } finally {
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, P.lead]);
  }
});

test('the database refuses an update that crosses workspaces', async () => {
  const insert = (where: string, who: string, deletedBy: string | null = null) => q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health, deleted_by, deleted_at) VALUES ($1, $2, $3, $4, 'on_track', $5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() END)`, [id(), org, where, who, deletedBy]);
  await assert.rejects(insert(elsewhere, P.lead), /is not in workspace/);
  await assert.rejects(insert(project, P.outsider), /is not in workspace/);
  await assert.rejects(insert(project, P.lead, P.outsider), /is not in workspace/);
});

test('an archived project is read, and takes no new update', async () => {
  await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health, note) VALUES ($1, $2, $3, $4, 'on_track', '<p>Done</p>')`, [id(), org, archived, P.lead]);
  const read = (await list(P.guest, archived)).body;
  assert.deepEqual([read.updates.length, read.can_post], [1, false]);
  for (const user of [P.lead, P.owner]) {
    const refused = await post(user, 'on_track', '', archived);
    assert.deepEqual([refused.status, refused.body.code], [409, 'PROJECT_ARCHIVED']);
    assert.equal((await list(user, archived)).body.can_post, false);
  }
  assert.equal((await post(P.owner, 'on_track', '', deleted)).status, 404);
});

test('an update of an archived project is corrected by nobody, tells nobody new, and an owner or admin deletes it', async () => {
  const byLead = (await post(P.lead, 'at_risk', '<p>Late</p>')).body.update.id, byOwner = (await post(P.owner, 'on_track', '<p>Fine</p>')).body.update.id;
  await q(`UPDATE projects SET is_archived = true WHERE id = $1`, [project]);
  const note = `<p>[[deft:person:${P.member}]]</p>`;
  for (const [user, update] of [[P.lead, byLead], [P.owner, byOwner]] as const) {
    const refused = await call(user, 'PATCH', at(project, update), { health: 'off_track', note });
    assert.deepEqual([refused.status, refused.body.code], [409, 'PROJECT_ARCHIVED']);
  }
  assert.equal((await call(P.member, 'PATCH', at(project, byLead), { health: 'off_track', note })).status, 403);
  assert.equal((await notices()).length, 0);
  const may = async (user: string) => (await list(user)).body.updates.map((row: any) => [row.id, row.health, row.edited, row.can_edit, row.can_delete]);
  assert.deepEqual(await may(P.lead), [[byOwner, 'on_track', false, false, false], [byLead, 'at_risk', false, false, false]]);
  assert.deepEqual(await may(P.owner), [[byOwner, 'on_track', false, false, true], [byLead, 'at_risk', false, false, true]]);
  const kept = await call(P.lead, 'DELETE', at(project, byLead));
  assert.deepEqual([kept.status, kept.body.code], [409, 'PROJECT_ARCHIVED']);
  assert.equal((await call(P.admin, 'DELETE', at(project, byLead))).status, 200);
  assert.equal((await call(P.owner, 'DELETE', at(project, byOwner))).status, 200);
  assert.deepEqual((await list(P.member)).body.updates, []);
});

test('the marks leave out archived projects and read one update for each project', async () => {
  await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health) VALUES ($1, $2, $3, $4, 'on_track')`, [id(), org, archived, P.lead]);
  await post(P.lead, 'off_track');
  await post(P.lead, 'at_risk');
  await post(P.lead, 'off_track', '', closedProject);
  const seen = await statements(async () => {
    assert.deepEqual((await marks(P.owner)).map((row) => [row.project_id, row.health]).sort(), [[project, 'at_risk'], [closedProject, 'off_track']].sort());
  });
  const reads = seen.filter((text) => text.includes('project_updates'));
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, /join lateral[\s\S]*limit/i);
  assert.deepEqual((await marks(P.guest)).map((row) => row.project_id), [project]);
});

test('the list of projects gives each reader the newest update and the right to post as the page of updates does', async () => {
  await post(P.lead, 'on_track', '<p>First</p>');
  const byLead = (await post(P.lead, 'at_risk', '<p>Second</p>')).body.update.id;
  await call(P.lead, 'PATCH', at(project, byLead), { health: 'off_track', note: '<p>Corrected</p>' });
  const gone = (await post(P.owner, 'on_track', '<p>Deleted</p>')).body.update.id;
  await call(P.owner, 'DELETE', at(project, gone));
  // Written by somebody the guest of the room shares no room with.
  await post(P.admin, 'on_track', '<p>From outside</p>', guestLed);
  await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health) VALUES ($1, $2, $3, $4, 'on_track')`, [id(), org, archived, P.owner]);
  await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health) VALUES ($1, $2, $3, $4, 'on_track')`, [id(), otherOrg, elsewhere, P.outsider]);
  let compared = 0;
  const check = async (people: string[], orgId = org) => {
    for (const user of people) {
      const rows = (await call(user, 'GET', '/api/projects?include_archived=true', undefined, { org: orgId })).body as any[];
      const marked = new Map((await marks(user, orgId)).map((row) => [row.project_id, row]));
      for (const row of rows) {
        const page = await list(user, row.id, { org: orgId });
        const [newest] = page.status === 200 ? page.body.updates : [];
        assert.deepEqual([row.newest_update, row.can_post_update], [
          newest ? { id: newest.id, health: newest.health, note: newest.note, created_at: newest.created_at, edited_at: row.newest_update?.edited_at, author_id: newest.author_id, author_name: newest.author_name } : null,
          page.status === 200 && page.body.can_post,
        ], `${row.name} for ${user}`);
        assert.equal(row.newest_update !== null && row.newest_update.edited_at !== null, newest?.edited ?? false);
        assert.ok(!('newest' in row));
        if (!row.is_archived) {
          assert.deepEqual(marked.get(row.id), newest && { project_id: row.id, health: newest.health, created_at: newest.created_at, edited_at: row.newest_update.edited_at });
          compared += 1;
        }
      }
    }
  };
  await check([P.owner, P.admin, P.lead, P.member, P.guest, P.guestLead, P.left, P.agent, P.employeeUser, P.scoped, P.tasked]);
  await check([P.outsider], otherOrg);
  assert.ok(compared >= 25, `${compared} compared`);
  const row = async (user: string, where: string) => (await call(user, 'GET', '/api/projects?include_archived=true')).body.find((one: any) => one.id === where);
  assert.deepEqual([(await row(P.guestLead, guestLed)).newest_update.author_id, (await row(P.guestLead, guestLed)).newest_update.author_name], [null, 'A collaborator']);
  assert.equal((await row(P.guest, project)).newest_update.author_name, 'Lena Lead');
  assert.equal((await row(P.owner, project)).newest_update.note, '<p>Corrected</p>');
  for (const [user, where, may] of [[P.owner, project, true], [P.lead, project, true], [P.member, project, false], [P.guestLead, guestLed, false], [P.agent, agentLed, false],
    [P.employeeUser, project, false], [P.owner, archived, false]] as const) assert.equal((await row(user, where)).can_post_update, may, `${user} ${where}`);
});

test('every read of the updates names the workspace, the start of a page too', async () => {
  for (let i = 0; i < 21; i += 1) await q(`INSERT INTO project_updates (id, org_id, project_id, author_id, health) VALUES ($1, $2, $3, $4, 'on_track')`, [id(), org, project, P.lead]);
  const cursor = (await list(P.lead)).body.next_cursor;
  const seen = await statements(async () => assert.equal((await list(P.lead, project, { cursor })).body.updates.length, 1));
  const [page] = seen.filter((text) => text.includes('page_start'));
  assert.match(page!, /page_start\.org_id = \$/);
});

test('a mention tells people who can read the update, once, and nobody else', async () => {
  const chip = (who: string) => `[[deft:person:${who}]]`;
  const note = `<p>${chip(P.member)} ${chip(P.guest)} ${chip(P.guestLead)} ${chip(P.left)} ${chip(P.outsider)} ${chip(P.agent)} ${chip(P.employeeUser)} ${chip(P.lead)} @Ada Admin and @Mo Member</p>`;
  const { update } = (await post(P.lead, 'at_risk', note)).body;
  const told = await notices();
  assert.deepEqual(told.map((n) => n.user_id).sort(), [P.member, P.guest, P.admin].sort());
  for (const n of told) {
    assert.deepEqual([n.type, n.title, n.link], ['mention', 'Lena Lead mentioned you in an update on Launch', `/tasks?project=${project}&updates=open`]);
    assert.ok(!n.body.includes('late'));
  }
  for (const who of [P.member, P.guest, P.admin]) assert.deepEqual(await entries(who), ['Lena Lead mentioned you in an update on Launch']);
  assert.deepEqual(await entries(P.guestLead), []);
  // Noted by 172 as a mention in a message, and closed when its message was not found: it is back.
  await q(`UPDATE attention_items SET source_type = 'message', state = 'resolved', resolution = 'source_access_removed', resolved_at = now()
    WHERE org_id = $1 AND user_id = $2`, [org, P.member]);
  assert.deepEqual(await entries(P.member), ['Lena Lead mentioned you in an update on Launch']);
  // A correction tells only the people it adds.
  await call(P.lead, 'PATCH', at(project, update.id), { health: 'at_risk', note: `${note}<p>${chip(P.owner)}</p>` });
  assert.deepEqual((await notices()).slice(3).map((n) => n.user_id), [P.owner]);
});

test('a correction reads the people once, and tells only those who are still active', async () => {
  const chip = (who: string) => `[[deft:person:${who}]]`;
  const { update } = (await post(P.lead, 'at_risk', `<p>${chip(P.admin)}</p>`)).body;
  const people = (text: string) => /select "users"\."id", "users"\."name", "users"\."email"/.test(text);
  let left = false;
  try {
    const seen = await statements(
      () => call(P.lead, 'PATCH', at(project, update.id), { health: 'at_risk', note: `<p>${chip(P.admin)} ${chip(P.member)} ${chip(P.owner)}</p>` }),
      // The member leaves right after the names were read.
      async (text) => { if (people(text) && !left) { left = true; await q(`UPDATE org_members SET is_active = false WHERE user_id = $1`, [P.member]); } });
    assert.equal(seen.filter(people).length, 1);
    assert.deepEqual((await notices()).map((n) => n.user_id), [P.admin, P.owner]);
  } finally {
    await q(`UPDATE org_members SET is_active = true WHERE user_id = $1`, [P.member]);
  }
});

const appCtx = (user: string) => ({ org_id: org, user_id: user, scopes: ['read:workspace', 'read:tasks'], role: 'member' }) as unknown as HumanToolContext;
const answer = (result: any) => JSON.parse(result.content[0].text);
const roomOf = (...readers: string[]): DeftyAudience => ({
  orgId: org, conversationId: hallway, askerId: P.member, shared: true, readerIds: [P.member, ...readers].sort(), narrowReaderIds: [...readers].sort(), agentProjectScopes: [],
});

/** The updates of `where` in every place that shows them to `user`, or in an answer `user` also reads. */
async function everywhere(user: string, where = project) {
  const page = await list(user, where);
  const row = (await call(user, 'GET', '/api/projects')).body.find((one: any) => one.id === where);
  const progress = async (asker: string, audience?: DeftyAudience) =>
    (await executeToolCall('get_project_progress', { project_id: where }, org, asker, audience?.conversationId, undefined, undefined, audience)).result as any;
  const byAgent = await projectProgress({ project_id: where },
    { org_id: org, employee_id: scopedEmployee, employee_slug: `sky-${tag}`, room: { audience: roomOf(user), lookups: 'members' } } as unknown as ToolContext);
  return {
    name: row?.name, page: [page.status, page.body], mark: (await marks(user)).filter((one) => one.project_id === where),
    line: [row?.newest_update, row?.can_post_update], asked: (await progress(user)).latest_update, inARoom: (await progress(P.member, roomOf(user))).latest_update,
    byAgent: byAgent.isError ? byAgent.content[0]!.text : answer(byAgent).latest_update, app: answer(await humanProjectGet({ project_id: where }, appCtx(user))).latest_update,
    appProgress: answer(await humanProjectProgress({ project_id: where }, appCtx(user))).latest_update,
    appList: answer(await humanProjectProgress({}, appCtx(user))).projects.find((one: any) => one.project.id === where)?.latest_update,
  };
}
const NONE = {
  name: 'Launch', page: [200, { updates: [], next_cursor: null, can_post: false, archived: false }], mark: [], line: [null, false], asked: null, inARoom: null,
  byAgent: null, app: null, appProgress: null, appList: null,
};
/** How many of the places above show the update that says `word`. */
const showing = (found: Record<string, unknown>, word: string) => Object.entries(found).filter(([, value]) => JSON.stringify(value ?? null).includes(word)).map(([place]) => place).sort();
const PLACES = ['app', 'appList', 'appProgress', 'asked', 'byAgent', 'inARoom', 'line', 'page'];

test('a guest reads the updates where a room of theirs is linked or they lead, and with a task alone finds none in any place', async () => {
  const before = await everywhere(P.tasked);
  assert.deepEqual(before, NONE, 'a project without updates');
  const made = [(await post(P.lead, 'on_track', '<p>Printing began</p>')).body.update.id, (await post(P.owner, 'off_track', `<p>Printing stopped [[deft:person:${P.tasked}]]</p>`)).body.update.id];
  await post(P.owner, 'at_risk', '<p>Printing in the led one</p>', guestLed);
  for (const [user, where] of [[P.guest, project], [P.guestLead, guestLed], [P.member, project], [P.owner, project]] as const) {
    const found = await everywhere(user, where);
    // An employee limited to one project answers for no other.
    if (where !== project) assert.equal(found.byAgent, 'Project not found');
    assert.deepEqual(showing(found, 'Printing'), where === project ? PLACES : PLACES.filter((place) => place !== 'byAgent'));
    assert.equal(found.mark.length, 1);
  }
  assert.deepEqual(await everywhere(P.tasked), before, 'the same as without updates');
  // Knowing the id of one changes nothing.
  const unknown = id();
  for (const known of made) {
    for (const [method, body] of [['PATCH', { health: 'on_track', note: '' }], ['DELETE', undefined]] as const) {
      assert.deepEqual(await call(P.tasked, method, at(project, known), body), await call(P.tasked, method, at(project, unknown), body));
      assert.equal((await call(P.tasked, method, at(project, known), body)).status, 404);
    }
    assert.deepEqual(await list(P.tasked, project, { cursor: known }), await list(P.tasked, project, { cursor: unknown }));
  }
  assert.equal((await post(P.tasked)).status, 403);
  // One such guest among the readers of an answer is enough.
  const both = (await executeToolCall('get_project_progress', { project_id: project }, org, P.member, hallway, undefined, undefined, roomOf(P.guest, P.tasked))).result as any;
  assert.deepEqual([both.project_name, both.latest_update], ['Launch', null]);
  // With them in the room of a linked project, the answer there has the update again.
  await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, P.tasked]);
  try {
    assert.deepEqual(showing(await everywhere(P.tasked), 'Printing'), PLACES);
  } finally {
    await q(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, P.tasked]);
  }
  assert.deepEqual(await everywhere(P.tasked), before);
});

test('a guest named on a task later, one taken out of the room, and a member who is back as a guest find none', async () => {
  await post(P.lead, 'at_risk', '<p>Printing is late</p>');
  assert.deepEqual([(await list(P.named)).status, await marks(P.named)], [404, []]);
  assert.deepEqual(showing(await everywhere(P.wasMember), 'Printing'), PLACES);
  assert.deepEqual(showing(await everywhere(P.guest), 'Printing'), PLACES);
  await q(`UPDATE tasks SET assignee_id = $2 WHERE id = $1`, [openTask, P.named]);
  await q(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [P.wasMember]);
  await q(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, P.guest]);
  await q(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [ownTask, P.guest]);
  try {
    for (const user of [P.named, P.wasMember, P.guest]) assert.deepEqual(await everywhere(user), NONE);
  } finally {
    await q(`UPDATE tasks SET assignee_id = NULL WHERE id = $1`, [openTask]);
    await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [P.wasMember]);
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, P.guest]);
    await q(`DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2`, [ownTask, P.guest]);
  }
});

test('a mention in an update tells the guests who can read it, and its notice stays only as long as they can', async () => {
  const chip = (who: string) => `[[deft:person:${who}]]`;
  await post(P.lead, 'at_risk', `<p>${chip(P.guest)} ${chip(P.tasked)} @Tess Tasked</p>`);
  await post(P.owner, 'at_risk', `<p>${chip(P.guestLead)} ${chip(P.tasked)}</p>`, guestLed);
  assert.deepEqual((await notices()).map((n) => n.user_id).sort(), [P.guest, P.guestLead].sort());
  const inbox = async () => [(await call(P.guest, 'GET', '/api/inbox')).body.items.length, (await call(P.guest, 'GET', '/api/inbox?count_only=1')).body.unread_count];
  assert.deepEqual(await inbox(), [1, 1]);
  assert.equal((await entries(P.guest)).length, 1);
  await q(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, P.guest]);
  await q(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [ownTask, P.guest]);
  try {
    // They still see the project through their task, and its other notices.
    assert.equal((await everywhere(P.guest)).name, 'Launch');
    assert.deepEqual(await inbox(), [0, 0]);
    assert.deepEqual(await entries(P.guest), []);
    await q(`INSERT INTO notifications (id, org_id, user_id, type, title, link, metadata) VALUES ($1, $2, $3, 'task_updated', 'Moved', $4, $5)`,
      [id(), org, P.guest, `/tasks?project=${project}`, JSON.stringify({ project_id: project })]);
    assert.deepEqual(await inbox(), [1, 1]);
  } finally {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, P.guest]);
    await q(`DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2`, [ownTask, P.guest]);
  }
  assert.deepEqual(await inbox(), [2, 2]);
});

test('a guest who loses the project loses its updates, its mark and the notice of the mention', async () => {
  await post(P.lead, 'at_risk', `<p>[[deft:person:${P.guest}]] please look</p>`);
  const inbox = async () => (await call(P.guest, 'GET', '/api/inbox')).body.items.map((item: any) => item.title);
  assert.deepEqual(await inbox(), ['Lena Lead mentioned you in an update on Launch']);
  assert.deepEqual(await entries(P.guest), ['Lena Lead mentioned you in an update on Launch']);
  assert.equal(await mark(P.guest), 'at_risk');
  await q(`DELETE FROM project_spaces WHERE project_id = $1`, [project]);
  try {
    assert.equal((await list(P.guest)).status, 404);
    assert.deepEqual(await marks(P.guest), []);
    assert.deepEqual(await inbox(), []);
    assert.deepEqual(await entries(P.guest), []);
    assert.equal((await call(P.guest, 'GET', '/api/inbox?count_only=1')).body.unread_count, 0);
  } finally {
    await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
  }
});

test('people of the project get no notice of an update that names nobody', async () => {
  await post(P.owner, 'off_track', '<p>Late</p>');
  assert.equal((await notices()).length, 0);
});

test('an agent reads the newest update in project progress, held to who asked and who reads', async () => {
  await post(P.owner, 'on_track', '<p>Old</p>');
  await post(P.owner, 'at_risk', `<p>Waiting for <strong>legal</strong> and [[deft:person:${P.member}]]</p>`);
  const progress = async (user: string, where: string, audience?: DeftyAudience) =>
    (await executeToolCall('get_project_progress', { project_id: where }, org, user, audience?.conversationId, undefined, undefined, audience)).result as any;
  const read = (await progress(P.member, project)).latest_update;
  assert.deepEqual([read.health, read.note, read.posted_by, read.edited, read.age_days], ['At risk', 'Waiting for legal and @Mo Member', 'Olive Owner', false, 0]);
  const forGuest = (await progress(P.guest, project)).latest_update;
  assert.deepEqual([forGuest.note, forGuest.posted_by], ['Waiting for legal and @Person', 'A collaborator']);
  // In a room with the guest, a member's answer names nobody the guest can't see.
  const together: DeftyAudience = { orgId: org, conversationId: room, askerId: P.member, shared: true, readerIds: [P.member, P.guest], narrowReaderIds: [P.guest], agentProjectScopes: [] };
  const shared = (await progress(P.member, project, together)).latest_update;
  assert.deepEqual([shared.note, shared.posted_by], ['Waiting for legal and @Person', 'A collaborator']);
  await post(P.lead, 'off_track', '<p>Secret</p>', closedProject);
  assert.deepEqual(await progress(P.member, closedProject, together), { error: 'Project not found' });
  assert.deepEqual(await progress(P.guest, closedProject), { error: 'Project not found' });
  assert.equal((await progress(P.member, guestLed)).latest_update, null);
});

test('an agent limited to some projects reads their updates, and no name of a task elsewhere', async () => {
  await post(P.owner, 'at_risk', `<p>[[deft:task:${openTask}]] waits for [[deft:task:${closedTask}]]</p>`);
  await post(P.lead, 'off_track', '<p>Secret</p>', closedProject);
  const ctx = { org_id: org, employee_id: scopedEmployee, employee_slug: `sky-${tag}` } as unknown as ToolContext;
  const read = await projectProgress({ project_id: project }, ctx);
  assert.equal(JSON.parse(read.content[0]!.text).latest_update.note, '@HEA-1 · Print posters waits for @Task');
  const other = await projectProgress({ project_id: closedProject }, ctx);
  assert.equal(other.isError, true);
  assert.ok(!other.content[0]!.text.includes('Secret'));
  // Working on a member's behalf, it stays held to its own projects.
  const forMember = (await executeToolCall('get_project_progress', { project_id: project }, org, P.member, undefined, scopedEmployee)).result as any;
  assert.ok(!forMember.latest_update.note.includes('Fire the vendor'), forMember.latest_update.note);
  // Defty reads as the member who asks.
  const byDefty = (await executeToolCall('get_project_progress', { project_id: project }, org, P.member, undefined, defty)).result as any;
  assert.equal(byDefty.latest_update?.note, '@HEA-1 · Print posters waits for @HEB-1 · Fire the vendor', JSON.stringify(byDefty));
  const byGuest = (await executeToolCall('get_project_progress', { project_id: project }, org, P.guest)).result as any;
  assert.equal(byGuest.latest_update.note, '@HEA-1 · Print posters waits for @Task');
});

test('a person’s AI app reads the newest update of every project they can open, with one query', async () => {
  await post(P.owner, 'on_track', '<p>Old</p>');
  await post(P.owner, 'at_risk', `<p>[[deft:task:${closedTask}]]</p>`);
  await post(P.lead, 'off_track', '<p>Secret</p>', closedProject);
  const read = async (user: string) => {
    let projects: any[] = [];
    const seen = await statements(async () => {
      const result = await humanProjectProgress({}, { org_id: org, user_id: user, scopes: ['read:workspace', 'read:tasks'], role: 'member' } as unknown as HumanToolContext);
      projects = JSON.parse(result.content[0]!.text).projects;
    });
    assert.equal(seen.filter((text) => text.includes('project_updates')).length, 1);
    return new Map(projects.map((row) => [row.project.id, row.latest_update]));
  };
  const member = await read(P.member);
  assert.deepEqual([member.get(project).health, member.get(project).note, member.get(project).posted_by], ['At risk', '@HEB-1 · Fire the vendor', 'Olive Owner']);
  assert.deepEqual([member.get(closedProject).health, member.get(closedProject).note], ['Off track', 'Secret']);
  assert.equal(member.get(guestLed), null);
  const guest = await read(P.guest);
  assert.deepEqual([...guest.keys()].sort(), [project, archived].sort());
  assert.deepEqual([guest.get(project).note, guest.get(project).posted_by], ['@Task', 'A collaborator']);
});

test('a person’s AI app reads the newest update of a project they can open', async () => {
  await post(P.owner, 'off_track', '<p>Blocked</p>');
  await post(P.lead, 'off_track', '<p>Secret</p>', closedProject);
  const ctx = (user: string) => ({ org_id: org, user_id: user, scopes: ['read:workspace', 'read:tasks'], role: 'member' }) as unknown as HumanToolContext;
  const data = (result: any) => JSON.parse(result.content[0].text);
  for (const [user, name] of [[P.member, 'Olive Owner'], [P.guest, 'A collaborator']] as const) {
    const got = data(await humanProjectGet({ project_id: project }, ctx(user))).latest_update;
    assert.deepEqual([got.health, got.note, got.posted_by], ['Off track', 'Blocked', name]);
    assert.equal(data(await humanProjectProgress({ project_id: project }, ctx(user))).latest_update.health, 'Off track');
  }
  assert.equal((await humanProjectGet({ project_id: closedProject }, ctx(P.guest))).isError, true);
  assert.equal((await humanProjectProgress({ project_id: closedProject }, ctx(P.guest))).isError, true);
});

test('an agent’s key opens none of this', async () => {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/projects', projectUpdateRoutes);
  app.route('/api/project-health', projectHealthRoutes);
  const headers = { Authorization: 'Bearer deft_mcp_not_a_session', 'Content-Type': 'application/json' };
  assert.equal((await app.request(at(project), { headers })).status, 401);
  assert.equal((await app.request('/api/project-health', { headers })).status, 401);
  assert.equal((await app.request(at(project), { method: 'POST', headers, body: '{"health":"on_track"}' })).status, 401);
});

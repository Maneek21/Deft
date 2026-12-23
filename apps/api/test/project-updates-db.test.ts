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
import { humanProjectGet, humanProjectProgress, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { projectRoutes } from '../src/routes/projects.js';
import { projectHealthRoutes, projectUpdateRoutes } from '../src/routes/project-updates.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const id = () => randomUUID();
const org = id(), otherOrg = id();
const tag = org.slice(0, 6);
const P = { owner: id(), admin: id(), lead: id(), member: id(), guest: id(), guestLead: id(), left: id(), agent: id(), employeeUser: id(), outsider: id() };
const room = id(), hallway = id();
const project = id(), closedProject = id(), guestLed = id(), agentLed = id(), archived = id(), deleted = id(), elsewhere = id();

function as(userId: string, orgId = org) {
  const app = new Hono();
  // The session claims owner: only org_members counts.
  app.use('*', async (ctx, next) => { ctx.set('user', { id: userId, org_id: orgId, email: 'x@test.local', sid: 's', role: 'owner' } as never); await next(); });
  app.route('/api/projects', projectRoutes);
  app.route('/api/projects', projectUpdateRoutes);
  app.route('/api/project-health', projectHealthRoutes);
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
const notices = () => q(`SELECT * FROM notifications WHERE org_id = $1 ORDER BY created_at`, [org]);

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Health', $2), ($3, 'Elsewhere', $4)`, [org, `health-${tag}`, otherOrg, `health-x-${tag}`]);
  const people: Array<[string, string, string, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', 'human', org], [P.admin, 'Ada Admin', 'admin', 'human', org], [P.lead, 'Lena Lead', 'member', 'human', org],
    [P.member, 'Mo Member', 'member', 'human', org], [P.guest, 'Gus Guest', 'guest', 'human', org], [P.guestLead, 'Gil Guestlead', 'guest', 'human', org],
    [P.left, 'Lee Left', 'admin', 'human', org], [P.agent, 'Rob Agent', 'admin', 'agent', org], [P.employeeUser, 'Emp Loyee', 'admin', 'human', org],
    [P.outsider, 'Otto Outsider', 'owner', 'human', otherOrg],
  ];
  for (const [who, name, role, kind, where] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [who, `${name.split(' ')[0]!.toLowerCase()}-${tag}@test.local`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [where, who, role, who !== P.left]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by) VALUES ($1, $2, $3, 'Emp Loyee', $4, 'custom', 'x', 'x', $5)`, [id(), org, P.employeeUser, `emp-${tag}`, P.owner]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'shared', 'private', $4), ($2, $3, 'hallway', 'private', $4)`, [room, hallway, org, P.owner]);
  for (const [where, who] of [[room, P.guest], [room, P.lead], [room, P.left], [hallway, P.guestLead]]) await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [where, who]);
  for (const [where, name, prefix, own, lead, old, gone] of [
    [project, 'Launch', 'HEA', org, P.lead, false, false], [closedProject, 'Board room', 'HEB', org, P.lead, false, false],
    [guestLed, 'Guest led', 'HEC', org, P.guestLead, false, false], [agentLed, 'Agent led', 'HED', org, P.agent, false, false],
    [archived, 'Old', 'HEE', org, P.lead, true, false], [deleted, 'Gone', 'HEF', org, P.lead, false, true], [elsewhere, 'Other', 'HEA', otherOrg, P.outsider, false, false],
  ]) await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [where, own, name, prefix, lead, old, gone]);
  for (const where of [project, archived, deleted]) await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [where, room]);
});

async function clear() {
  for (const table of ['notifications', 'attention_events', 'attention_items', 'project_updates', 'native_create_requests', 'job_queue']) {
    await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]).catch((error) => { if (error.code !== '42703') throw error; });
  }
  await q(`UPDATE projects SET lead_id = $2 WHERE id = $1`, [project, P.lead]);
  await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [P.lead]);
}
beforeEach(clear);
after(async () => {
  await clear();
  await q(`DELETE FROM project_spaces WHERE project_id = ANY($1::text[])`, [[project, archived, deleted]]);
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

test('everyone who can open the project reads it, and nobody else', async () => {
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
  assert.equal((await list(P.guest)).body.updates[1].note, '<p>Mine</p>');
  // Made a guest: no more changes either.
  await q(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [P.lead]);
  assert.equal((await call(P.lead, 'PATCH', at(project, update.id), { health: 'on_track', note: '' })).status, 403);
  assert.equal((await call(P.lead, 'DELETE', at(project, update.id))).status, 403);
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

test('a mention tells people who can open the project, once, and nobody else', async () => {
  const chip = (who: string) => `[[deft:person:${who}]]`;
  const note = `<p>${chip(P.member)} ${chip(P.guest)} ${chip(P.guestLead)} ${chip(P.left)} ${chip(P.outsider)} ${chip(P.agent)} ${chip(P.employeeUser)} ${chip(P.lead)} @Ada Admin and @Mo Member</p>`;
  const { update } = (await post(P.lead, 'at_risk', note)).body;
  const told = await notices();
  assert.deepEqual(told.map((n) => n.user_id).sort(), [P.member, P.guest, P.admin].sort());
  for (const n of told) {
    assert.deepEqual([n.type, n.title, n.link], ['mention', 'Lena Lead mentioned you in an update on Launch', `/tasks?project=${project}&updates=open`]);
    assert.ok(!n.body.includes('late'));
  }
  // A correction tells only the people it adds.
  await call(P.lead, 'PATCH', at(project, update.id), { health: 'at_risk', note: `${note}<p>${chip(P.owner)}</p>` });
  assert.deepEqual((await notices()).slice(3).map((n) => n.user_id), [P.owner]);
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

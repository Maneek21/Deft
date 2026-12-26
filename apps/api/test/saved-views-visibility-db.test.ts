/**
 * Task saved views (finding 012), REST and MCP alike:
 * - reads: your own views, plus shared views whose project you can see,
 *   plus projectless shared views for owners, admins and members (never a
 *   guest); a shared view whose config names a project you cannot see is
 *   hidden too;
 * - POST/PATCH (REST) and task_saved_view_create (MCP): the project and the
 *   config's projectId must be a project the writer can see, and only an
 *   owner or admin may share a view.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/saved-views-visibility-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const p = (name: string) => `w164p4-${name}-${stamp}`;

const ORG = p('org');
const OWNER = p('owner');
const ADMIN = p('admin');
const MEMBER = p('member');
const GUEST = p('guest');
const GUEST_ROOM = p('guest-room');
const CONNECTED = p('connected-project'); // linked to GUEST_ROOM
const HIDDEN = p('hidden-project');       // connected to nothing the guest can see

const NAMED = p('named-project');         // seen only through a task that names the guest

const SHARED_CONNECTED = p('shared-connected');
const SHARED_HIDDEN = p('shared-hidden');
const SHARED_PROJECTLESS = p('shared-projectless');
const SHARED_CONFIG_HIDDEN = p('shared-config-hidden');
const SHARED_FILTER_HIDDEN = p('shared-filter-hidden');
const SHARED_NAMED = p('shared-named');
const SHARED_CONFIG_NAMED = p('shared-config-named');
const MEMBER_PRIVATE = p('member-private');
const GUEST_OWN_HIDDEN = p('guest-own-hidden');
const GUEST_OWN = p('guest-own');

const SECRET = `w164p4secret${stamp}`;

type ViewRow = { id: string; name: string; is_shared: boolean; project_id: string | null };

async function q(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

before(async () => {
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [ORG]);
  for (const [user, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [MEMBER, 'member'], [GUEST, 'guest']]) {
    await q(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false)`, [user, `${user}@test.local`]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [ORG, user, role]);
  }
  await q(
    `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_by, created_at, updated_at)
     VALUES ($1, $2, $1, 'private', false, false, true, $3, NOW(), NOW())`,
    [GUEST_ROOM, ORG, ADMIN],
  );
  for (const user of [ADMIN, GUEST]) {
    await q(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
      [GUEST_ROOM, user],
    );
  }
  const suffix = String(stamp).slice(-5);
  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $3, $1, $4, NULL), ($2, $3, $5, $6, NULL), ($7, $3, $7, $8, NULL)`,
    [CONNECTED, HIDDEN, ORG, `C${suffix}`, `${SECRET} hidden project`, `H${suffix}`, NAMED, `N${suffix}`],
  );
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by) VALUES (gen_random_uuid()::text, $1, $2, 1, 'For the guest', $3, $4)`, [ORG, NAMED, GUEST, ADMIN]);
  await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [CONNECTED, GUEST_ROOM]);

  const views: Array<[string, string, string | null, string, boolean, unknown]> = [
    [SHARED_CONNECTED, ADMIN, CONNECTED, 'Shared connected', true, { projectId: CONNECTED, filters: { projectId: CONNECTED } }],
    [SHARED_HIDDEN, ADMIN, HIDDEN, `${SECRET} shared hidden`, true, { projectId: HIDDEN }],
    [SHARED_PROJECTLESS, ADMIN, null, `${SECRET} shared projectless`, true, { filters: { assigneeIds: [MEMBER] } }],
    [SHARED_CONFIG_HIDDEN, ADMIN, CONNECTED, `${SECRET} shared config hidden`, true, { projectId: HIDDEN }],
    [SHARED_FILTER_HIDDEN, ADMIN, CONNECTED, `${SECRET} shared filter hidden`, true, { filters: { projectId: HIDDEN } }],
    [SHARED_NAMED, ADMIN, NAMED, `${SECRET} shared named`, true, { projectId: NAMED }],
    [SHARED_CONFIG_NAMED, ADMIN, CONNECTED, `${SECRET} shared config named`, true, { projectId: NAMED }],
    [MEMBER_PRIVATE, MEMBER, null, `${SECRET} member private`, false, {}],
    // Made while the guest could still see the project: their own view stays theirs.
    [GUEST_OWN_HIDDEN, GUEST, HIDDEN, 'Guest own on hidden', false, { projectId: HIDDEN }],
    [GUEST_OWN, GUEST, CONNECTED, 'Guest own', false, { projectId: CONNECTED }],
  ];
  for (const [id, userId, projectId, name, shared, config] of views) {
    await q(
      `INSERT INTO saved_views (id, org_id, project_id, user_id, name, config, is_shared) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [id, ORG, projectId, userId, name, JSON.stringify(config), shared],
    );
  }
});

after(async () => {
  await q(`DELETE FROM oauth_audit_events WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM saved_views WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM project_spaces WHERE project_id = ANY($1)`, [[CONNECTED, HIDDEN]]);
  await q(`DELETE FROM tasks WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM projects WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM space_members WHERE space_id = $1`, [GUEST_ROOM]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM org_members WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM users WHERE id = ANY($1)`, [[OWNER, ADMIN, MEMBER, GUEST]]).catch(() => undefined);
  await q(`DELETE FROM orgs WHERE id = $1`, [ORG]).catch(() => undefined);
});

const ROLES: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = { [OWNER]: 'owner', [ADMIN]: 'admin', [MEMBER]: 'member', [GUEST]: 'guest' };

async function rest(userId: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG, email: `${userId}@test.local`, role: ROLES[userId], sid: `w164p4-${stamp}` });
    await next();
  });
  app.route('/api/tasks', (await import('../src/routes/tasks.js')).taskRoutes);
  const res = await app.request(`/api/tasks${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) as any : null };
}

function ctx(userId: string) {
  return { org_id: ORG, user_id: userId, role: ROLES[userId]!, scopes: ['read:tasks', 'write:tasks'], token_id: p(`token-${userId}`) };
}

async function mcp(name: 'list' | 'get' | 'create', userId: string, args: Record<string, unknown>) {
  const human = await import('../src/lib/mcp-tools/human.js');
  const handler = { list: human.humanTaskSavedViewList, get: human.humanTaskSavedViewGet, create: human.humanTaskSavedViewCreate }[name];
  const result = await handler(args as any, ctx(userId) as any);
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  return { isError: result.isError === true, text };
}

const ids = (rows: ViewRow[]) => new Set(rows.map((row) => row.id));
const viewCount = async (userId: string) => Number((await q(`SELECT count(*)::int AS n FROM saved_views WHERE org_id = $1 AND user_id = $2`, [ORG, userId])).rows[0].n);

// ── Reads ────────────────────────────────────────────────────────────────

test('a guest sees their own views and shared views on projects shared with them, nothing else (REST and MCP)', async () => {
  const restList = await rest(GUEST, 'GET', '/saved-views');
  assert.equal(restList.status, 200, restList.text);
  const mcpList = await mcp('list', GUEST, { limit: 100 });
  assert.equal(mcpList.isError, false, mcpList.text);
  for (const [surface, text, rows] of [['REST', restList.text, restList.json as ViewRow[]], ['MCP', mcpList.text, JSON.parse(mcpList.text) as ViewRow[]]] as const) {
    assert.deepEqual(ids(rows), new Set([SHARED_CONNECTED, GUEST_OWN_HIDDEN, GUEST_OWN]), surface);
    assert.ok(!text.includes(SECRET), `${surface}: no hidden view name or project reaches the guest`);
  }
  for (const id of [SHARED_HIDDEN, SHARED_PROJECTLESS, SHARED_CONFIG_HIDDEN, SHARED_FILTER_HIDDEN, SHARED_NAMED, SHARED_CONFIG_NAMED, MEMBER_PRIVATE]) {
    const got = await mcp('get', GUEST, { saved_view_id: id });
    assert.equal(got.isError, true, `task_saved_view_get ${id}`);
    assert.ok(!got.text.includes(SECRET), got.text);
  }
  const ownHidden = await mcp('get', GUEST, { saved_view_id: GUEST_OWN_HIDDEN });
  assert.equal(ownHidden.isError, false, ownHidden.text);
  const shared = await mcp('get', GUEST, { saved_view_id: SHARED_CONNECTED });
  assert.equal(shared.isError, false, shared.text);
});

test('owners, admins and members still see every shared view, projectless ones included (REST and MCP)', async () => {
  for (const user of [OWNER, ADMIN, MEMBER]) {
    const restList = await rest(user, 'GET', '/saved-views');
    assert.equal(restList.status, 200, restList.text);
    const mcpList = await mcp('list', user, { limit: 100 });
    for (const rows of [restList.json as ViewRow[], JSON.parse(mcpList.text) as ViewRow[]]) {
      const seen = ids(rows);
      for (const id of [SHARED_CONNECTED, SHARED_HIDDEN, SHARED_PROJECTLESS, SHARED_CONFIG_HIDDEN, SHARED_FILTER_HIDDEN, SHARED_NAMED, SHARED_CONFIG_NAMED]) {
        assert.ok(seen.has(id), `${ROLES[user]} sees ${id}`);
      }
      assert.equal(seen.has(MEMBER_PRIVATE), user === MEMBER, `${ROLES[user]}: a private view is its owner's only`);
      assert.equal(seen.has(GUEST_OWN), false);
    }
    const got = await mcp('get', user, { saved_view_id: SHARED_PROJECTLESS });
    assert.equal(got.isError, false, got.text);
  }
});

test('MCP list filtered by a hidden project returns nothing to a guest', async () => {
  const filtered = await mcp('list', GUEST, { project_id: HIDDEN, limit: 100 });
  assert.deepEqual(ids(JSON.parse(filtered.text) as ViewRow[]), new Set([GUEST_OWN_HIDDEN]));
});

// ── Sharing is owner/admin only ──────────────────────────────────────────

test('a guest or member cannot share a view over REST POST or PATCH, or MCP', async () => {
  for (const user of [GUEST, MEMBER]) {
    const before = await viewCount(user);
    const post = await rest(user, 'POST', '/saved-views', { name: 'Try share', config: { projectId: CONNECTED }, project_id: CONNECTED, is_shared: true });
    assert.equal(post.status, 403, `${ROLES[user]} POST: ${post.text}`);
    const created = await mcp('create', user, { name: 'Try share mcp', project_id: CONNECTED, config: { projectId: CONNECTED }, is_shared: true, idempotency_key: p(`share-${user}`) });
    assert.equal(created.isError, true, `${ROLES[user]} MCP: ${created.text}`);
    assert.equal(await viewCount(user), before, `${ROLES[user]}: nothing was written`);
  }
  const patch = await rest(GUEST, 'PATCH', `/saved-views/${GUEST_OWN}`, { is_shared: true });
  assert.equal(patch.status, 403, patch.text);
  const row = await q(`SELECT is_shared FROM saved_views WHERE id = $1`, [GUEST_OWN]);
  assert.equal(row.rows[0].is_shared, false);
});

test('an owner or admin can still share views, with or without a project (REST and MCP)', async () => {
  const admin = await rest(ADMIN, 'POST', '/saved-views', { name: 'Admin shared', config: { projectId: CONNECTED }, project_id: CONNECTED, is_shared: true });
  assert.equal(admin.status, 201, admin.text);
  assert.equal(admin.json.is_shared, true);
  const owner = await rest(OWNER, 'POST', '/saved-views', { name: 'Owner shared', config: {}, is_shared: true });
  assert.equal(owner.status, 201, owner.text);
  assert.equal(owner.json.is_shared, true);
  const mcpAdmin = await mcp('create', ADMIN, { name: 'Admin shared mcp', project_id: HIDDEN, config: { projectId: HIDDEN }, is_shared: true, idempotency_key: p('admin-share') });
  assert.equal(mcpAdmin.isError, false, mcpAdmin.text);
  assert.equal(JSON.parse(mcpAdmin.text).saved_view.is_shared, true);
});

// ── Project references on write ──────────────────────────────────────────

test('a guest cannot point a view at a project they cannot see (project_id, config.projectId, config.filters.projectId)', async () => {
  const before = await viewCount(GUEST);
  const attempts = [
    { name: 'Hidden project', config: {}, project_id: HIDDEN },
    { name: 'Hidden config', config: { projectId: HIDDEN }, project_id: CONNECTED },
    { name: 'Hidden filter', config: { filters: { projectId: HIDDEN } } },
  ];
  for (const body of attempts) {
    const post = await rest(GUEST, 'POST', '/saved-views', body);
    assert.equal(post.status, 404, `${body.name}: ${post.text}`);
    assert.ok(!post.text.includes(SECRET), post.text);
    const created = await mcp('create', GUEST, { ...body, idempotency_key: p(`hidden-${body.name}`) });
    assert.equal(created.isError, true, `MCP ${body.name}: ${created.text}`);
  }
  assert.equal(await viewCount(GUEST), before, 'nothing was written');

  // An empty project_id is refused, never stored (it would break the foreign key).
  const emptyPost = await rest(GUEST, 'POST', '/saved-views', { name: 'Empty project', config: {}, project_id: '' });
  assert.equal(emptyPost.status, 404, emptyPost.text);
  const emptyMcp = await mcp('create', GUEST, { name: 'Empty project', config: {}, project_id: '', idempotency_key: p('empty-project') });
  assert.equal(emptyMcp.isError, true, emptyMcp.text);
  assert.match(emptyMcp.text, /Project not found/);
  const emptyPatch = await rest(GUEST, 'PATCH', `/saved-views/${GUEST_OWN}`, { project_id: '' });
  assert.equal(emptyPatch.status, 404, emptyPatch.text);
  assert.equal(await viewCount(GUEST), before, 'nothing was written');

  for (const body of [{ project_id: HIDDEN }, { config: { projectId: HIDDEN } }, { config: { filters: { projectId: HIDDEN } } }]) {
    const patch = await rest(GUEST, 'PATCH', `/saved-views/${GUEST_OWN}`, body);
    assert.equal(patch.status, 404, `PATCH ${JSON.stringify(body)}: ${patch.text}`);
  }
  const row = await q(`SELECT project_id, config FROM saved_views WHERE id = $1`, [GUEST_OWN]);
  assert.equal(row.rows[0].project_id, CONNECTED);
  assert.deepEqual(row.rows[0].config, { projectId: CONNECTED });
});

test('a guest can still save and edit personal views on projects they can see', async () => {
  const post = await rest(GUEST, 'POST', '/saved-views', { name: 'Guest personal', config: { projectId: CONNECTED, filters: { projectId: CONNECTED } }, project_id: CONNECTED });
  assert.equal(post.status, 201, post.text);
  assert.equal(post.json.is_shared, false);
  const mcpCreated = await mcp('create', GUEST, { name: 'Guest personal mcp', project_id: CONNECTED, config: { projectId: CONNECTED }, idempotency_key: p('guest-personal') });
  assert.equal(mcpCreated.isError, false, mcpCreated.text);
  const rename = await rest(GUEST, 'PATCH', `/saved-views/${GUEST_OWN}`, { name: 'Guest own renamed', config: { projectId: CONNECTED } });
  assert.equal(rename.status, 200, rename.text);
  assert.equal(rename.json.name, 'Guest own renamed');
  // Renaming a view on a project the guest can no longer see is still theirs to do.
  const renameHidden = await rest(GUEST, 'PATCH', `/saved-views/${GUEST_OWN_HIDDEN}`, { name: 'Guest own on hidden, renamed' });
  assert.equal(renameHidden.status, 200, renameHidden.text);
});

test('a member can still save a personal projectless view', async () => {
  const post = await rest(MEMBER, 'POST', '/saved-views', { name: 'Member personal', config: { filters: { assigneeIds: [MEMBER] } } });
  assert.equal(post.status, 201, post.text);
  const unshare = await rest(MEMBER, 'PATCH', `/saved-views/${post.json.id}`, { is_shared: false });
  assert.equal(unshare.status, 200, unshare.text);
});

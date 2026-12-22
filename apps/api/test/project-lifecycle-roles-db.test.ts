/**
 * Project archive, delete and restore (finding 003) are for the workspace's
 * owners and admins and the project's current lead, never a guest (owner
 * decision, 5 Dec 2026), over REST (PATCH is_archived, DELETE, POST
 * /restore) and MCP (project_archive). Its details (name, description, icon,
 * colour) are for every member who can see the project, never for a guest,
 * even one who leads it (owner decision, 21 Dec 2026).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/project-lifecycle-roles-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const p = (name: string) => `w164p5-${name}-${stamp}`;

const ORG = p('org');
const OWNER = p('owner');
const ADMIN = p('admin');
const MEMBER = p('member');     // sees every project, leads none
const LEAD = p('lead');         // member who leads PROJECT
const GUEST = p('guest');       // guest in ROOM, which PROJECT and GUEST_LED are linked to
const FORMER = p('former');     // inactive member who still leads FORMER_LED
const ROOM = p('room');
const PROJECT = p('project');
const GUEST_LED = p('guest-led');
const FORMER_LED = p('former-led');

const ROLES: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [OWNER]: 'owner', [ADMIN]: 'admin', [MEMBER]: 'member', [LEAD]: 'member', [GUEST]: 'guest', [FORMER]: 'member',
};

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
  for (const user of Object.keys(ROLES)) {
    await q(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false)`, [user, `${user}@test.local`]);
    await q(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
      [ORG, user, ROLES[user], user !== FORMER],
    );
  }
  await q(
    `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_by, created_at, updated_at)
     VALUES ($1, $2, $1, 'private', false, false, true, $3, NOW(), NOW())`,
    [ROOM, ORG, ADMIN],
  );
  for (const user of [ADMIN, GUEST]) {
    await q(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
      [ROOM, user],
    );
  }
  const suffix = String(stamp).slice(-5);
  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $4, $1, $5, $6), ($2, $4, $2, $7, $8), ($3, $4, $3, $9, $10)`,
    [PROJECT, GUEST_LED, FORMER_LED, ORG, `L${suffix}`, LEAD, `G${suffix}`, GUEST, `F${suffix}`, FORMER],
  );
  for (const project of [PROJECT, GUEST_LED]) {
    await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, ROOM]);
  }
});

after(async () => {
  await q(`DELETE FROM oauth_audit_events WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM project_spaces WHERE project_id = ANY($1)`, [[PROJECT, GUEST_LED, FORMER_LED]]);
  await q(`DELETE FROM projects WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM space_members WHERE space_id = $1`, [ROOM]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM org_members WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM users WHERE id = ANY($1)`, [Object.keys(ROLES)]).catch(() => undefined);
  await q(`DELETE FROM orgs WHERE id = $1`, [ORG]).catch(() => undefined);
});

async function rest(userId: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    // The session role is not trusted; the live membership decides.
    c.set('user', { id: userId, org_id: ORG, email: `${userId}@test.local`, role: 'owner', sid: `w164p5-${stamp}` });
    await next();
  });
  app.route('/api/projects', (await import('../src/routes/projects.js')).projectRoutes);
  const res = await app.request(`/api/projects${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function mcpArchive(userId: string, projectId: string, archived: boolean) {
  const { humanProjectArchive } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: ORG, user_id: userId, role: ROLES[userId]!, scopes: ['write:workspace'], token_id: p(`token-${userId}`) };
  const result = await humanProjectArchive({ project_id: projectId, archived, idempotency_key: p(`archive-${userId}-${projectId}-${archived}-${Math.random()}`) }, ctx as any);
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  return { isError: result.isError === true, text };
}

async function state(projectId: string) {
  const row = (await q(`SELECT is_archived, is_deleted, deleted_at FROM projects WHERE id = $1`, [projectId])).rows[0];
  return { archived: row.is_archived as boolean, deleted: row.is_deleted as boolean };
}

async function reset(projectId: string) {
  await q(`UPDATE projects SET is_archived = false, is_deleted = false, deleted_at = NULL WHERE id = $1`, [projectId]);
}

test('a member who does not lead the project, a guest and a former lead cannot archive it (REST and MCP)', async () => {
  for (const [user, project] of [[MEMBER, PROJECT], [GUEST, PROJECT], [GUEST, GUEST_LED], [FORMER, FORMER_LED]] as const) {
    await reset(project);
    const patch = await rest(user, 'PATCH', `/${project}`, { is_archived: true });
    assert.ok([403, 404].includes(patch.status), `${user} PATCH archive ${project}: ${patch.status} ${patch.text}`);
    if (user !== FORMER) assert.equal(patch.status, 403, patch.text);
    const mcp = await mcpArchive(user, project, true);
    assert.equal(mcp.isError, true, `${user} MCP archive ${project}: ${mcp.text}`);
    assert.deepEqual(await state(project), { archived: false, deleted: false });
  }
});

test('a member who does not lead the project, a guest and a guest lead cannot delete or restore it', async () => {
  for (const [user, project] of [[MEMBER, PROJECT], [GUEST, PROJECT], [GUEST, GUEST_LED]] as const) {
    await reset(project);
    const del = await rest(user, 'DELETE', `/${project}`);
    assert.equal(del.status, 403, `${user} DELETE ${project}: ${del.text}`);
    assert.deepEqual(await state(project), { archived: false, deleted: false });

    await q(`UPDATE projects SET is_deleted = true, deleted_at = NOW() WHERE id = $1`, [project]);
    const restore = await rest(user, 'POST', `/${project}/restore`, {});
    assert.equal(restore.status, 403, `${user} restore ${project}: ${restore.text}`);
    assert.deepEqual(await state(project), { archived: false, deleted: true });
  }
  await reset(PROJECT);
  await reset(GUEST_LED);
});

test('the project lead, an admin and the owner can archive, unarchive, delete and restore within 7 days (REST and MCP)', async () => {
  for (const user of [LEAD, ADMIN, OWNER]) {
    await reset(PROJECT);
    const archive = await rest(user, 'PATCH', `/${PROJECT}`, { is_archived: true });
    assert.equal(archive.status, 200, `${user} archive: ${archive.text}`);
    assert.deepEqual(await state(PROJECT), { archived: true, deleted: false });
    const unarchive = await rest(user, 'PATCH', `/${PROJECT}`, { is_archived: false });
    assert.equal(unarchive.status, 200, `${user} unarchive: ${unarchive.text}`);

    const mcp = await mcpArchive(user, PROJECT, true);
    assert.equal(mcp.isError, false, `${user} MCP archive: ${mcp.text}`);
    assert.deepEqual(await state(PROJECT), { archived: true, deleted: false });
    await reset(PROJECT);

    const del = await rest(user, 'DELETE', `/${PROJECT}`);
    assert.equal(del.status, 204, `${user} DELETE: ${del.text}`);
    assert.deepEqual(await state(PROJECT), { archived: false, deleted: true });
    const restore = await rest(user, 'POST', `/${PROJECT}/restore`, {});
    assert.equal(restore.status, 200, `${user} restore: ${restore.text}`);
    assert.deepEqual(await state(PROJECT), { archived: false, deleted: false });
  }
});

test('a member can still edit a project they can see', async () => {
  await reset(PROJECT);
  const member = await rest(MEMBER, 'PATCH', `/${PROJECT}`, { name: `Renamed by member ${stamp}`, description: 'edited' });
  assert.equal(member.status, 200, member.text);
  // Sending the archive flag it already has is not an archive.
  const unchanged = await rest(MEMBER, 'PATCH', `/${PROJECT}`, { name: `Renamed again ${stamp}`, is_archived: false });
  assert.equal(unchanged.status, 200, unchanged.text);
  const row = (await q(`SELECT name, is_archived FROM projects WHERE id = $1`, [PROJECT])).rows[0];
  assert.equal(row.name, `Renamed again ${stamp}`);
  assert.equal(row.is_archived, false);
});

test('a guest cannot change a project\'s details, even one they lead (REST and MCP)', async () => {
  const { humanProjectUpdate } = await import('../src/lib/mcp-tools/human.js');
  const details = async (id: string) => (await q(`SELECT name, description, icon, color, lead_id FROM projects WHERE id = $1`, [id])).rows[0];
  for (const project of [PROJECT, GUEST_LED]) {
    await reset(project);
    const before = await details(project);
    for (const change of [{ name: 'By a guest' }, { description: 'By a guest' }, { icon: 'star' }, { color: '#123456' }]) {
      const patch = await rest(GUEST, 'PATCH', `/${project}`, change);
      assert.equal(patch.status, 403, patch.text);
      assert.deepEqual(JSON.parse(patch.text), { error: "Guests can't change a project's details; ask a member of the workspace", code: 'FORBIDDEN' });
      const mcp = await humanProjectUpdate({ project_id: project, ...change }, { org_id: ORG, user_id: GUEST, role: 'guest', scopes: ['write:workspace'], token_id: p('token-edit') } as any);
      assert.equal(mcp.isError, true);
      assert.match((mcp.content[0] as { text: string }).text, /Guests can't change a project's details/);
    }
    assert.deepEqual(await details(project), before);
  }
  // Nothing to change is still answered, as before.
  const read = await rest(GUEST, 'PATCH', `/${PROJECT}`, {});
  assert.equal(read.status, 200, read.text);
  assert.equal(JSON.parse(read.text).task_counter, null);
});

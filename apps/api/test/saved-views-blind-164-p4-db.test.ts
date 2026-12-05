// Independent release-164 P4 probes, derived from the work order and route shapes.
// Do not use the implementation's visibility helper as the expected-value oracle.
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { before, after, test, type TestContext } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type * as Human from '../src/lib/mcp-tools/human.js';

const url = safeTestDatabaseUrl();
const roles = ['owner', 'admin', 'member', 'guest'] as const;
type Role = typeof roles[number];
const org = uuid(), foreignOrg = uuid();
const users: Record<Role, string> = { owner: uuid(), admin: uuid(), member: uuid(), guest: uuid() };
const outsider = uuid(), room = uuid(), privateRoom = uuid();
const projects = { visible: uuid(), hidden: uuid(), archived: uuid(), deleted: uuid(), foreign: uuid() };
const fixtures: Array<{ id: string; key: string; owner: string; org: string; project: string | null; shared: boolean }> = [];
let client: pg.Client | undefined;
let routes: Hono;
let human: typeof Human;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to the same disposable database as DATABASE_URL';

async function q(text: string, values: unknown[] = []) { return client!.query(text, values); }
async function insertView(owner: string, project: string | null, shared = false, oid = org, key = uuid(), config: unknown = {}) {
  const id = uuid();
  await q('INSERT INTO saved_views(id,org_id,user_id,project_id,name,config,is_shared) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id, oid, owner, project, `P4-CANARY-${key}`, JSON.stringify(config), shared]);
  return id;
}
function ready(t: TestContext) { if (unavailable) { t.skip(unavailable); return false; } return true; }
const ctx = (role: Role, claim: Role = role): Human.HumanToolContext => ({
  user_id: users[role], org_id: org, role: claim,
  scopes: ['read:tasks', 'write:tasks', 'read:workspace', 'write:workspace'],
});
const mcpText = (result: Awaited<ReturnType<typeof Human.humanTaskSavedViewGet>>) =>
  result.content.filter(x => x.type === 'text').map(x => x.text).join('\n');
async function rest(role: Role, suffix = '', method = 'GET', body?: unknown, claim: Role = role) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: users[role], org_id: org, role: claim, email: `${users[role]}@p4.test` } as never);
    await next();
  });
  app.route('/api/tasks', routes);
  const response = await app.request(`/api/tasks/saved-views${suffix}`, {
    method, headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, text, data: JSON.parse(text) };
}
function expected(role: Role) {
  return fixtures.filter(v => v.org === org && (v.owner === users[role] || (v.shared &&
    (v.project === null ? role !== 'guest' : v.project !== projects.deleted && v.project !== projects.foreign &&
      (role !== 'guest' || v.project === projects.visible || v.project === projects.archived)))));
}
function ids(rows: Array<{ id: string }>) { return rows.map(v => v.id).sort(); }

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch { unavailable = 'Disposable test Postgres is unreachable'; return; }
  for (const id of [org, foreignOrg]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [id, 'P4 blind']);
  for (const [role, id] of [...Object.entries(users), ['member', outsider]]) {
    await q("INSERT INTO users(id,email,name,password_hash) VALUES($1,$2,$3,'hash')", [id, `${id}@p4.test`, `P4 ${role}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)',
      [uuid(), id === outsider ? foreignOrg : org, id, role]);
  }
  // Same human is a member elsewhere: the selected workspace decides guest access.
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [uuid(), foreignOrg, users.guest]);
  for (const id of [room, privateRoom]) await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [id, org, `P4 ${id}`, users.owner]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), room, users.guest]);
  for (const [key, id] of Object.entries(projects)) {
    await q('INSERT INTO projects(id,org_id,name,prefix,is_archived,is_deleted,deleted_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, key === 'foreign' ? foreignOrg : org, `P4 ${key}`, `P4${key}`, key === 'archived', key === 'deleted', key === 'deleted' ? new Date() : null]);
    if (key !== 'foreign') await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)',
      [uuid(), id, key === 'hidden' ? privateRoom : room]);
  }
  for (const role of roles) {
    for (const [key, project] of Object.entries({ global: null, ...projects })) {
      for (const shared of [false, true]) {
        const label = `${role}-${key}-${shared}`;
        const id = await insertView(users[role], project, shared, org, label, { filters: { status: ['todo'] }, marker: label });
        fixtures.push({ id, key: label, owner: users[role], org, project, shared });
      }
    }
  }
  const id = await insertView(users.guest, projects.foreign, true, foreignOrg, 'foreign-owned-by-guest');
  fixtures.push({ id, key: 'foreign-owned-by-guest', owner: users.guest, org: foreignOrg, project: projects.foreign, shared: true });
  ({ taskRoutes: routes } = await import('../src/routes/tasks.js'));
  human = await import('../src/lib/mcp-tools/human.js');
});

after(async () => {
  if (client && !unavailable) {
    // Delete by fixture org even after a partial setup or a failed write assertion.
    await q('DELETE FROM saved_views WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM oauth_audit_events WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM project_spaces WHERE project_id=ANY($1::text[])', [Object.values(projects)]);
    await q('DELETE FROM projects WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, privateRoom]]);
    await q('DELETE FROM spaces WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(users), outsider]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

for (const role of roles) {
  test(`${role}: REST list returns exactly own and permitted shared rows`, async t => {
    if (!ready(t)) return;
    const r = await rest(role);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(ids(r.data.filter((v: { id: string }) => fixtures.some(f => f.id === v.id))), ids(expected(role)), r.text);
  });
  test(`${role}: list query parameters cannot widen the audience`, async t => {
    if (!ready(t)) return;
    for (const query of [
      `?project_id=${projects.hidden}`, `?project_id=${projects.foreign}`, `?project_id=${projects.deleted}`,
      `?user_id=${users.owner}&org_id=${foreignOrg}&is_shared=true&include_private=true`,
      `?project_id=${projects.visible}&project_id=${projects.hidden}&limit=100`,
      '?limit=-1&offset=-1&is_shared=false', '?project_id=%27%20OR%201=1--',
    ]) {
      const r = await rest(role, query);
      assert.equal(r.status, 200, r.text);
      const allowed = new Set(expected(role).map(v => v.id));
      for (const row of r.data) if (fixtures.some(v => v.id === row.id)) assert.ok(allowed.has(row.id), `${query}: ${r.text}`);
    }
  });
  test(`${role}: MCP list enforces the read matrix`, async t => {
    if (!ready(t)) return;
    const result = await human.humanTaskSavedViewList({ limit: 100 }, ctx(role));
    assert.notEqual(result.isError, true, mcpText(result));
    assert.deepEqual(ids(JSON.parse(mcpText(result)).filter((v: { id: string }) => fixtures.some(f => f.id === v.id))), ids(expected(role)));
  });
  test(`${role}: MCP get enforces the read matrix`, async t => {
    if (!ready(t)) return;
    for (const fixture of fixtures) await t.test(fixture.key, async () => {
      const r = await human.humanTaskSavedViewGet({ saved_view_id: fixture.id }, ctx(role));
      const allowed = expected(role).some(v => v.id === fixture.id);
      assert.equal(r.isError === true, !allowed, `${fixture.key}: ${mcpText(r)}`);
      if (allowed) assert.equal(JSON.parse(mcpText(r)).id, fixture.id);
      else assert.ok(!mcpText(r).includes(fixture.id) && !mcpText(r).includes('P4-CANARY'), mcpText(r));
    });
  });
  test(`${role}: MCP project filters preserve visibility and filter exactly`, async t => {
    if (!ready(t)) return;
    for (const project_id of Object.values(projects)) {
      const r = await human.humanTaskSavedViewList({ project_id, limit: 100 }, ctx(role));
      assert.notEqual(r.isError, true, mcpText(r));
      assert.deepEqual(ids(JSON.parse(mcpText(r)).filter((v: { id: string }) => fixtures.some(f => f.id === v.id))), ids(expected(role).filter(v => v.project === project_id)), mcpText(r));
    }
  });
}

// All fixture-list assertions run before any write probe can fill MCP's 100-row limit.
for (const role of roles) {
  for (const shared of [undefined, false, true]) {
    test(`${role}: REST and MCP create is_shared=${shared}`, async t => {
      if (!ready(t)) return;
      const body = { name: `create-${uuid()}`, project_id: projects.visible, config: { projectId: projects.visible }, ...(shared === undefined ? {} : { is_shared: shared }) };
      const r = await rest(role, '', 'POST', body);
      const allowed = shared !== true || role === 'owner' || role === 'admin';
      assert.equal(r.status, allowed ? 201 : 403, r.text);
      if (allowed) { assert.equal(r.data.is_shared, shared === true); assert.equal(r.data.user_id, users[role]); }
      const m = await human.humanTaskSavedViewCreate(body, ctx(role));
      assert.equal(m.isError === true, !allowed, mcpText(m));
      if (allowed) assert.equal(JSON.parse(mcpText(m)).saved_view.is_shared, shared === true);
    });
    test(`${role}: PATCH is_shared=${shared} and persistence`, async t => {
      if (!ready(t)) return;
      const id = await insertView(users[role], projects.visible, false, org, 'patch-atomic');
      const r = await rest(role, `/${id}`, 'PATCH', { name: 'updated', ...(shared === undefined ? {} : { is_shared: shared }) });
      const allowed = shared !== true || role === 'owner' || role === 'admin';
      assert.equal(r.status, allowed ? 200 : 403, r.text);
      const stored = (await q('SELECT name,is_shared FROM saved_views WHERE id=$1', [id])).rows[0];
      assert.equal(stored.is_shared, allowed && shared === true);
      assert.equal(stored.name, allowed ? 'updated' : 'P4-CANARY-patch-atomic', 'denied PATCH must be atomic');
    });
  }
  for (const field of ['project_id', 'config.projectId', 'config.filters.projectId'] as const) {
    for (const key of ['visible', 'hidden', 'archived', 'deleted', 'foreign', 'missing'] as const) {
      test(`${role}: POST/PATCH/MCP validate ${field}=${key}`, async t => {
        if (!ready(t)) return;
        const project = key === 'missing' ? uuid() : projects[key];
        const allowed = key === 'visible' || key === 'archived' || (key === 'hidden' && role !== 'guest');
        const assignment = field === 'project_id' ? { project_id: project } :
          { config: field === 'config.projectId' ? { projectId: project } : { filters: { projectId: project } } };
        const body = { name: `project-${uuid()}`, config: {}, ...assignment };
        const created = await rest(role, '', 'POST', body);
        assert.equal(created.status, allowed ? 201 : 404, created.text);
        const id = await insertView(users[role], projects.visible, false, org, 'atomic', { projectId: projects.visible });
        const patched = await rest(role, `/${id}`, 'PATCH', assignment);
        assert.equal(patched.status, allowed ? 200 : 404, patched.text);
        if (!allowed) {
          const stored = (await q('SELECT project_id,config FROM saved_views WHERE id=$1', [id])).rows[0];
          assert.equal(stored.project_id, projects.visible);
          assert.deepEqual(stored.config, { projectId: projects.visible });
        }
        const m = await human.humanTaskSavedViewCreate(body, ctx(role));
        assert.equal(m.isError === true, !allowed, mcpText(m));
      });
    }
  }
  test(`${role}: PATCH cannot return another user's or another org's view`, async t => {
    if (!ready(t)) return;
    for (const fixture of fixtures.filter(v => v.owner !== users[role] || v.org !== org)) {
      const r = await rest(role, `/${fixture.id}`, 'PATCH', { name: 'stolen' });
      assert.equal(r.status, 404, `${fixture.key}: ${r.text}`);
      assert.ok(!r.text.includes('P4-CANARY'), r.text);
    }
  });
}

for (const role of ['guest', 'member'] as const) test(`${role}: forged owner session cannot share`, async t => {
  if (!ready(t)) return;
  const r = await rest(role, '', 'POST', { name: 'forged', config: {}, is_shared: true }, 'owner');
  assert.equal(r.status, 403, r.text);
  const m = await human.humanTaskSavedViewCreate({ name: 'forged', config: {}, is_shared: true }, ctx(role, 'owner'));
  assert.equal(m.isError, true, mcpText(m));
});

test('shared view config cannot smuggle an unreadable project through a visible project', async t => {
  if (!ready(t)) return;
  for (const config of [{ projectId: projects.hidden }, { filters: { projectId: projects.hidden } }]) {
    const id = await insertView(users.owner, projects.visible, true, org, 'config-hidden', config);
    try {
      const guest = await rest('guest');
      assert.equal(guest.status, 200, guest.text);
      assert.ok(!guest.data.some((v: { id: string }) => v.id === id), guest.text);
      const denied = await human.humanTaskSavedViewGet({ saved_view_id: id }, ctx('guest'));
      assert.equal(denied.isError, true, mcpText(denied));
      // Non-guests may see the project's shared filters, even outside its private room.
      for (const role of ['owner', 'admin', 'member'] as const) {
        const allowed = await human.humanTaskSavedViewGet({ saved_view_id: id }, ctx(role));
        assert.notEqual(allowed.isError, true, mcpText(allowed));
      }
    } finally { await q('DELETE FROM saved_views WHERE id=$1', [id]); }
  }
});

test('guest loses shared-project views immediately after private room membership removal', async t => {
  if (!ready(t)) return;
  const target = fixtures.find(v => v.key === 'owner-visible-true')!;
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, users.guest]);
  try {
    const r = await rest('guest');
    assert.equal(r.status, 200, r.text);
    assert.ok(!r.data.some((v: { id: string }) => v.id === target.id), r.text);
    const m = await human.humanTaskSavedViewGet({ saved_view_id: target.id }, ctx('guest'));
    assert.equal(m.isError, true, mcpText(m));
  } finally { await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), room, users.guest]); }
});

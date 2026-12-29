/**
 * Who may change an agent's settings (PATCH /api/agent-employees/:id) and
 * save it as a template, against a real database.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/agent-settings-permission-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
const options = { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 120_000 };

type Role = 'owner' | 'admin' | 'member' | 'guest';
type Person = { id: string; role: Role };
type Loaded = {
  db: typeof import('../src/lib/db.js')['db'];
  closeDb: typeof import('../src/lib/db.js')['closeDb'];
  schema: typeof import('@deft/db/schema');
  history: typeof import('@deft/db/two-step')['orgMemberPrivilegeHistory'];
  app: Hono;
};
let api: Loaded;
let sql: pg.Pool;
const orgId = randomUUID();
const people = {} as Record<'owner' | 'admin' | 'creator' | 'member' | 'guest' | 'guestInRoom', Person>;
const roomId = randomUUID();

/** What an agent is called and says about itself: its creator's to change. */
const OWN_FIELDS = {
  name: 'Renamed', avatar_url: 'https://pictures.test/robin.png', starter_prompts: ['What changed today?'], expertise_description: 'Planning',
};
/** What it may do and when it runs: an owner's or admin's. */
const ADMIN_FIELDS = {
  trust_level: 'autonomous', max_daily_actions: 900, heartbeat_cadence_minutes: 60, heartbeat_enabled: true, mark_healthy: true,
};

async function person(role: Role): Promise<Person> {
  const id = randomUUID();
  await api.db.insert(api.schema.users).values({ id, name: `Settings ${role}`, email: `${id}@settings.test`, email_verified: true });
  await api.db.insert(api.schema.orgMembers).values({ org_id: orgId, user_id: id, role });
  return { id, role };
}

/** An agent the creator made, in the room the second guest is in. */
async function agent(options: { protected?: boolean; createdBy?: string } = {}) {
  const { users, orgMembers, agentEmployees, spaceMembers } = api.schema;
  const userId = randomUUID();
  const id = randomUUID();
  const name = `Robin ${id.slice(0, 8)}`;
  await api.db.insert(users).values({ id: userId, name, email: `${userId}@agents.test`, kind: 'agent', is_agent: true });
  await api.db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'member' });
  await api.db.insert(spaceMembers).values({ space_id: roomId, user_id: userId });
  await api.db.insert(agentEmployees).values({
    id, org_id: orgId, user_id: userId, name, slug: `robin-${id.slice(0, 8)}`, role: 'project_manager', system_prompt: 'Private prompt',
    trust_level: 'conservative', is_byoa: true, is_active: true, created_by: options.createdBy ?? people.creator.id,
    max_daily_actions: 50, heartbeat_enabled: false, unhealthy: true, unhealthy_reason: 'fixture',
  });
  if (options.protected) {
    await api.db.insert(api.history).values({ org_id: orgId, user_id: userId, first_generation: 0 });
  }
  return id;
}

async function call(as: Person, method: string, path: string, body: unknown) {
  const res = await api.app.request(path, {
    method, headers: { 'Content-Type': 'application/json', 'x-test-user': `${as.id}:${as.role}` }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}
const patch = (as: Person, id: string, body: unknown) => call(as, 'PATCH', `/api/agent-employees/${id}`, body);

async function stored(id: string) {
  const { agentEmployees: a } = api.schema;
  const [row] = await api.db.select({
    name: a.name, avatar_url: a.avatar_url, starter_prompts: a.starter_prompts, expertise_description: a.expertise_description,
    trust_level: a.trust_level, max_daily_actions: a.max_daily_actions, heartbeat_enabled: a.heartbeat_enabled,
    heartbeat_interval_min: a.heartbeat_interval_min, unhealthy: a.unhealthy,
  }).from(a).where(eq(a.id, id));
  return row!;
}

before(async () => {
  if (!databaseUrl) return;
  const { db, closeDb } = await import('../src/lib/db.js');
  const schema = await import('@deft/db/schema');
  const { orgMemberPrivilegeHistory } = await import('@deft/db/two-step');
  const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    const [id, role] = c.req.header('x-test-user')!.split(':');
    c.set('user' as never, { id, org_id: orgId, role } as never);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  api = { db, closeDb, schema, history: orgMemberPrivilegeHistory, app };
  sql = new pg.Pool({ connectionString: databaseUrl });
  await db.insert(schema.orgs).values({ id: orgId, name: 'Agent settings', slug: `agent-settings-${orgId}` });
  people.owner = await person('owner');
  people.admin = await person('admin');
  people.creator = await person('member');
  people.member = await person('member');
  people.guest = await person('guest');
  people.guestInRoom = await person('guest');
  await db.insert(schema.spaces).values({ id: roomId, org_id: orgId, name: 'shared-room', type: 'private', created_by: people.owner.id });
  await db.insert(schema.spaceMembers).values({ space_id: roomId, user_id: people.guestInRoom.id });
});

after(async () => {
  if (!databaseUrl) return;
  await sql.end();
  await api.closeDb();
});

test('an owner or admin may change every setting', options, async () => {
  for (const actor of [people.owner, people.admin]) {
    const id = await agent();
    const fields = { ...OWN_FIELDS, name: `Renamed by ${actor.role}` };
    const res = await patch(actor, id, { ...fields, ...ADMIN_FIELDS });
    assert.equal(res.status, 200, `${actor.role}: ${JSON.stringify(res.json)}`);
    assert.deepEqual(await stored(id), {
      ...fields, trust_level: 'autonomous', max_daily_actions: 900, heartbeat_enabled: true, heartbeat_interval_min: 60, unhealthy: false,
    });
  }
});

test('a setting that only PUT stores is refused, not taken for saved, and nothing beside it is changed', options, async () => {
  const id = await agent();
  const before = await stored(id);
  const res = await patch(people.owner, id, { name: 'Renamed', project_ids: [], space_ids: null });
  assert.deepEqual([res.status, res.json], [400, { error: 'PATCH does not change space_ids, project_ids. Send it with PUT.', code: 'VALIDATION_ERROR' }]);
  assert.deepEqual(await stored(id), before);
});

test('a check-in that waits ends when the agent gets other projects, other work stays', options, async () => {
  const id = await agent();
  const { agentActions, projects } = api.schema;
  const project = randomUUID();
  await api.db.insert(projects).values({ id: project, org_id: orgId, name: 'Atlas', prefix: 'ATL' });
  const waiting = async () => {
    const rows = await api.db.select({ action: agentActions.action }).from(agentActions)
      .where(and(eq(agentActions.agent_employee_id, id), eq(agentActions.approval_status, 'pending')));
    return rows.map((row) => row.action).sort();
  };
  for (const action of ['heartbeat_tick', 'chat_mention']) {
    await api.db.insert(agentActions).values({ org_id: orgId, user_id: people.owner.id, agent_employee_id: id, source: 'test', action, params: {}, approval_tier: 'auto', approval_status: 'pending' });
  }
  const put = (body: unknown) => call(people.owner, 'PUT', `/api/agent-employees/${id}`, body);
  assert.equal((await put({ job_title: 'Planner' })).status, 200);
  assert.deepEqual(await waiting(), ['chat_mention', 'heartbeat_tick']);
  assert.equal((await put({ project_ids: [project] })).status, 200);
  assert.deepEqual(await waiting(), ['chat_mention']);
  // The page of who may use the agent can change its projects too.
  await api.db.insert(agentActions).values({ org_id: orgId, user_id: people.owner.id, agent_employee_id: id, source: 'test', action: 'heartbeat_tick', params: {}, approval_tier: 'auto', approval_status: 'pending' });
  const access = async (body: Record<string, unknown>) => {
    const res = await call(people.owner, 'PUT', `/api/agent-employees/${id}/access-preset`, { preset: 'workspace', ...body });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return (await waiting()).includes('heartbeat_tick');
  };
  assert.equal(await access({}), true);
  assert.equal(await access({ project_ids: [project] }), false);
});

test('the person who created it may change its name, picture, starter prompts and expertise, nothing else', options, async () => {
  const id = await agent();
  assert.equal((await patch(people.creator, id, OWN_FIELDS)).status, 200);
  const after = await stored(id);
  assert.deepEqual({ ...after, ...OWN_FIELDS }, after, 'saved');
  for (const [field, value] of Object.entries(ADMIN_FIELDS)) {
    const res = await patch(people.creator, id, { [field]: value, name: 'Smuggled' });
    assert.equal(res.status, 403, `${field}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.code, 'FORBIDDEN');
    assert.equal(res.json.error, 'Only owners and admins can change this setting');
  }
  assert.deepEqual(await stored(id), after, 'nothing changed');
});

test('any other member is refused, and a guest learns nothing about an agent they cannot see', options, async () => {
  const id = await agent();
  const before = await stored(id);
  const unknown = await patch(people.guest, randomUUID(), OWN_FIELDS);
  assert.equal(unknown.status, 404);
  const bodies = [{}, ...[...Object.entries(OWN_FIELDS), ...Object.entries(ADMIN_FIELDS)].map(([field, value]) => ({ [field]: value }))];
  for (const body of bodies) {
    const label = JSON.stringify(body);
    assert.equal((await patch(people.member, id, body)).status, 403, `member ${label}`);
    assert.equal((await patch(people.guestInRoom, id, body)).status, 403, `guest who shares a room ${label}`);
    const hidden = await patch(people.guest, id, body);
    assert.deepEqual([hidden.status, hidden.json], [404, unknown.json], `guest with no shared room ${label}`);
  }
  assert.deepEqual(await stored(id), before, 'nothing changed');
});

test('an agent that is or was an admin stays the owner’s alone', options, async () => {
  const id = await agent({ protected: true });
  const before = await stored(id);
  const fields = { ...OWN_FIELDS, name: 'Renamed protected agent' };
  for (const actor of [people.admin, people.creator, people.member, people.guestInRoom]) {
    assert.equal((await patch(actor, id, fields)).status, 403, actor.role);
  }
  assert.equal((await patch(people.guest, id, fields)).status, 404);
  assert.deepEqual(await stored(id), before, 'nothing changed');
  assert.equal((await patch(people.owner, id, fields)).status, 200);
});

test('someone who lost the right between the check and the write is refused', options, async () => {
  const cases: Array<{ label: string; role: Role; body: object; change: string }> = [
    { label: 'owner demoted while changing an owner-only agent', role: 'owner', body: OWN_FIELDS, change: `role = 'admin'` },
    { label: 'admin demoted while saving a template', role: 'admin', body: { slug: randomUUID(), name: 'Template', description: 'Test' }, change: `role = 'member'` },
    { label: 'admin demoted while pausing', role: 'admin', body: {}, change: `role = 'member'` },
    { label: 'creator made a guest', role: 'member', body: OWN_FIELDS, change: `role = 'guest'` },
    { label: 'creator removed', role: 'member', body: OWN_FIELDS, change: 'is_active = false' },
    { label: 'admin demoted', role: 'admin', body: ADMIN_FIELDS, change: `role = 'member'` },
  ];
  for (const { label, role, body, change } of cases) {
    const actor = await person(role);
    const id = await agent({ protected: role === 'owner', createdBy: role === 'member' ? actor.id : people.creator.id });
    const before = await stored(id);
    const holder = await sql.connect();
    try {
      // The change of role is under way: made, not yet committed.
      await holder.query('BEGIN');
      await holder.query(`UPDATE org_members SET ${change} WHERE org_id = $1 AND user_id = $2`, [orgId, actor.id]);
      const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      const pending = 'slug' in body ? call(actor, 'POST', `/api/agent-employees/${id}/save-as-template`, body)
        : Object.keys(body).length === 0 ? call(actor, 'POST', `/api/agent-employees/${id}/pause`, body)
          : patch(actor, id, body);
      const settled = pending.then(() => true);
      for (let i = 0; i < 100; i++) {
        const waiting = await sql.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        if (waiting.rowCount) break;
        if (await Promise.race([settled, new Promise<false>((resolve) => setTimeout(() => resolve(false), 50))])) break;
      }
      await holder.query('COMMIT');
      const res = await pending;
      assert.ok(res.status === 403 || res.status === 404, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
      assert.deepEqual(await stored(id), before, `${label}: nothing changed`);
    } finally {
      holder.release();
    }
  }
});

test('only an owner, an admin or the creator saves it as a template, and not once they are a guest', options, async () => {
  const save = (as: Person, id: string) => call(as, 'POST', `/api/agent-employees/${id}/save-as-template`, {
    slug: `saved-${randomUUID().slice(0, 8)}`, name: 'Saved', description: 'A saved agent',
  });
  const id = await agent();
  for (const actor of [people.owner, people.admin, people.creator]) assert.equal((await save(actor, id)).status, 201, actor.role);
  assert.equal((await save(people.member, id)).status, 403);
  assert.equal((await save(people.guestInRoom, id)).status, 403);
  assert.equal((await save(people.guest, id)).status, 404);
  const guestCreator = await person('guest');
  assert.equal((await save(guestCreator, await agent({ createdBy: guestCreator.id }))).status, 404, 'a creator who is now a guest');
});

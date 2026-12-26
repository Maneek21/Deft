/**
 * What agent-employee responses reveal. The MCP token hash never leaves the
 * server. The system prompt goes only to owners, admins and the person who
 * created the employee; other members and guests get the rest of the row.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
if (!DATABASE_URL || !/(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('Employee response proof requires a disposable DEFT_TEST_DATABASE_URL');
}

const ORG_ID = randomUUID();
const OWNER_ID = randomUUID();
const ADMIN_ID = randomUUID();
const CREATOR_ID = randomUUID(); // a member who created the employee (for example, an admin since demoted)
const MEMBER_ID = randomUUID();
const GUEST_ID = randomUUID();
const AGENT_USER_ID = randomUUID();
const EMPLOYEE_ID = randomUUID();
const SPACE_ID = randomUUID();
const PROMPT = 'Secret operating instructions for the scout.';
const ROLES: Record<string, string> = {
  [OWNER_ID]: 'owner', [ADMIN_ID]: 'admin', [CREATOR_ID]: 'member', [MEMBER_ID]: 'member', [GUEST_ID]: 'guest',
};

let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let agentEmployeeRoutes: typeof import('../src/routes/agent-employees.js').agentEmployeeRoutes;
let sql: typeof import('drizzle-orm').sql;

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ agentEmployeeRoutes } = await import('../src/routes/agent-employees.js'));
  ({ sql } = await import('drizzle-orm'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG_ID}, 'Secrets Org', ${'secrets-' + ORG_ID.slice(0, 8)})`);
  for (const [id, role] of Object.entries(ROLES)) {
    await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${id}, ${id + '@test.local'}, ${'Person ' + role})`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${id}, ${role}, true)`);
  }
  await db.execute(sql`INSERT INTO users (id, email, name, is_agent, kind) VALUES (${AGENT_USER_ID}, ${AGENT_USER_ID + '@test.local'}, 'Scout', true, 'agent')`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${AGENT_USER_ID}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, mcp_token_hash)
    VALUES (${EMPLOYEE_ID}, ${ORG_ID}, ${AGENT_USER_ID}, 'Scout', ${'scout-' + EMPLOYEE_ID.slice(0, 8)}, 'custom', ${PROMPT}, true, true, ${CREATOR_ID}, '$2a$12$abcdefghijklmnopqrstuuXQ1n3n3n3n3n3n3n3n3n3n3n3n3n3n3')`);
  // The guest shares a room with the agent, so the guest may see it.
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${SPACE_ID}, ${ORG_ID}, 'shared-room', 'private', ${OWNER_ID})`);
  await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${SPACE_ID}, ${GUEST_ID}), (${randomUUID()}, ${SPACE_ID}, ${AGENT_USER_ID})`);
});

after(async () => {
  await db.execute(sql`DELETE FROM agent_employee_templates WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${SPACE_ID}`);
  await db.execute(sql`DELETE FROM spaces WHERE id = ${SPACE_ID}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${ORG_ID}`);
  for (const id of [...Object.keys(ROLES), AGENT_USER_ID]) await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${ORG_ID}`);
  await closeDb?.();
});

function appFor(userId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: userId + '@test.local', role: ROLES[userId] } as any);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  return app;
}

async function employeeSeenBy(userId: string, path: string): Promise<Record<string, unknown>> {
  const res = await appFor(userId).request(path);
  assert.equal(res.status, 200, `${ROLES[userId]} ${path}: ${await res.clone().text()}`);
  const body = await res.json() as Record<string, unknown> | Array<Record<string, unknown>>;
  const row = Array.isArray(body) ? body.find((item) => item.id === EMPLOYEE_ID) : body;
  assert.ok(row, `${ROLES[userId]} sees the employee at ${path}`);
  return row;
}

const READS = ['/api/agent-employees', '/api/agent-employees?expand=stats', `/api/agent-employees/${EMPLOYEE_ID}`];

test('no agent-employee read returns the MCP token hash, to anyone', async () => {
  for (const userId of Object.keys(ROLES)) {
    for (const path of READS) {
      const row = await employeeSeenBy(userId, path);
      assert.equal('mcp_token_hash' in row, false, `${ROLES[userId]} ${path} has no mcp_token_hash`);
    }
  }
});

test('the system prompt goes only to owners, admins and the employee\'s creator', async () => {
  for (const userId of [OWNER_ID, ADMIN_ID, CREATOR_ID]) {
    for (const path of READS) {
      assert.equal((await employeeSeenBy(userId, path)).system_prompt, PROMPT, `${ROLES[userId]} ${path}`);
    }
  }
  for (const userId of [MEMBER_ID, GUEST_ID]) {
    for (const path of READS) {
      const row = await employeeSeenBy(userId, path);
      assert.equal('system_prompt' in row, false, `${ROLES[userId]} ${path} has no system_prompt`);
      assert.equal(row.name, 'Scout');
    }
  }
});

test('an edit never answers with the hash, and an ordinary member may not edit at all', async () => {
  const edit = (userId: string) => appFor(userId).request(`/api/agent-employees/${EMPLOYEE_ID}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expertise_description: 'Finds things.' }),
  });
  for (const userId of [MEMBER_ID, GUEST_ID]) {
    const refused = await edit(userId);
    assert.equal(refused.status, 403, ROLES[userId]);
    assert.deepEqual(Object.keys(await refused.json() as Record<string, unknown>).sort(), ['code', 'error']);
  }
  const res = await edit(CREATOR_ID);
  assert.equal(res.status, 200, await res.clone().text());
  const row = await res.json() as Record<string, unknown>;
  assert.equal(row.expertise_description, 'Finds things.');
  assert.equal('mcp_token_hash' in row, false);
  assert.equal(row.system_prompt, PROMPT, 'the person who created it may read the prompt');

  const ownerRes = await appFor(OWNER_ID).request(`/api/agent-employees/${EMPLOYEE_ID}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expertise_description: 'Finds more things.' }),
  });
  assert.equal(ownerRes.status, 200);
  const ownerRow = await ownerRes.json() as Record<string, unknown>;
  assert.equal('mcp_token_hash' in ownerRow, false);
  assert.equal(ownerRow.system_prompt, PROMPT);
});

function saveAsTemplate(userId: string, slug: string) {
  return appFor(userId).request(`/api/agent-employees/${EMPLOYEE_ID}/save-as-template`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slug, name: `Template ${slug}`, description: 'copy' }),
  });
}

test('only owners, admins and the creator can save an employee as a template (it copies the prompt)', async () => {
  for (const userId of [MEMBER_ID, GUEST_ID]) {
    const res = await saveAsTemplate(userId, `t-${ROLES[userId]}`);
    assert.equal(res.status, 403, `${ROLES[userId]}: ${await res.clone().text()}`);
    assert.doesNotMatch(await res.text(), /Secret operating instructions/);
  }
  const rows = await db.execute(sql`SELECT count(*)::int AS n FROM agent_employee_templates WHERE org_id = ${ORG_ID}`);
  assert.equal(Number((((rows as any).rows ?? rows) as Array<{ n: number }>)[0]?.n), 0);
  assert.equal((await saveAsTemplate(CREATOR_ID, 't-creator')).status, 201);
  assert.equal((await saveAsTemplate(OWNER_ID, 't-owner')).status, 201);
});

test('the prompt of an organisation template is listed only to owners and admins', async () => {
  for (const userId of Object.keys(ROLES)) {
    const res = await appFor(userId).request('/api/agent-employees/templates');
    assert.equal(res.status, 200);
    const text = await res.text();
    const manager = userId === OWNER_ID || userId === ADMIN_ID;
    const saved = (JSON.parse(text) as Array<Record<string, unknown>>).filter((template) => template.saved);
    assert.deepEqual(saved.map((template) => template.name), userId === GUEST_ID ? [] : ['Template t-creator', 'Template t-owner'], `${ROLES[userId]}: a guest gets the built-in ones only`);
    assert.ok(saved.every((template) => typeof template.id === 'string' && ('trust_level' in template) === manager), `${ROLES[userId]}: the trust level is for who connects agents`);
    if (manager) {
      assert.match(text, /Secret operating instructions/, `${ROLES[userId]} sees org template prompts`);
    } else {
      assert.doesNotMatch(text, /Secret operating instructions/, `${ROLES[userId]} does not see org template prompts`);
    }
  }
});

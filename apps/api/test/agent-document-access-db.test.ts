/**
 * VID-Q5: an agent made in Settings gets workspace-document access only when
 * an owner or admin opts in (lib/agent-document-access.ts). Create keeps the
 * server default (no resource scopes); "Can read workspace documents" is
 * read:workspace, "Can edit workspace documents" write:workspace and read.
 * PATCH /api/agent-employees/:id/document-access changes the live tokens in
 * place (no rotation), keeps every other scope, and is for owners and admins
 * only; GET /:id/developer reports the access.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-document-access-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  documentAccessOf, documentAccessScopes, normalizeDocumentAccess, withAccessChange,
} from '../src/lib/agent-document-access.js';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
const usable = Boolean(DATABASE_URL && /(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)
  && process.env.DATABASE_URL?.trim() === DATABASE_URL.trim());
const SKIP = 'Set DATABASE_URL and DEFT_TEST_DATABASE_URL to the same disposable test database';

const ORG_ID = randomUUID();
const ADMIN_ID = randomUUID();
const MEMBER_ID = randomUUID();
const EMPLOYEE_USER_ID = randomUUID();
const EMPLOYEE_ID = randomUUID();
let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let issueScopedEmployeeMcpToken: typeof import('../src/lib/mcp-token.js').issueScopedEmployeeMcpToken;
let resolveMcpPrincipal: typeof import('../src/lib/mcp-token.js').resolveMcpPrincipal;
let agentEmployeeRoutes: typeof import('../src/routes/agent-employees.js').agentEmployeeRoutes;
const created: string[] = [];

before(async () => {
  if (!usable) return;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ issueScopedEmployeeMcpToken, resolveMcpPrincipal } = await import('../src/lib/mcp-token.js'));
  ({ agentEmployeeRoutes } = await import('../src/routes/agent-employees.js'));
  const { sql } = await import('drizzle-orm');
  await db.execute(sql`INSERT INTO users (id, email, name, is_agent) VALUES
    (${ADMIN_ID}, ${ADMIN_ID + '@test.local'}, 'Docs Admin', false),
    (${MEMBER_ID}, ${MEMBER_ID + '@test.local'}, 'Docs Member', false),
    (${EMPLOYEE_USER_ID}, ${EMPLOYEE_USER_ID + '@test.local'}, 'Docs Agent', true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
    (${randomUUID()}, ${ORG_ID}, ${ADMIN_ID}, 'admin', true),
    (${randomUUID()}, ${ORG_ID}, ${MEMBER_ID}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES (${EMPLOYEE_ID}, ${ORG_ID}, ${EMPLOYEE_USER_ID}, 'Docs Agent', ${'docs-' + EMPLOYEE_ID.slice(0, 8)}, 'project_manager', 'test', true, true, ${ADMIN_ID})`);
});

after(async () => {
  if (!usable) return;
  const { sql } = await import('drizzle-orm');
  const agentUsers = await db.execute(sql`SELECT user_id FROM agent_employees WHERE org_id = ${ORG_ID}`);
  const userIds = [ADMIN_ID, MEMBER_ID, EMPLOYEE_USER_ID, ...(agentUsers.rows as Array<{ user_id: string }>).map((row) => row.user_id)];
  for (const table of ['mcp_tokens', 'api_keys', 'agent_channel_tokens', 'agent_employee_skills', 'space_members', 'spaces', 'agent_employees', 'org_members']) {
    if (table === 'agent_employee_skills') {
      await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ORG_ID})`).catch(() => undefined);
    } else if (table === 'space_members') {
      await db.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${ORG_ID})`).catch(() => undefined);
    } else {
      await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ORG_ID}`).catch(() => undefined);
    }
  }
  for (const id of new Set([...userIds, ...created])) await db.execute(sql`DELETE FROM users WHERE id = ${id}`).catch(() => undefined);
  await closeDb?.();
});

function appFor(userId: string, role: 'admin' | 'member') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: userId + '@test.local', role } as any);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  return app;
}

const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

test('the choices: edit implies read; every other scope is kept', () => {
  assert.deepEqual(documentAccessScopes({ read: false, write: false }), []);
  assert.deepEqual(documentAccessScopes({ read: true, write: false }), ['read:workspace']);
  assert.deepEqual(documentAccessScopes({ read: false, write: true }), ['read:workspace', 'write:workspace']);
  assert.deepEqual(normalizeDocumentAccess({ read: false, write: true }), { read: true, write: true });
  assert.deepEqual(documentAccessOf(['read:modules', 'write:workspace']), { read: false, write: true }, 'each scope reported as the tools check it');
  assert.deepEqual(withAccessChange(['read:modules', 'read:workspace', 'write:tasks', 'write:workspace'], { read: true, write: false }),
    ['read:modules', 'write:tasks', 'read:workspace']);
  assert.deepEqual(withAccessChange(['read:modules', 'write:tasks'], { read: false, write: false }), ['read:modules', 'write:tasks']);
  assert.deepEqual(withAccessChange(['read:workspace', 'write:workspace'], { read: true }), ['write:workspace', 'read:workspace'], 'what is left out stays exactly as it is');
  assert.deepEqual(withAccessChange(['read:workspace', 'write:workspace'], { read: false }), [], 'taking read away takes edit away');
  assert.deepEqual(withAccessChange(['write:tasks'], { write: true }), ['write:tasks', 'read:workspace', 'write:workspace'], 'giving edit gives read');
  assert.deepEqual(withAccessChange(['read:workspace', 'write:workspace'], { write: false }), ['read:workspace']);
});

test('an agent created in Settings has no document access unless asked; asking gives exactly the chosen scopes', { skip: !usable && SKIP }, async () => {
  const create = (userId: string, role: 'admin' | 'member', extra: Record<string, unknown>) => appFor(userId, role).request('/api/agent-employees', json('POST', {
    name: `Docs ${randomUUID().slice(0, 6)}`, role: 'custom', system_prompt: 'Connects via MCP.', ...extra,
  }));

  const plain = await create(ADMIN_ID, 'admin', {});
  assert.equal(plain.status, 201, await plain.clone().text());
  const plainBody = await plain.json();
  created.push(plainBody.user_id);
  assert.deepEqual(plainBody.mcp_scopes, ['read:modules'], 'the server default stays: no document scopes');

  const reader = await create(ADMIN_ID, 'admin', { mcp_resource_scopes: ['read:workspace'] });
  assert.equal(reader.status, 201);
  const readerBody = await reader.json();
  created.push(readerBody.user_id);
  assert.deepEqual(readerBody.mcp_scopes, ['read:modules', 'read:workspace']);

  const editor = await create(ADMIN_ID, 'admin', { mcp_resource_scopes: ['read:workspace', 'write:workspace'] });
  assert.equal(editor.status, 201);
  const editorBody = await editor.json();
  created.push(editorBody.user_id);
  assert.deepEqual(editorBody.mcp_scopes, ['read:modules', 'read:workspace', 'write:workspace']);

  const developer = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${plainBody.employee.id}/developer`);
  assert.equal(developer.status, 200);
  assert.deepEqual((await developer.json()).document_access, { read: false, write: false, token: true });

  const member = await create(MEMBER_ID, 'member', { mcp_resource_scopes: ['read:workspace'] });
  assert.equal(member.status, 403, 'only an owner or admin creates agents, document access included');
});

test('PATCH document-access changes the live token in place, keeps other scopes, and is for owners and admins only', { skip: !usable && SKIP }, async () => {
  const token = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, resourceScopes: ['write:tasks'] });
  const scopesNow = async () => [...((await resolveMcpPrincipal(token.raw)).scopes ?? [])].sort();
  assert.deepEqual(await scopesNow(), ['read:modules', 'write:tasks'], 'an existing agent starts without document access');

  const patch = (userId: string, role: 'admin' | 'member', body: unknown) =>
    appFor(userId, role).request(`/api/agent-employees/${EMPLOYEE_ID}/document-access`, json('PATCH', body));

  const refused = await patch(MEMBER_ID, 'member', { read: true, write: true });
  assert.equal(refused.status, 403);
  assert.deepEqual(await scopesNow(), ['read:modules', 'write:tasks'], 'a member changes nothing');

  assert.equal((await patch(ADMIN_ID, 'admin', {})).status, 400, 'at least one choice');
  assert.equal((await patch(ADMIN_ID, 'admin', { read: true, write: false, extra: 1 })).status, 400);

  const read = await patch(ADMIN_ID, 'admin', { read: true, write: false });
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json()).document_access, { read: true, write: false, token: true });
  assert.deepEqual(await scopesNow(), ['read:modules', 'read:workspace', 'write:tasks'], 'the same token, now with read');

  const edit = await patch(ADMIN_ID, 'admin', { read: false, write: true });
  assert.equal(edit.status, 200);
  assert.deepEqual((await edit.json()).document_access, { read: true, write: true, token: true }, 'edit implies read');
  assert.deepEqual(await scopesNow(), ['read:modules', 'read:workspace', 'write:tasks', 'write:workspace']);

  const developer = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${EMPLOYEE_ID}/developer`);
  assert.deepEqual((await developer.json()).document_access, { read: true, write: true, token: true });

  const none = await patch(ADMIN_ID, 'admin', { read: false, write: false });
  assert.equal(none.status, 200);
  assert.deepEqual(await scopesNow(), ['read:modules', 'write:tasks'], 'taken away again; the other scope stays');

  const missing = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${randomUUID()}/document-access`, json('PATCH', { read: true, write: false }));
  assert.equal(missing.status, 404);
});

test('a new token keeps the document access held now (keep_document_access): never what a page cached, never widened', { skip: !usable && SKIP }, async () => {
  const rotate = (userId: string, role: 'admin' | 'member', body: unknown) =>
    appFor(userId, role).request(`/api/agent-employees/${EMPLOYEE_ID}/regenerate-token`, json('POST', body));
  const scopesOf = async (res: Response) => [...((await res.json()).mcp_scopes as string[])].sort();

  // Read only now; a stale page still asking for edit gets read only.
  await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, resourceScopes: ['read:workspace', 'write:tasks'], revokeExisting: true });
  const kept = await rotate(ADMIN_ID, 'admin', { keep_document_access: true, mcp_resource_scopes: ['read:workspace', 'write:workspace', 'write:tasks'] });
  assert.equal(kept.status, 200, await kept.clone().text());
  assert.deepEqual(await scopesOf(kept), ['read:modules', 'read:workspace', 'write:tasks'], 'the document scopes held, not the ones asked');

  // An edit-only token stays edit-only (not widened to read).
  await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, resourceScopes: ['write:workspace'], revokeExisting: true });
  assert.deepEqual(await scopesOf(await rotate(ADMIN_ID, 'admin', { keep_document_access: true })), ['read:modules', 'write:workspace']);

  // Access taken away elsewhere (no document scopes now): the new token has none, whatever the request says.
  await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, revokeExisting: true });
  const none = await rotate(ADMIN_ID, 'admin', { keep_document_access: true, mcp_resource_scopes: ['read:workspace', 'write:workspace'] });
  assert.equal(none.status, 200);
  assert.deepEqual(await scopesOf(none), ['read:modules']);
  const developer = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${EMPLOYEE_ID}/developer`);
  assert.deepEqual((await developer.json()).document_access, { read: false, write: false, token: true });

  assert.equal((await rotate(MEMBER_ID, 'member', { keep_document_access: true })).status, 403, 'owners and admins only');
});

test('"Can change records in apps" goes on the live token by itself, and a new key keeps every right the agent has', { skip: !usable && SKIP }, async () => {
  const { EMPLOYEE_MCP_APP_SCOPES, EMPLOYEE_MCP_RESOURCE_SCOPES } = await import('../src/lib/mcp-token.js');
  const token = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, resourceScopes: ['read:workspace', 'write:tasks'], revokeExisting: true });
  const scopesNow = async () => [...((await resolveMcpPrincipal(token.raw)).scopes ?? [])].sort();
  const patch = (userId: string, role: 'admin' | 'member', body: unknown) =>
    appFor(userId, role).request(`/api/agent-employees/${EMPLOYEE_ID}/document-access`, json('PATCH', body));
  const developer = async () => (await (await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${EMPLOYEE_ID}/developer`)).json()).change_app_records;

  assert.equal(await developer(), false, 'off at first');
  assert.equal((await patch(MEMBER_ID, 'member', { read: true, write: false, change_app_records: true })).status, 403);
  const on = await patch(ADMIN_ID, 'admin', { read: true, write: false, change_app_records: true });
  assert.deepEqual(await on.json(), { document_access: { read: true, write: false, token: true }, change_app_records: true });
  assert.deepEqual(await scopesNow(), ['read:modules', 'read:workspace', 'write:modules', 'write:tasks']);
  assert.equal(await developer(), true);
  await patch(ADMIN_ID, 'admin', { read: false, write: false });
  assert.deepEqual(await scopesNow(), ['read:modules', 'write:modules', 'write:tasks'], 'left out, it stays as it is');
  await patch(ADMIN_ID, 'admin', { read: false, write: false, change_app_records: false });
  assert.deepEqual(await scopesNow(), ['read:modules', 'write:tasks']);

  // Every right there is, and then none: a new key has exactly what the agent has now, whatever else is asked.
  const rotate = async (body: unknown) => {
    const response = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${EMPLOYEE_ID}/regenerate-token`, json('POST', body));
    assert.equal(response.status, 200, await response.clone().text());
    return [...((await response.json()).mcp_scopes as string[])].sort();
  };
  await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, scopes: EMPLOYEE_MCP_APP_SCOPES, resourceScopes: EMPLOYEE_MCP_RESOURCE_SCOPES, revokeExisting: true });
  assert.deepEqual(await rotate({ keep_access: true }), ['read:modules', ...EMPLOYEE_MCP_APP_SCOPES, ...EMPLOYEE_MCP_RESOURCE_SCOPES].sort());
  await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, revokeExisting: true });
  assert.deepEqual(await rotate({ keep_access: true, mcp_resource_scopes: ['write:modules'], mcp_app_scopes: ['read:apps'] }), ['read:modules'], 'never widened');
});

test('a choice that is not sent stays as each key holds it now: saving the box for app records puts back no document access', { skip: !usable && SKIP }, async () => {
  const token = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, resourceScopes: ['read:workspace', 'write:workspace', 'write:tasks'], revokeExisting: true });
  const scopesOf = async (raw: string) => [...((await resolveMcpPrincipal(raw)).scopes ?? [])].sort();
  const patch = async (body: unknown) => {
    const response = await appFor(ADMIN_ID, 'admin').request(`/api/agent-employees/${EMPLOYEE_ID}/document-access`, json('PATCH', body));
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };

  // One admin has the page open while another takes the documents away; then the first ticks the box for app records.
  await patch({ read: false, write: false });
  assert.deepEqual(await patch({ change_app_records: true }), { document_access: { read: false, write: false, token: true }, change_app_records: true });
  assert.deepEqual(await scopesOf(token.raw), ['read:modules', 'write:modules', 'write:tasks']);

  // Each of the three alone, and the other two as they were.
  assert.deepEqual(await patch({ read: true }), { document_access: { read: true, write: false, token: true }, change_app_records: true });
  assert.deepEqual(await patch({ write: true }), { document_access: { read: true, write: true, token: true }, change_app_records: true });
  assert.deepEqual(await patch({ change_app_records: false }), { document_access: { read: true, write: true, token: true }, change_app_records: false });
  assert.deepEqual(await patch({ write: false }), { document_access: { read: true, write: false, token: true }, change_app_records: false });
  assert.deepEqual(await scopesOf(token.raw), ['read:modules', 'read:workspace', 'write:tasks']);

  // Two live keys that hold different rights: each keeps its own.
  const second = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID });
  await patch({ change_app_records: true });
  assert.deepEqual(await scopesOf(token.raw), ['read:modules', 'read:workspace', 'write:modules', 'write:tasks']);
  assert.deepEqual(await scopesOf(second.raw), ['read:modules', 'write:modules']);
});

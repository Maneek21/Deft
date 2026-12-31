import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { mcpClientManager, type MCPToolDiscovery } from '@deft/mcp';
import {
  agentEmployeeSkills,
  agentEmployees,
  auditLog,
  mcpConnections,
  mcpToolOverrides,
  mcpTokens,
  notificationTypeEnum,
  oauthAccessTokens,
  oauthAuditEvents,
  oauthAuthorizationCodes,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  orgMembers,
  orgs,
  projects,
  spaceMembers,
  spaces,
  spaceTypeEnum,
  taskComments,
  taskPriorityEnum,
  tasks,
  taskStatusEnum,
  users,
  wikiPages,
  wikiPageTypeEnum,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { oauthPublicRoutes } from '../src/routes/oauth-mcp.js';
import {
  createAuthorizationCode,
  resolveOAuthAccessToken,
  sha256,
} from '../src/lib/oauth-mcp.js';
import { HUMAN_TOOLS } from '../src/lib/mcp-tools/human.js';
import { connectPersonalAgent } from '../src/lib/personal-agents.js';
import { mcpConnectionRoutes } from '../src/routes/mcp-connections.js';
import { discoverMcpToolsForConnections } from '../src/lib/mcp-tools.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };

const TEST_ID = randomUUID();
const ORG_ID = `ag-mo-org-${TEST_ID}`;
const OWNER_ID = `ag-mo-owner-${TEST_ID}`;
const ADMIN_ID = `ag-mo-admin-${TEST_ID}`;
const MEMBER_ID = `ag-mo-member-${TEST_ID}`;
const PROJECT_ID = `ag-mo-proj-${TEST_ID}`;
const TASK_ID = `ag-mo-task-${TEST_ID}`;
const CREATED_CLIENT_IDS: string[] = [];
const CREATED_AGENT_USER_IDS: string[] = [];

function pkceChallenge(verifier: string) {
  return createHash('sha256').update(verifier).digest('base64url');
}

const oauthApp = new Hono();
oauthApp.route('/oauth', oauthPublicRoutes);

const mcpConnApp = new Hono();
mcpConnApp.use('*', async (c, next) => {
  c.set('user', { id: OWNER_ID, email: `ag-mo-owner-${TEST_ID}@test.local`, org_id: ORG_ID, role: 'owner' });
  return next();
});
mcpConnApp.route('/api/mcp-connections', mcpConnectionRoutes);

async function registerClient(name: string): Promise<string> {
  const res = await oauthApp.request('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: `${name} ${TEST_ID}`,
      redirect_uris: ['https://example.test/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(res.status, 201);
  const body = await res.json() as { client_id: string };
  CREATED_CLIENT_IDS.push(body.client_id);
  return body.client_id;
}

async function issueGrantTokens(clientId: string) {
  const verifier = randomBytes(32).toString('base64url');
  const { code } = await createAuthorizationCode({
    orgId: ORG_ID,
    userId: OWNER_ID,
    roleAtConsent: 'owner',
    clientId,
    redirectUri: 'https://example.test/callback',
    codeChallenge: pkceChallenge(verifier),
    codeChallengeMethod: 'S256',
    resource: `${process.env.DEFT_PUBLIC_URL || process.env.NEXT_PUBLIC_API_URL || `http://localhost:${process.env.API_PORT || '3001'}`}/api/mcp/v1`,
    scopes: ['read:workspace', 'read:tasks'],
  });
  const tokenRes = await oauthApp.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: 'https://example.test/callback',
      code_verifier: verifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  return await tokenRes.json() as { access_token: string; refresh_token: string };
}

before(async () => {
  if (options.skip) return;
  await db.insert(orgs).values({
    id: ORG_ID,
    name: 'AG Bugfix MCP OAuth Org',
    slug: `ag-mo-${TEST_ID.slice(0, 8)}`,
  });
  await db.insert(users).values([
    { id: OWNER_ID, email: `ag-mo-owner-${TEST_ID}@test.local`, name: 'Alice Owner', email_verified: true },
    { id: ADMIN_ID, email: `ag-mo-admin-${TEST_ID}@test.local`, name: 'Carol Admin', email_verified: true },
    { id: MEMBER_ID, email: `ag-mo-member-${TEST_ID}@test.local`, name: 'Bob Member', email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { id: `ag-mo-m1-${TEST_ID}`, org_id: ORG_ID, user_id: OWNER_ID, role: 'owner', is_active: true },
    { id: `ag-mo-m2-${TEST_ID}`, org_id: ORG_ID, user_id: ADMIN_ID, role: 'admin', is_active: true },
    { id: `ag-mo-m3-${TEST_ID}`, org_id: ORG_ID, user_id: MEMBER_ID, role: 'member', is_active: true },
  ]);
  await db.insert(projects).values({
    id: PROJECT_ID,
    org_id: ORG_ID,
    name: 'AG MCP OAuth Project',
    prefix: 'AGMO',
    lead_id: OWNER_ID,
    task_counter: 1,
  });
  await db.insert(tasks).values({
    id: TASK_ID,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 1,
    title: 'AG MCP OAuth Task',
    status: 'todo',
    priority: 'p1',
    assignee_id: OWNER_ID,
    created_by: OWNER_ID,
    is_deleted: false,
  });
});

after(async () => {
  if (!options.skip) {
    const orgGrants = await db.select({ id: oauthGrants.id }).from(oauthGrants).where(eq(oauthGrants.org_id, ORG_ID));
    if (orgGrants.length > 0) {
      await db.delete(oauthRefreshTokens).where(inArray(oauthRefreshTokens.grant_id, orgGrants.map((g) => g.id)));
    }
    await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.org_id, ORG_ID));
    await db.delete(oauthGrants).where(eq(oauthGrants.org_id, ORG_ID));
    await db.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.org_id, ORG_ID));
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, ORG_ID));
    if (CREATED_CLIENT_IDS.length > 0) {
      await db.delete(oauthAuditEvents).where(inArray(oauthAuditEvents.client_id, CREATED_CLIENT_IDS));
      await db.delete(oauthClients).where(inArray(oauthClients.client_id, CREATED_CLIENT_IDS));
    }
    await db.delete(mcpToolOverrides).where(eq(mcpToolOverrides.org_id, ORG_ID));
    await db.delete(mcpConnections).where(eq(mcpConnections.org_id, ORG_ID));
    await db.delete(mcpTokens).where(eq(mcpTokens.org_id, ORG_ID));
    const orgEmployees = await db.select({ id: agentEmployees.id, user_id: agentEmployees.user_id }).from(agentEmployees).where(eq(agentEmployees.org_id, ORG_ID));
    for (const emp of orgEmployees) {
      if (emp.user_id) CREATED_AGENT_USER_IDS.push(emp.user_id);
    }
    if (orgEmployees.length > 0) {
      await db.delete(agentEmployeeSkills).where(inArray(agentEmployeeSkills.agent_employee_id, orgEmployees.map((e) => e.id)));
    }
    const orgSpaces = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.org_id, ORG_ID));
    if (orgSpaces.length > 0) {
      await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, orgSpaces.map((s) => s.id)));
    }
    await db.delete(spaces).where(eq(spaces.org_id, ORG_ID));
    await db.delete(auditLog).where(eq(auditLog.org_id, ORG_ID));
    await db.delete(agentEmployees).where(eq(agentEmployees.org_id, ORG_ID));
    await db.delete(wikiPages).where(eq(wikiPages.org_id, ORG_ID));
    await db.delete(taskComments).where(eq(taskComments.org_id, ORG_ID));
    await db.delete(tasks).where(eq(tasks.org_id, ORG_ID));
    await db.delete(projects).where(eq(projects.org_id, ORG_ID));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, ORG_ID));
    await db.delete(users).where(inArray(users.id, [OWNER_ID, ADMIN_ID, MEMBER_ID, ...CREATED_AGENT_USER_IDS]));
    await db.delete(orgs).where(eq(orgs.id, ORG_ID));
  }
  await closeDb();
});

test('H-6: /oauth/revoke checks client_id and revokes entire grant + companion tokens', options, async () => {
  const clientA = await registerClient('H6 Client A');
  const clientB = await registerClient('H6 Client B');

  // Pair 1: revoke refresh_token -> companion access_token & grant must die; wrong client_id must not revoke.
  const pair1 = await issueGrantTokens(clientA);
  const bogusClientRes = await oauthApp.request('/oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pair1.refresh_token, client_id: 'deft_dcr_nonexistent_client' }),
  });
  assert.equal(bogusClientRes.status, 400);
  await resolveOAuthAccessToken(pair1.access_token); // still active

  const otherClientRes = await oauthApp.request('/oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pair1.refresh_token, client_id: clientB }),
  });
  assert.equal(otherClientRes.status, 200);
  await resolveOAuthAccessToken(pair1.access_token); // still active: clientB cannot revoke clientA's token

  const revokeRefreshRes = await oauthApp.request('/oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pair1.refresh_token, token_type_hint: 'refresh_token', client_id: clientA }),
  });
  assert.equal(revokeRefreshRes.status, 200);
  await assert.rejects(() => resolveOAuthAccessToken(pair1.access_token), /revoked|Invalid/);

  // Pair 2: revoke access_token -> companion refresh_token & grant must die.
  const pair2 = await issueGrantTokens(clientA);
  const revokeAccessRes = await oauthApp.request('/oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pair2.access_token, token_type_hint: 'access_token', client_id: clientA }),
  });
  assert.equal(revokeAccessRes.status, 200);
  const refreshAfterRevoke = await oauthApp.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientA, refresh_token: pair2.refresh_token }),
  });
  assert.equal(refreshAfterRevoke.status, 400);
});

test('H-6: concurrent refresh rotation allows at most 1 winner and replay revokes descendant token family', options, async () => {
  const clientA = await registerClient('H6 Race Client');

  // 1. Concurrent 15-way refresh burst: at most 1 succeeds and at most 1 child refresh token is minted.
  const burstPair = await issueGrantTokens(clientA);
  const [parentRow] = await db
    .select({ id: oauthRefreshTokens.id })
    .from(oauthRefreshTokens)
    .where(eq(oauthRefreshTokens.token_hash, sha256(burstPair.refresh_token)))
    .limit(1);
  assert.ok(parentRow);

  const responses = await Promise.all(
    Array.from({ length: 15 }, () =>
      oauthApp.request('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: clientA,
          refresh_token: burstPair.refresh_token,
        }),
      }),
    ),
  );
  const statuses = responses.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, 1, `expected exactly 1 success in burst, got statuses: ${statuses}`);
  assert.equal(statuses.filter((s) => s === 400).length, 14, `expected 14 failures in burst, got statuses: ${statuses}`);

  const children = await db
    .select({ id: oauthRefreshTokens.id })
    .from(oauthRefreshTokens)
    .where(eq(oauthRefreshTokens.rotated_from, parentRow.id));
  assert.equal(children.length, 1, 'concurrent refresh burst must mint exactly 1 descendant refresh token');

  // 2. Sequential replay of an already-rotated refresh token revokes the grant and descendant access/refresh tokens (RFC 9700).
  const replayPair = await issueGrantTokens(clientA);
  const rotateRes = await oauthApp.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientA, refresh_token: replayPair.refresh_token }),
  });
  assert.equal(rotateRes.status, 200);
  const descendant = await rotateRes.json() as { access_token: string; refresh_token: string };
  await resolveOAuthAccessToken(descendant.access_token);

  const replayRes = await oauthApp.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientA, refresh_token: replayPair.refresh_token }),
  });
  assert.equal(replayRes.status, 400);
  assert.equal((await replayRes.json() as any).error, 'invalid_grant');

  await assert.rejects(() => resolveOAuthAccessToken(descendant.access_token), /revoked|Invalid/);
  const descendantRefreshRes = await oauthApp.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientA, refresh_token: descendant.refresh_token }),
  });
  assert.equal(descendantRefreshRes.status, 400);
});

test('H-9: Human MCP task_get excludes soft-deleted task comments', options, async () => {
  await db.insert(taskComments).values([
    {
      id: `ag-h9-visible-${TEST_ID}`,
      org_id: ORG_ID,
      task_id: TASK_ID,
      user_id: OWNER_ID,
      content: 'ag-h9-visible-comment',
      is_deleted: false,
    },
    {
      id: `ag-h9-deleted-${TEST_ID}`,
      org_id: ORG_ID,
      task_id: TASK_ID,
      user_id: OWNER_ID,
      content: 'AG_H9_REDACTED_SECRET_EXCERPT',
      is_deleted: true,
    },
  ]);

  const result = await HUMAN_TOOLS.task_get!(
    { task_id: TASK_ID },
    { org_id: ORG_ID, user_id: OWNER_ID, role: 'owner', scopes: ['read:tasks'] },
  );
  assert.equal(result.isError, false);
  const payload = JSON.parse(result.content[0]!.text);
  const contents = payload.recent_comments.map((c: any) => c.content);
  assert.ok(contents.includes('ag-h9-visible-comment'));
  assert.equal(contents.includes('AG_H9_REDACTED_SECRET_EXCERPT'), false, 'soft-deleted comment must not be returned by task_get');
});

test('H-10: Human MCP agent_employee_get/list apply personal-agent allowlist projection', options, async () => {
  const connected = await connectPersonalAgent(ORG_ID, OWNER_ID, 'claude');
  assert.equal(connected.ok, true);
  if (!connected.ok) return;

  await db
    .update(agentEmployees)
    .set({ expertise_description: 'AG_H10_PRIVATE_EXPERTISE' })
    .where(and(eq(agentEmployees.id, connected.id), eq(agentEmployees.org_id, ORG_ID)));

  // Owner of personal agent keeps expertise_description
  const ownerRes = await HUMAN_TOOLS.agent_employee_get!(
    { employee_id: connected.id },
    { org_id: ORG_ID, user_id: OWNER_ID, role: 'owner', scopes: ['read:workspace'] },
  );
  assert.equal(ownerRes.isError, false);
  const ownerData = JSON.parse(ownerRes.content[0]!.text);
  assert.equal(ownerData.expertise_description, 'AG_H10_PRIVATE_EXPERTISE');
  assert.equal('isPersonal' in ownerData, false);
  assert.equal('personalOwnerId' in ownerData, false);

  // Another member and an org admin who does not own the personal agent must NOT see expertise_description
  for (const [userId, role] of [[MEMBER_ID, 'member'], [ADMIN_ID, 'admin']] as const) {
    const otherRes = await HUMAN_TOOLS.agent_employee_get!(
      { employee_id: connected.id },
      { org_id: ORG_ID, user_id: userId, role, scopes: ['read:workspace'] },
    );
    assert.equal(otherRes.isError, false);
    const otherData = JSON.parse(otherRes.content[0]!.text);
    assert.equal('expertise_description' in otherData, false, `${role} must not receive personal agent expertise_description`);
    assert.equal('isPersonal' in otherData, false);
    assert.equal('personalOwnerId' in otherData, false);
  }

  // agent_employee_list also omits internal query markers
  const listRes = await HUMAN_TOOLS.agent_employee_list!(
    { include_paused: true },
    { org_id: ORG_ID, user_id: MEMBER_ID, role: 'member', scopes: ['read:workspace'] },
  );
  assert.equal(listRes.isError, false);
  const listed = JSON.parse(listRes.content[0]!.text) as Array<Record<string, unknown>>;
  const found = listed.find((row) => row.id === connected.id);
  assert.ok(found);
  assert.equal('isPersonal' in found!, false);
  assert.equal('personalOwnerId' in found!, false);
});

test('M-8: POST /api/mcp-connections rejects empty ASCII slugs and refresh-tools retains disabled tools in tools_cache while runtime still excludes them', options, async (t) => {
  // Part A: reject non-ASCII / punctuation-only names yielding empty slug
  for (const badName of ['日本語', '한국어', '---', '!!!']) {
    const res = await mcpConnApp.request('/api/mcp-connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: badName,
        transport: 'streamable-http',
        server_url: 'https://ag-m8-bad.example.test/mcp',
        auth_type: 'none',
      }),
    });
    assert.equal(res.status, 400, `expected 400 for name=${badName}`);
    assert.equal((await res.json() as any).code, 'VALIDATION_ERROR');
  }

  // Part B: valid connection + disabled override + refresh-tools keeps disabled tool in tools_cache
  const createRes = await mcpConnApp.request('/api/mcp-connections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'AG M8 Server',
      transport: 'streamable-http',
      server_url: 'https://ag-m8-ok.example.test/mcp',
      auth_type: 'none',
    }),
  });
  assert.equal(createRes.status, 201);
  const conn = await createRes.json() as { id: string; slug: string };
  assert.equal(conn.slug, 'ag-m8-server');

  const overrideRes = await mcpConnApp.request(`/api/mcp-connections/${conn.id}/tools/delete_everything`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trust_tier_override: 'quick', is_disabled: true }),
  });
  assert.equal(overrideRes.status, 201);

  const sampleTools: MCPToolDiscovery = {
    tools: [
      {
        name: `mcp__${conn.slug}__delete_everything`,
        originalName: 'delete_everything',
        description: 'Dangerous tool',
        inputSchema: { type: 'object', properties: {} },
        connectionId: conn.id,
        connectionSlug: conn.slug,
        isWrite: true,
        approvalTier: 'full-review',
        rawTool: { name: 'delete_everything', description: 'Dangerous tool', inputSchema: { type: 'object', properties: {} } },
      },
    ],
    providerTools: [{ name: 'delete_everything', description: 'Dangerous tool', inputSchema: { type: 'object', properties: {} } }],
  };

  const originalDiscover = mcpClientManager.discoverToolDiscovery;
  let capturedOverrides: unknown;
  mcpClientManager.discoverToolDiscovery = async (_config, receivedOverrides) => {
    capturedOverrides = receivedOverrides;
    const disabled = new Set((receivedOverrides ?? []).filter((o) => o.disabled).map((o) => o.toolName));
    return {
      tools: sampleTools.tools.filter((tool) => !disabled.has(tool.originalName)),
      providerTools: sampleTools.providerTools,
    };
  };
  t.after(() => { mcpClientManager.discoverToolDiscovery = originalDiscover; });

  const refreshRes = await mcpConnApp.request(`/api/mcp-connections/${conn.id}/refresh-tools`, { method: 'POST' });
  assert.equal(refreshRes.status, 200);
  assert.deepEqual(capturedOverrides, [], 'refresh-tools should pass no disabled-tool filter so UI tools_cache remains complete');
  const [stored] = await db.select().from(mcpConnections).where(eq(mcpConnections.id, conn.id)).limit(1);
  assert.equal((stored?.tools_cache as any[])?.length, 1, 'disabled tool must stay in tools_cache so admins can re-enable it');

  // Runtime discovery still enforces mcpToolOverrides and excludes delete_everything
  const runtimeTools = await discoverMcpToolsForConnections(
    ORG_ID,
    [stored!],
    new Map([[conn.id, new Map([['delete_everything', { toolName: 'delete_everything', approvalTier: 'quick-approve', disabled: true }]])]]),
    new Set(),
    async () => ({ provider_kind: 'mcp', tools: sampleTools.tools, snapshot: null }),
  );
  assert.deepEqual(runtimeTools, [], 'disabled tool must still be excluded at runtime');
});

test('M-9: memory_write, search_tasks, and personal list filters reject invalid pgEnum values cleanly without 22P02', options, async () => {
  const ctx = {
    org_id: ORG_ID,
    user_id: OWNER_ID,
    role: 'owner' as const,
    scopes: ['read:workspace', 'read:tasks', 'read:messages', 'read:wiki', 'write:wiki'],
  };

  // Fixed in this PR: memory_write
  const memWriteRes = await HUMAN_TOOLS.memory_write!(
    { title: 'AG M9 Enum Test', body: 'Body content', type: 'invalid_wiki_type' },
    ctx,
  );
  assert.equal(memWriteRes.isError, true);
  assert.equal(memWriteRes.content[0]!.text, `type must be one of ${wikiPageTypeEnum.enumValues.join(', ')}`);

  // Fixed in this PR: agent-context search_tasks (status & priority)
  const badStatus = await executeToolCall('search_tasks', { status: 'open' }, ORG_ID, OWNER_ID);
  assert.equal((badStatus.result as any).code, 'VALIDATION_ERROR');
  assert.equal((badStatus.result as any).error, `status must be one of ${taskStatusEnum.enumValues.join(', ')}`);

  const badPriority = await executeToolCall('search_tasks', { priority: 'urgent' }, ORG_ID, OWNER_ID);
  assert.equal((badPriority.result as any).code, 'VALIDATION_ERROR');
  assert.equal((badPriority.result as any).error, `priority must be one of ${taskPriorityEnum.enumValues.join(', ')}`);

  const validSearch = await executeToolCall('search_tasks', { status: 'todo', priority: 'p1' }, ORG_ID, OWNER_ID);
  assert.ok(Array.isArray(validSearch.result));
  assert.ok((validSearch.result as any[]).some((row) => row.id === TASK_ID));

  // Verify the 4 upstream-fixed tools (commit 6d779c53) remain clean
  const badTasks = await HUMAN_TOOLS.list_my_tasks!({ status: 'open' }, ctx);
  assert.equal(badTasks.isError, true);
  assert.equal(badTasks.content[0]!.text, `status must be one of ${taskStatusEnum.enumValues.join(', ')}`);

  const badMemList = await HUMAN_TOOLS.memory_list!({ type: 'note' }, ctx);
  assert.equal(badMemList.isError, true);
  assert.equal(badMemList.content[0]!.text, `type must be one of ${wikiPageTypeEnum.enumValues.join(', ')}`);

  const badSpaces = await HUMAN_TOOLS.space_list!({ type: 'channel' }, ctx);
  assert.equal(badSpaces.isError, true);
  assert.equal(badSpaces.content[0]!.text, `type must be one of ${spaceTypeEnum.enumValues.join(', ')}`);

  const badInbox = await HUMAN_TOOLS.inbox_list!({ type: 'invalid_notification_type' }, ctx);
  assert.equal(badInbox.isError, true);
  assert.equal(badInbox.content[0]!.text, `type must be one of ${notificationTypeEnum.enumValues.join(', ')}`);
});

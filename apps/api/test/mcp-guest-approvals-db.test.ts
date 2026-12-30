import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import {
  mcpTokens, notifications, oauthAccessTokens, oauthAuditEvents, oauthAuthorizationCodes, oauthClients, oauthGrants, oauthRefreshTokens, orgMembers,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { canonicalizeOAuthMcpResource, createAuthorizationCode, exchangeAuthorizationCode, issueTokensForGrant, pkceS256, refreshOAuthAccessToken } from '../src/lib/oauth-mcp.js';
import { memberRoutes } from '../src/routes/members.js';
import { mcpAccessRoutes } from '../src/routes/mcp-access.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { oauthProtectedRoutes } from '../src/routes/oauth-mcp.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

async function promote(orgId: string, ownerId: string, userId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: ownerId, org_id: orgId, email: 'owner@example.test', role: 'owner' });
    await next();
  });
  app.route('/api/members', memberRoutes);
  const result = await app.request('/api/members/' + userId, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'member' }),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { success: true });
}

const listTools = (token: string) => mcpServerV1Routes.request('/?profile=full', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});

test('a guest promotion with no connections to retire sends no notice', { skip: !safeTestDatabaseUrl() }, async t => {
  const ws = await createAgentAccessWorkspace('Guest promotion');
  t.after(() => ws.drop());
  await promote(ws.orgId, await ws.person('Owner', 'owner'), await ws.person('Guest', 'guest'));
  assert.deepEqual(await db.select().from(notifications).where(eq(notifications.org_id, ws.orgId)), []);
});

async function consentWorkspace(t: TestContext) {
  const ws = await createAgentAccessWorkspace('Guest consent');
  const orgId = ws.orgId;
  const clientId = randomUUID();
  const redirectUri = 'http://127.0.0.1:9999/cb';
  t.after(async () => {
    await db.delete(oauthRefreshTokens).where(inArray(oauthRefreshTokens.grant_id,
      db.select({ id: oauthGrants.id }).from(oauthGrants).where(eq(oauthGrants.org_id, orgId))));
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, orgId));
    await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.org_id, orgId));
    await db.delete(oauthGrants).where(eq(oauthGrants.org_id, orgId));
    await db.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.org_id, orgId));
    await db.delete(oauthClients).where(eq(oauthClients.client_id, clientId));
    await ws.drop();
  });
  await db.insert(oauthClients).values({
    client_id: clientId, client_name: 'Guest consent', redirect_uris: [redirectUri], metadata: {},
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  });
  return { ws, orgId, clientId, redirectUri };
}

for (const role of ['member', 'guest'] as const) {
  test(`read-only exchange and refresh require active membership for a ${role}`, { skip: !safeTestDatabaseUrl() }, async t => {
    const { ws, orgId, clientId, redirectUri } = await consentWorkspace(t);
    const userId = await ws.person('Reader', role);
    const codeVerifier = 'a'.repeat(48);
    const authorize = () => createAuthorizationCode({
      orgId, userId, clientId, redirectUri, scopes: ['read:workspace'], resource: canonicalizeOAuthMcpResource(null)!,
      codeChallenge: pkceS256(codeVerifier), codeChallengeMethod: 'S256',
    });
    const exchange = (code: string) => exchangeAuthorizationCode({ code, clientId, redirectUri, codeVerifier });
    const refresh = (refreshToken: string) => refreshOAuthAccessToken({ clientId, refreshToken });
    const [renewed, kept] = [await exchange((await authorize()).code), await exchange((await authorize()).code)];
    assert.equal((await refresh(renewed.refresh_token)).scope, 'read:workspace');
    const pending = await authorize();
    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId)));
    await t.test('exchange', async () => {
      await assert.rejects(exchange(pending.code), { status: 400, code: 'invalid_grant' });
    });
    await t.test('refresh', async () => {
      await assert.rejects(refresh(kept.refresh_token), { status: 400, code: 'invalid_grant' });
    });
    const grants = await db.select().from(oauthGrants).where(eq(oauthGrants.org_id, orgId));
    assert.equal(grants.length, 2);
    assert.equal((await db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.org_id, orgId))).length, 3);
    assert.equal((await db.select().from(oauthRefreshTokens).where(inArray(oauthRefreshTokens.grant_id, grants.map(grant => grant.id)))).length, 3);
  });
}

test('guest consent never grants approval access, including after promotion', { skip: !safeTestDatabaseUrl() }, async t => {
  const { ws, orgId, clientId, redirectUri } = await consentWorkspace(t);
  const userId = await ws.person('Guest', 'guest');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: 'guest@example.test', role: 'guest' });
    await next();
  });
  app.route('/api/mcp-access', mcpAccessRoutes);
  app.route('/api/oauth', oauthProtectedRoutes);
  const post = (path: string, body: object) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const mint = (scopes: string[]) => post('/api/mcp-access/tokens', { name: 'Guest connection', scopes });
  assert.equal((await mint(['approve:actions'])).status, 400);
  const personal = await mint(['read:workspace', 'write:tasks', 'approve:actions']);
  assert.equal(personal.status, 201);
  const issued = await personal.json() as { token: string; scopes: string[] };
  assert.deepEqual(issued.scopes, ['read:workspace', 'write:tasks']);
  const reader = await (await mint(['read:workspace'])).json() as { token: string };

  const codeVerifier = 'a'.repeat(48);
  const request = { response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    code_challenge: pkceS256(codeVerifier), code_challenge_method: 'S256' };
  const preview = await app.request('/api/oauth/authorize/preview?' + new URLSearchParams(request));
  assert.equal(preview.status, 200);
  assert.ok(!(await preview.json() as { available_scopes: string[] }).available_scopes.includes('approve:actions'));
  const consent = (scope: string) => post('/api/oauth/authorize', { ...request, scope });
  assert.equal((await consent('approve:actions offline_access')).status, 400);
  const authorize = async (scope: string) => {
    const response = await consent(scope);
    assert.equal(response.status, 200);
    const redirect = new URL((await response.json() as { redirect_to: string }).redirect_to);
    return { code: redirect.searchParams.get('code')!, codeVerifier, clientId, redirectUri };
  };
  const code = await authorize('read:workspace approve:actions');
  const [saved] = await db.select().from(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.org_id, orgId));
  assert.deepEqual(saved!.scopes, ['read:workspace']);
  const oauth = await exchangeAuthorizationCode(code);
  assert.equal(oauth.scope, 'read:workspace');

  // Workspace write implies decisions for members. An old guest connection must
  // never acquire that ability through a role change, even via an unspent code.
  const wide = await (await mint(['write:workspace'])).json() as { token: string; token_id: string };
  const operator = await exchangeAuthorizationCode(await authorize('write:workspace'));
  const second = await exchangeAuthorizationCode(await authorize('read:workspace write:workspace'));
  const grantIds = (await db.select().from(oauthGrants).where(eq(oauthGrants.org_id, orgId)))
    .filter(grant => grant.scopes.includes('write:workspace')).map(grant => grant.id);
  assert.equal(grantIds.length, 2);
  const pending = await authorize('write:workspace');
  await db.update(mcpTokens).set({ scopes: ['read:workspace', 'approve:actions'] })
    .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, wide.token_id)));
  const guest = await resolveMcpPrincipal(wide.token);
  assert.equal(guest.kind, 'human');
  assert.deepEqual(guest.scopes, ['read:workspace']);
  await promote(orgId, await ws.person('Owner', 'owner'), userId);
  for (const token of [operator.access_token, second.access_token, wide.token]) {
    const response = await listTools(token);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer .*resource_metadata=/i);
  }
  for (const token of [reader.token, oauth.access_token]) assert.equal((await listTools(token)).status, 200);
  const access = await db.select().from(oauthAccessTokens).where(inArray(oauthAccessTokens.grant_id, grantIds));
  const refresh = await db.select().from(oauthRefreshTokens).where(inArray(oauthRefreshTokens.grant_id, grantIds));
  for (const rows of [access, refresh]) {
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.revoked_at));
  }
  // A rotation that read the grant just before promotion must not issue a fresh pair afterwards.
  const stale = access[0]!;
  await assert.rejects(issueTokensForGrant(stale.grant_id, orgId, userId, clientId, stale.resource, stale.scopes),
    { code: 'invalid_grant' });
  const audit = await db.select().from(oauthAuditEvents).where(and(
    eq(oauthAuditEvents.org_id, orgId), eq(oauthAuditEvents.user_id, userId),
    inArray(oauthAuditEvents.event, ['grant_revoked', 'token_revoked']),
  ));
  assert.equal(audit.length, 3);
  assert.ok(audit.every(row => row.metadata.reason === 'role_changed'));
  assert.deepEqual(audit.filter(row => row.event === 'grant_revoked' && row.client_id === clientId)
    .map(row => row.metadata.grant_id).sort(), [...grantIds].sort());
  const personalAudit = audit.find(row => row.event === 'token_revoked');
  assert.equal(personalAudit?.client_id, 'personal-token:' + wide.token_id);
  assert.deepEqual(personalAudit?.metadata, {
    token_id: wide.token_id, principal_kind: 'human', surface: 'mcp-access', reason: 'role_changed',
  });
  const notices = await db.select().from(notifications).where(eq(notifications.org_id, orgId));
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.user_id, userId);
  assert.equal(notices[0]!.link, '/settings/mcp-access');
  assert.match(notices[0]!.body ?? '', /role changed.*connect again.*Personal AI connections/i);
  await assert.rejects(resolveMcpPrincipal(wide.token));
  await assert.rejects(resolveMcpPrincipal(operator.access_token));
  await assert.rejects(refreshOAuthAccessToken({ clientId, refreshToken: operator.refresh_token }), { code: 'invalid_grant' });
  await assert.rejects(exchangeAuthorizationCode(pending));
  const member = await resolveMcpPrincipal(issued.token);
  assert.equal(member.kind, 'human');
  assert.deepEqual(member.scopes, issued.scopes);
  const rotated = await refreshOAuthAccessToken({ clientId, refreshToken: oauth.refresh_token });
  assert.equal(rotated.scope, 'read:workspace');
});

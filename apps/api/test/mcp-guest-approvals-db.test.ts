import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import {
  mcpTokens, oauthAccessTokens, oauthAuditEvents, oauthAuthorizationCodes, oauthClients, oauthGrants, oauthRefreshTokens, orgMembers,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { lockMembership, recordMembershipChange } from '../src/lib/membership-guard.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { exchangeAuthorizationCode, pkceS256, refreshOAuthAccessToken } from '../src/lib/oauth-mcp.js';
import { mcpAccessRoutes } from '../src/routes/mcp-access.js';
import { oauthProtectedRoutes } from '../src/routes/oauth-mcp.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('guest consent never grants approval access, including after promotion', { skip: !safeTestDatabaseUrl() }, async t => {
  const ws = await createAgentAccessWorkspace('Guest consent');
  const orgId = ws.orgId;
  const userId = await ws.person('Guest', 'guest');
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

  await db.insert(oauthClients).values({
    client_id: clientId, client_name: 'Guest consent', redirect_uris: [redirectUri], metadata: {},
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  });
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
  const pending = await authorize('write:workspace');
  await db.update(mcpTokens).set({ scopes: ['read:workspace', 'approve:actions'] })
    .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, wide.token_id)));
  const guest = await resolveMcpPrincipal(wide.token);
  assert.equal(guest.kind, 'human');
  assert.deepEqual(guest.scopes, ['read:workspace']);
  await db.transaction(async tx => {
    const target = { orgId, targetUserId: userId };
    const locked = await lockMembership(tx, target);
    await recordMembershipChange(tx, { ...target, locked, change: { role: 'member' } });
    await tx.update(orgMembers).set({ role: 'member' }).where(eq(orgMembers.id, locked.membership!.id));
  });
  await assert.rejects(resolveMcpPrincipal(wide.token));
  await assert.rejects(resolveMcpPrincipal(operator.access_token));
  await assert.rejects(refreshOAuthAccessToken({ clientId, refreshToken: operator.refresh_token }));
  await assert.rejects(exchangeAuthorizationCode(pending));
  const member = await resolveMcpPrincipal(issued.token);
  assert.equal(member.kind, 'human');
  assert.deepEqual(member.scopes, issued.scopes);
  const rotated = await refreshOAuthAccessToken({ clientId, refreshToken: oauth.refresh_token });
  assert.equal(rotated.scope, 'read:workspace');
});

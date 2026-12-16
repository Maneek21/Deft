import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { agentEmployees, mcpTokens, oauthAccessTokens, oauthGrants, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken, issueScopedEmployeeMcpToken, resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { randomToken, resolveOAuthAccessToken, sha256 } from '../src/lib/oauth-mcp.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';

test('MCP resolves live credentials and bounds usage writes', async (t) => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const employeeId = randomUUID();
  const grantId = randomUUID();
  const identity = { org_id: orgId, user_id: userId, client_id: randomUUID(), scopes: ['read:tasks'] };
  const token = randomToken('deft_oat');
  const future = new Date(Date.now() + 3600000);
  const resource = mcpResourceUrl();
  const byOrg = eq(oauthAccessTokens.org_id, orgId);
  const grant = eq(oauthGrants.org_id, orgId);
  const member = eq(orgMembers.org_id, orgId);
  t.after(async () => {
    await db.delete(oauthAccessTokens).where(byOrg);
    await db.delete(oauthGrants).where(grant);
    await db.delete(mcpTokens).where(eq(mcpTokens.org_id, orgId));
    await db.delete(agentEmployees).where(eq(agentEmployees.org_id, orgId));
    await db.delete(orgMembers).where(member);
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
    await closeDb();
  });
  await db.insert(orgs).values({ id: orgId, name: 'Connections', slug: orgId });
  await db.insert(users).values({ id: userId, name: 'Member' });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: userId });
  await db.insert(oauthGrants).values({ ...identity, id: grantId, app_name: 'Calendar' });
  await db.insert(oauthAccessTokens).values({
    ...identity, grant_id: grantId, token_hash: sha256(token), expires_at: future, resource,
  });

  let reads = 0;
  let writes = 0;
  let affected = 0;
  const query = pg.Pool.prototype.query;
  t.mock.method(pg.Pool.prototype, 'query', async function (this: pg.Pool, ...args: unknown[]) {
    const result = await Reflect.apply(query, this, args) as pg.QueryResult;
    if (result.command === 'SELECT') reads++;
    if (result.command === 'UPDATE') {
      writes++;
      affected += result.rowCount ?? 0;
    }
    return result;
  });
  await Promise.all(Array.from({ length: 10 }, async () => {
    const principal = await resolveMcpPrincipal(token);
    assert.equal(principal.kind, 'oauth');
    assert.deepEqual(principal.scopes, identity.scopes);
  }));
  assert.equal(reads, 10);
  assert.equal(affected, 1);
  for (const count of [1, 20, 50]) {
    reads = writes = 0;
    await Promise.all(Array.from({ length: count }, () => resolveMcpPrincipal(token)));
    assert.deepEqual([reads, writes], [count, 0]);
  }
  const stale = new Date(Date.now() - 301000);
  await db.update(oauthAccessTokens).set({ last_used_at: stale }).where(byOrg);
  const before = affected;
  await resolveMcpPrincipal(token);
  assert.equal(affected, before + 1);

  const refused = (status: number, message: string) =>
    assert.rejects(resolveOAuthAccessToken(token), { status, message });
  const now = new Date();
  await db.update(orgMembers).set({ is_active: false }).where(member);
  await db.update(oauthGrants).set({ revoked_at: now }).where(grant);
  await db.update(oauthAccessTokens).set({ revoked_at: now, expires_at: stale, resource: 'other' }).where(byOrg);
  await refused(401, 'Invalid OAuth access token');
  await db.update(oauthAccessTokens).set({ revoked_at: null }).where(byOrg);
  await refused(401, 'OAuth access token expired');
  await db.update(oauthAccessTokens).set({ expires_at: future }).where(byOrg);
  await refused(403, 'OAuth token audience does not match this MCP server');
  await db.update(oauthAccessTokens).set({ resource }).where(byOrg);
  await refused(403, 'OAuth grant revoked');
  await db.update(oauthGrants).set({ revoked_at: null, org_id: randomUUID() }).where(grant);
  await refused(403, 'OAuth grant revoked');
  await db.update(oauthGrants).set({ org_id: orgId }).where(eq(oauthGrants.id, grantId));
  await refused(403, 'OAuth token owner is not an active org member');
  await assert.rejects(resolveMcpPrincipal(token), { status: 403, code: 'forbidden' });
  await db.update(orgMembers).set({ is_active: true, role: 'guest' }).where(member);
  assert.equal((await resolveOAuthAccessToken(token)).role, 'guest');

  const personal = await issuePersonalMcpToken({ orgId, userId, createdBy: userId, name: 'Tasks', scopes: identity.scopes });
  const legacy = randomBytes(32).toString('base64url');
  await db.insert(agentEmployees).values({
    id: employeeId, org_id: orgId, user_id: userId, created_by: userId, name: 'Assistant',
    slug: employeeId, role: 'custom', system_prompt: 'Help', is_byoa: true, mcp_token_hash: await bcrypt.hash(legacy, 4),
  });
  const gateway = await resolveMcpPrincipal(legacy);
  assert.ok(gateway.kind === 'agent' && gateway.gateway_employees[0]?.employee_id === employeeId && !gateway.token_id);
  const employee = await issueScopedEmployeeMcpToken({ orgId, employeeId, bcryptRounds: 4 });
  for (const [issued, kind, expectedReads] of [[personal, 'human', 2], [employee, 'agent', 3]] as const) {
    writes = 0;
    assert.equal((await resolveMcpPrincipal(issued.raw)).kind, kind);
    assert.equal(writes, 1);
    reads = writes = 0;
    assert.equal((await resolveMcpPrincipal(issued.raw)).token_id, issued.tokenId);
    assert.deepEqual([reads, writes], [expectedReads, 0]);
    await db.update(mcpTokens).set({ revoked_at: now }).where(eq(mcpTokens.id, issued.tokenId));
    await assert.rejects(resolveMcpPrincipal(issued.raw), { status: 401 });
  }
});

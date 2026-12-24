import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import { keyHashing } from '../src/lib/password-hashing.js';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { agentEmployees, mcpTokens, oauthAccessTokens, oauthGrants, orgMembers, orgs, users } from '@deft/db/schema';

const databaseUrl = process.env.DEFT_TEST_DATABASE_URL;
if (!databaseUrl || !/(?:test|ci|acceptance)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error('MCP lookup tests require a disposable DEFT_TEST_DATABASE_URL');
}

test('MCP resolves live credentials and bounds usage writes', async (t) => {
  process.env.DATABASE_URL = databaseUrl;
  const { closeDb, db } = await import('../src/lib/db.js');
  const {
    firstClassMcpAuthentication,
    issuePersonalMcpToken, issueScopedEmployeeMcpToken, resolveMcpPrincipal, mcpTokenVerificationCacheForTests: cache,
  } = await import('../src/lib/mcp-token.js');
  const { resolveGatewayToken } = await import('./fixtures/headless-auth-gateway.js');
  const { randomToken, resolveOAuthAccessToken, sha256 } = await import('../src/lib/oauth-mcp.js');
  const { mcpResourceUrl } = await import('../src/lib/public-url.js');
  const orgId = randomUUID();
  const userId = randomUUID();
  const employeeId = randomUUID();
  const otherOrg = randomUUID();
  const historicalIds = [randomUUID(), randomUUID()];
  const grantId = randomUUID();
  const identity = { org_id: orgId, user_id: userId, client_id: randomUUID(), scopes: ['read:tasks'] };
  const token = randomToken('deft_oat');
  const future = new Date(Date.now() + 3600000);
  const resource = mcpResourceUrl();
  const byOrg = eq(oauthAccessTokens.org_id, orgId);
  const grant = eq(oauthGrants.org_id, orgId);
  const member = eq(orgMembers.org_id, orgId);
  t.after(async () => {
    await db.delete(mcpTokens).where(eq(mcpTokens.org_id, otherOrg));
    await db.delete(agentEmployees).where(eq(agentEmployees.org_id, otherOrg));
    await db.delete(orgs).where(eq(orgs.id, otherOrg));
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
  let revokeBeforeUse = false;
  let gatewayIds: string[] = [];
  const query = pg.Pool.prototype.query;
  t.mock.method(pg.Pool.prototype, 'query', async function (this: pg.Pool, ...args: unknown[]) {
    const statement = (args[0] as { text?: string }).text ?? '';
    if (revokeBeforeUse && /^update "oauth_access_tokens" set "last_used_at"/i.test(statement)) {
      revokeBeforeUse = false;
      await db.update(oauthAccessTokens).set({ revoked_at: new Date() }).where(byOrg);
    }
    const result = await Reflect.apply(query, this, args) as pg.QueryResult;
    if (statement.includes('from "agent_employees"') && statement.includes('not exists')) {
      // Count exactly the candidates returned to this request. Other tests
      // can add or remove unrelated rows between separate SQL statements.
      gatewayIds = result.rows.map(row => row[0]);
    }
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
  await db.update(oauthAccessTokens).set({ last_used_at: null }).where(byOrg);
  revokeBeforeUse = true;
  await resolveMcpPrincipal(token);
  assert.equal(revokeBeforeUse, false);
  const [afterRace] = await db.select({ used: oauthAccessTokens.last_used_at }).from(oauthAccessTokens).where(byOrg);
  assert.equal(afterRace?.used, null);

  async function assertRefusedWithoutFallback() {
    reads = writes = 0;
    cache.clear();
    await assert.rejects(resolveMcpPrincipal(token), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
    assert.deepEqual([reads, writes, cache.stats().bcrypt_compares], [1, 0, 0]);
  }
  await assertRefusedWithoutFallback();

  const refused = (status: number, message: string) =>
    assert.rejects(resolveOAuthAccessToken(token), { status, message });
  const now = new Date();
  await db.update(orgMembers).set({ is_active: false }).where(member);
  await db.update(oauthGrants).set({ revoked_at: now }).where(grant);
  await db.update(oauthAccessTokens).set({ revoked_at: now, expires_at: stale, resource: 'other' }).where(byOrg);
  await refused(401, 'Invalid OAuth access token');
  await db.update(oauthAccessTokens).set({ revoked_at: null }).where(byOrg);
  await refused(401, 'OAuth access token expired');
  await assertRefusedWithoutFallback();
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
  reads = 0;
  const gateway = await resolveMcpPrincipal(legacy);
  assert.ok(gateway.kind === 'agent' && gateway.gateway_employees[0]?.employee_id === employeeId && !gateway.token_id);
  assert.equal(reads, 3, 'prefix, cold scan, live confirmation');
  reads = 0;
  assert.deepEqual(await resolveMcpPrincipal(legacy), gateway);
  assert.equal(reads, 2, 'prefix and one warm employee lookup');
  cache.clear();
  reads = 0;
  const direct = await resolveGatewayToken(legacy);
  assert.equal(reads, 2, 'direct cold scan and live confirmation');
  reads = 0;
  assert.deepEqual(await resolveGatewayToken(legacy), direct);
  assert.equal(reads, 1);

  // A first-class record inserted during comparison must decide on retry.
  const compare = bcrypt.compare;
  for (const [promoted, revoked] of [
    [randomToken('deft_mcp'), false], [randomBytes(32).toString('base64url'), false],
    [randomBytes(32).toString('base64url'), true],
  ] as const) {
    const promotedHash = await bcrypt.hash(promoted, 4);
    await db.update(agentEmployees).set({ mcp_token_hash: promotedHash }).where(eq(agentEmployees.org_id, orgId));
    cache.clear();
    const held = t.mock.method(keyHashing, 'compare', async (value: string, hash: string) => {
      const matched = await compare(value, hash);
      if (matched && hash === promotedHash) {
        await db.insert(mcpTokens).values({
          org_id: orgId, agent_employee_id: employeeId, principal_kind: 'agent', name: 'Scoped',
          token_hash: promotedHash, token_prefix: promoted.slice(0, 18), scopes: ['read:modules'],
          revoked_at: revoked ? new Date() : null,
        });
      }
      return matched;
    });
    await assert.rejects(resolveMcpPrincipal(promoted), { status: 401 });
    held.mock.restore();
    assert.equal(cache.stats().size, 0);
    if (revoked) await assert.rejects(resolveMcpPrincipal(promoted), { status: 401 });
    else assert.deepEqual((await resolveMcpPrincipal(promoted)).scopes, ['read:modules']);
  }
  for (const raw of ['deft_' + randomBytes(12).toString('hex'), ...['deft_oat', 'deft_ort', 'deft_oac', 'deft_mcp'].map(p => randomToken(p))]) {
    await db.update(agentEmployees).set({ mcp_token_hash: await bcrypt.hash(raw, 4) }).where(eq(agentEmployees.org_id, orgId));
    cache.clear();
    reads = 0;
    const historical = await resolveMcpPrincipal(raw);
    assert.ok(historical.kind === 'agent' && historical.gateway_employees[0]?.employee_id === employeeId && !historical.token_id);
    assert.equal(reads, 3);
    reads = 0;
    assert.deepEqual(await resolveMcpPrincipal(raw), historical);
    assert.equal(reads, 2);
  }
  await db.insert(orgs).values({ id: otherOrg, name: 'Other connections', slug: otherOrg });
  for (const id of historicalIds) {
    await db.insert(agentEmployees).values({
      id, org_id: otherOrg, user_id: userId, created_by: userId, name: 'Earlier assistant',
      slug: id, role: 'custom', system_prompt: 'Help', is_byoa: true,
      mcp_token_hash: await bcrypt.hash(randomBytes(32).toString('base64url'), 4),
    });
  }
  for (const prefix of ['deft_oat', 'deft_ort', 'deft_oac', 'deft_mcp']) {
    const raw = randomToken(prefix);
    const issued = await issueScopedEmployeeMcpToken({ orgId, employeeId, rawToken: raw, bcryptRounds: 4 });
    cache.clear();
    gatewayIds = [];
    await assert.rejects(resolveMcpPrincipal(raw + 'x'), { status: 401 });
    assert.equal(cache.stats().prefix_compares, 1);
    assert.ok(historicalIds.every(id => gatewayIds.includes(id)));
    assert.ok(!gatewayIds.includes(employeeId));
    assert.equal(cache.stats().gateway_compares, gatewayIds.length);
    t.diagnostic(`Typed miss: ${gatewayIds.length} historical comparisons, including two fixture rows and no mirrored fixture row`);
    assert.equal((await resolveMcpPrincipal(raw)).token_id, issued.tokenId);
    const warm = cache.stats();
    await db.update(mcpTokens).set({ revoked_at: now }).where(eq(mcpTokens.id, issued.tokenId));
    await assert.rejects(resolveMcpPrincipal(raw), { status: 401 });
    assert.equal(cache.stats().hits, warm.hits + 1);
    assert.equal(cache.stats().bcrypt_compares, warm.bcrypt_compares);
  }
  const employee = await issueScopedEmployeeMcpToken({ orgId, employeeId, bcryptRounds: 4 });
  for (const [issued, kind, expectedReads] of [[personal, 'human', 2], [employee, 'agent', 2]] as const) {
    reads = writes = 0;
    assert.equal((await resolveMcpPrincipal(issued.raw)).kind, kind);
    assert.deepEqual([reads, writes], [expectedReads, 1]);
    reads = writes = 0;
    assert.equal((await resolveMcpPrincipal(issued.raw)).token_id, issued.tokenId);
    assert.deepEqual([reads, writes], [expectedReads, 0]);
    cache.clear();
    const changed = t.mock.method(keyHashing, 'compare', async (value: string, hash: string) => {
      const matched = await compare(value, hash);
      if (matched) {
        await db.update(mcpTokens).set({ scopes: ['read:wiki'] }).where(eq(mcpTokens.id, issued.tokenId));
      }
      return matched;
    });
    assert.deepEqual((await resolveMcpPrincipal(issued.raw)).scopes, ['read:wiki']);
    changed.mock.restore();
    await db.update(mcpTokens).set({ revoked_at: now }).where(eq(mcpTokens.id, issued.tokenId));
    await assert.rejects(resolveMcpPrincipal(issued.raw), { status: 401 });
  }
  // A prefix alone cannot select the employee. An exact match, even a
  // revoked one, must decide before the OAuth credential is used.
  await issueScopedEmployeeMcpToken({ orgId, employeeId, rawToken: token + 'x', bcryptRounds: 4 });
  assert.equal((await resolveMcpPrincipal(token)).kind, 'oauth');
  const overlap = await issueScopedEmployeeMcpToken({ orgId, employeeId, rawToken: token, bcryptRounds: 4 });
  await db.update(oauthAccessTokens).set({ last_used_at: null }).where(byOrg);
  assert.equal((await resolveMcpPrincipal(token)).token_id, overlap.tokenId);
  await db.update(mcpTokens).set({ revoked_at: now }).where(eq(mcpTokens.id, overlap.tokenId));
  await assert.rejects(resolveMcpPrincipal(token), { status: 401 });
  const [unused] = await db.select({ used: oauthAccessTokens.last_used_at }).from(oauthAccessTokens).where(byOrg);
  assert.equal(unused?.used, null);

  // Different orgs give separate sides of the full join. A prefix collision
  // cannot borrow OAuth authority, and an exact employee match still wins.
  const separate = randomToken('deft_oat');
  const accessId = randomUUID();
  await db.insert(oauthAccessTokens).values({
    ...identity, id: accessId, grant_id: grantId, token_hash: sha256(separate), expires_at: future, resource,
  });
  const other = { orgId: otherOrg, employeeId: historicalIds[0]!, bcryptRounds: 4 };
  await issueScopedEmployeeMcpToken({ ...other, rawToken: separate + 'x' });
  const oauth = await resolveMcpPrincipal(separate);
  assert.equal(oauth.kind, 'oauth');
  assert.equal(oauth.org_id, orgId);
  assert.equal(oauth.token_id, accessId);
  assert.deepEqual(oauth.scopes, identity.scopes);
  const exact = await issueScopedEmployeeMcpToken({ ...other, rawToken: separate });
  const byAccess = eq(oauthAccessTokens.id, accessId);
  await db.update(oauthAccessTokens).set({ last_used_at: null }).where(byAccess);
  const agent = await resolveMcpPrincipal(separate);
  assert.ok(agent.kind === 'agent' && agent.gateway_employees[0]?.employee_id === other.employeeId);
  assert.equal(agent.org_id, otherOrg);
  assert.equal(agent.token_id, exact.tokenId);
  assert.deepEqual(agent.scopes, exact.scopes);
  assert.equal(firstClassMcpAuthentication(agent)?.membership_authorization_version, -1);
  await db.update(mcpTokens).set({ revoked_at: now }).where(eq(mcpTokens.id, exact.tokenId));
  await assert.rejects(resolveMcpPrincipal(separate), { status: 401 });
  const [untouched] = await db.select({ used: oauthAccessTokens.last_used_at }).from(oauthAccessTokens).where(byAccess);
  assert.equal(untouched?.used, null);
});

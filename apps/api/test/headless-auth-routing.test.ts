import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';

// Exercise Drizzle's actual query generation without opening a connection.
for (const [prefix, tables] of [
  ['deft_oat_', ['oauth_access_tokens', 'mcp_tokens', 'agent_employees']],
  ['deft_mcp_', ['mcp_tokens', 'agent_employees']],
  ['deft_ort_', ['mcp_tokens', 'agent_employees']],
  ['deft_oac_', ['mcp_tokens', 'agent_employees']],
  ['legacy-', ['mcp_tokens', 'agent_employees']],
] as const) {
  test(`unknown ${prefix} credential reads only its candidate tables`, async (t) => {
    const reads: string[] = [];
    let legacyOnly = false;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      reads.push(/from "([^"]+)"/i.exec(text)?.[1] ?? 'unexpected statement');
      if (text.includes('from "agent_employees"')) legacyOnly = /not exists.*from "mcp_tokens"/i.test(text);
      return { rows: [] };
    });
    const bearer = prefix + randomBytes(32).toString('base64url');
    await assert.rejects(resolveMcpPrincipal(bearer), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.deepEqual(reads, tables);
    assert.equal(legacyOnly, prefix !== 'legacy-');
  });
}

test('a warm OAuth lookup reads one joined row and observes a changed membership', async (t) => {
  const statements: string[] = [];
  let active = true;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    statements.push(text);
    return { rows: [[
      'id', 'grant', 'org', 'user', 'client', ['read:tasks'], mcpResourceUrl(),
      null, new Date(Date.now() + 60000), new Date(), 'knowledge', active, 'guest', null,
    ]] };
  });
  const bearer = 'deft_oat_' + randomBytes(32).toString('base64url');
  assert.deepEqual(await resolveMcpPrincipal(bearer), {
    kind: 'oauth', token_id: 'id', grant_id: 'grant', org_id: 'org', user_id: 'user',
    client_id: 'client', scopes: ['read:tasks'], role: 'guest',
  });
  active = false;
  await assert.rejects(resolveMcpPrincipal(bearer), { status: 403, code: 'forbidden' });
  assert.equal(statements.length, 2);
  for (const statement of statements) {
    assert.match(statement, /left join "oauth_grants".*left join "orgs".*left join "org_members"/i);
    assert.match(statement, /left join "mcp_tokens".*"token_prefix"/i);
  }
});

test('expired and revoked OAuth credentials stop after the joined read', async (t) => {
  let reads = 0;
  t.mock.method(pg.Pool.prototype, 'query', async () => {
    reads++;
    return { rows: [[
      'id', 'grant', 'org', 'user', 'client', [], mcpResourceUrl(),
      reads === 1 ? new Date() : null, new Date(reads === 1 ? Date.now() + 60000 : 0),
      null, 'knowledge', true, 'guest', null,
    ]] };
  });
  for (const expected of [1, 2]) {
    await assert.rejects(resolveMcpPrincipal('deft_oat_' + randomBytes(32).toString('base64url')), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.equal(reads, expected);
  }
});

for (const prefix of ['deft_oat_', 'deft_ort_', 'deft_oac_', 'deft_mcp_']) {
  test(`${prefix} employee matches take precedence, including revocation`, async (t) => {
    const bearer = prefix + randomBytes(32).toString('base64url');
    const hash = await bcrypt.hash(bearer, 4);
    let revoked: Date | null = null;
    let gatewayReads = 0;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      if (text.includes('from "oauth_access_tokens"')) return { rows: [[
        'id', 'grant', 'org', 'user', 'client', [], mcpResourceUrl(),
        null, new Date(Date.now() + 60000), null, 'knowledge', true, 'guest', 'employee-key',
      ]] };
      if (text.includes('from "mcp_tokens"')) return { rows: [[
        'employee-key', 'org', null, 'employee', 'agent', hash, 1, [], revoked, new Date(),
      ]] };
      if (text.includes('from "org_members"')) return { rows: [[1]] };
      if (text.includes('from "agent_employees"') && !text.includes('mcp_token_hash')) {
        return { rows: [['employee', 'helper', 'standard', [], false, null, 'user', 1]] };
      }
      gatewayReads++;
      return { rows: [] };
    });
    assert.equal((await resolveMcpPrincipal(bearer)).token_id, 'employee-key');
    revoked = new Date();
    await assert.rejects(resolveMcpPrincipal(bearer), { status: 401 });
    assert.equal(gatewayReads, 0);
  });
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';

// Exercise Drizzle's actual query generation without opening a connection.
for (const [prefix, tables] of [
  ['deft_oat_', ['oauth_access_tokens']],
  ['deft_mcp_', ['mcp_tokens']],
  ['deft_ort_', []],
  ['deft_oac_', []],
  ['legacy-', ['mcp_tokens', 'agent_employees']],
] as const) {
  test(`unknown ${prefix} credential reads only its candidate tables`, async (t) => {
    const reads: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      reads.push(/from "([^"]+)"/i.exec(text)?.[1] ?? 'unexpected statement');
      return { rows: [] };
    });
    const bearer = prefix + randomBytes(32).toString('base64url');
    await assert.rejects(resolveMcpPrincipal(bearer), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.deepEqual(reads, tables);
  });
}

test('a warm OAuth lookup reads one joined row and observes a changed membership', async (t) => {
  const statements: string[] = [];
  let active = true;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    statements.push(text);
    return { rows: [[
      'id', 'grant', 'org', 'user', 'client', ['read:tasks'], mcpResourceUrl(),
      null, new Date(Date.now() + 60000), new Date(), 'knowledge', active, 'guest',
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
  }
});

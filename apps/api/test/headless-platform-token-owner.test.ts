import assert from 'node:assert/strict';
import test from 'node:test';
import {getTableColumns} from 'drizzle-orm';
import {mcpTokens} from '@deft/db/schema';
import {db} from '../src/lib/db.js';
import {discoverInstalledTools} from '../src/lib/app-installed-tool-discovery.js';

test('a personal token without a returned user ID stops discovery after the token lookup', async t => {
  const token: Record<string, unknown> = {
    id:'token', org_id:'org', user_id:null, principal_kind:'human', agent_employee_id:null,
    revoked_at:null, app_run_authorization_version:1,
  };
  const statements: string[] = [];
  t.mock.method(db.$client, 'query', async (query: {text:string}) => {
    statements.push(query.text);
    if (statements.length !== 1) throw new Error('Unexpected follow-up SQL');
    return {rows:[Object.keys(getTableColumns(mcpTokens)).map(key => token[key] ?? null)]};
  });
  const checkout = t.mock.method(db.$client, 'connect', async () => {
    throw new Error('Unexpected transaction');
  });
  await assert.rejects(discoverInstalledTools({
    kind:'personal_mcp', org_id:'org', user_id:'caller', token_id:'token',
  }), {message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
  assert.equal(statements.length, 1);
  assert.match(statements[0]!, /^select .*"user_id".* from "mcp_tokens" where /i);
  assert.equal(checkout.mock.callCount(), 0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { getTableColumns } from 'drizzle-orm';
import { oauthRefreshTokens, oauthGrants } from '@deft/db/schema';
import { mcpAccessRoutes } from '../src/routes/mcp-access.js';
import {
  authorizationScopeSelection, normalizeScopes, profileForScopes, refreshOAuthAccessToken,
  REMOTE_MCP_AUTHORIZATION_SCOPES, REMOTE_MCP_SCOPES,
} from '../src/lib/oauth-mcp.js';

const reserved = [
  'write:message-management', 'write:sharing', 'write:files', 'write:spaces',
  'write:personal', 'write:task-dispatch', 'write:attendees', 'write:bulk',
  'read:defty-history', 'read:app-private-resources',
];

test('unavailable permissions cannot stand in for an omitted scope', () => {
  for (const scope of reserved) {
    assert.ok(!REMOTE_MCP_AUTHORIZATION_SCOPES.some(name => name === scope));
    assert.deepEqual(normalizeScopes(scope), [], scope);
    assert.deepEqual(normalizeScopes([scope, 'offline_access']), []);
    assert.throws(() => authorizationScopeSelection(scope, {}), { code: 'invalid_scope' });
    assert.throws(() => authorizationScopeSelection('read:tasks', { scope }), { code: 'invalid_scope' });
    assert.deepEqual(normalizeScopes([scope, 'read:tasks']), ['read:tasks']);
  }
});

test('rotation copies only the stored permissions, including older narrow grants', async t => {
  const row = (columns: object, values: Record<string, unknown>) =>
    Object.keys(columns).map(key => values[key] ?? null);
  const expiry = new Date(Date.now() + 60_000).toISOString();
  let scopes: string[] = [];
  let issued = 0;
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query: pg.Pool.prototype.query, release() {} }));
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }, params: unknown[]) => {
    if (text.includes('from "org_members"')) return { rows: [['member']] };
    if (text.includes('from "oauth_refresh_tokens"')) {
      return { rows: [row(getTableColumns(oauthRefreshTokens), { id: 'old', grant_id: 'grant', expires_at: expiry })] };
    }
    if (text.includes('from "oauth_grants"')) {
      return { rows: [row(getTableColumns(oauthGrants), {
        id: 'grant', client_id: 'client', user_id: 'user', org_id: 'org', scopes,
      })] };
    }
    if (text.includes('update "oauth_refresh_tokens"')) return { rows: [['old']] };
    if (text.includes('insert into "oauth_access_tokens"')) {
      issued++;
      assert.ok(params.includes('{' + scopes.map(scope => '"' + scope + '"').join(',') + '}'));
    }
    return { rows: [] };
  });
  for (scopes of [['read:tasks'], ['read:apps', 'offline_access']]) {
    const rotated = await refreshOAuthAccessToken({ refreshToken: 'fixture', clientId: 'client' });
    assert.equal(rotated.scope, scopes.join(' '));
  }
  assert.equal(issued, 2);
});

test('existing grants and client limits stay distinct from catalog choices', () => {
  const defaults = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules'];
  assert.deepEqual(authorizationScopeSelection(undefined, {}).scopes, defaults);
  assert.deepEqual(normalizeScopes('unknown:legacy'), defaults);
  assert.deepEqual(REMOTE_MCP_AUTHORIZATION_SCOPES, [...REMOTE_MCP_SCOPES, 'ask:defty', 'offline_access']);
  assert.deepEqual(authorizationScopeSelection('read:apps invoke:apps', { scope: 'read:apps' }).scopes, ['read:apps']);
  assert.equal(profileForScopes(['read:apps', 'read:app-runs']), 'knowledge');
  assert.equal(profileForScopes(['invoke:apps']), 'task-helper');
  assert.equal(profileForScopes(['write:workspace']), 'workspace-operator');
});

test('personal token inventory identifies verified membership and leaves absent roles unknown', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
  for (const role of ['guest', 'owner', 'admin', 'member', undefined] as const) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: 'user', email: 'fixture@example.test', org_id: 'org', sid: 'session', role });
      await next();
    });
    app.route('/', mcpAccessRoutes);
    const response = await app.request('/tokens');
    assert.equal(response.status, 200);
    const body = await response.json() as { is_guest: boolean | null; allowed_scopes: string[] };
    assert.equal(body.is_guest, role === undefined ? null : role === 'guest');
    assert.equal(body.allowed_scopes.includes('approve:actions'), body.is_guest === false);
  }
});

test('personal setup refuses unsupported choices even alongside a valid scope', async () => {
  for (const scope of reserved.slice(0, -1)) {
    const response = await mcpAccessRoutes.request('/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopes: ['read:tasks', scope] }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /choose.*supported permission/i);
  }
});

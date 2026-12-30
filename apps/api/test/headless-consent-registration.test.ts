import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { getTableColumns } from 'drizzle-orm';
import { oauthClients } from '@deft/db/schema';
import { oauthProtectedRoutes, oauthPublicRoutes } from '../src/routes/oauth-mcp.js';
import { REMOTE_MCP_DEFAULT_READ_SCOPES, issueTokensForGrant } from '../src/lib/oauth-mcp.js';

const redirect = 'https://example.test/callback';
const post = (body: object) => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('registration rejects only explicitly reserved lists before saving a client', async t => {
  let inserts = 0;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    if (text.includes('insert into "oauth_clients"')) inserts++;
    return { rows: [] };
  });
  const register = (scope?: string) => oauthPublicRoutes.request('/register', post({ redirect_uris: [redirect], scope }));
  for (const scope of ['write:files', '  read:app-private-resources\twrite:sharing write:files  ']) {
    const response = await register(scope);
    assert.equal(response.status, 400);
    const body = await response.json() as { error: string; error_description: string };
    assert.equal(body.error, 'invalid_client_metadata');
    for (const name of scope.trim().split(/\s+/)) assert.ok(body.error_description.includes(name));
    assert.match(body.error_description, /explicit consent/i);
    assert.match(body.error_description, /choose supported permissions/i);
  }
  assert.equal(inserts, 0);
  const accepted = [
    [undefined, undefined], ['  ', undefined], ['write:files read:tasks', 'read:tasks'],
    ['write:files offline_access', ''], ['unknown:legacy write:files', ''],
    ['unknown:legacy', REMOTE_MCP_DEFAULT_READ_SCOPES.join(' ')],
  ] as const;
  for (const [scope, expected] of accepted) {
    const response = await register(scope);
    assert.equal(response.status, 201);
    const body = await response.json() as { scope?: string };
    assert.equal(body.scope, expected);
  }
  assert.equal(inserts, accepted.length);
});

test('an existing empty registration still starts read-only and can approve a narrow grant without offline access', async t => {
  const app = new Hono<{ Variables: { user: { id: string; org_id: string } } }>();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'reader', org_id: 'workspace' });
    await next();
  });
  app.route('/', oauthProtectedRoutes);
  const client: Record<string, unknown> = {
    client_id: 'example', client_name: 'Example', redirect_uris: [redirect], metadata: { scope: '' },
  };
  const saved: boolean[] = [];
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query: pg.Pool.prototype.query, release() {} }));
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }, params: unknown[]) => {
    if (text.includes('from "org_members"')) return { rows: [['member']] };
    if (text.includes('from "oauth_grants"')) return { rows: [['grant']] };
    if (text.includes('from "oauth_clients"')) {
      return { rows: [Object.keys(getTableColumns(oauthClients)).map(key => client[key] ?? null)] };
    }
    if (text.includes('insert into "oauth_authorization_codes"')) {
      saved.push(params.includes('reader') && params.includes('workspace') && params.includes('{"read:tasks"}'));
    }
    return { rows: [] };
  });
  const request = { response_type: 'code', client_id: 'example', redirect_uri: redirect,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' };
  const preview = await app.request('/authorize/preview?' + new URLSearchParams(request));
  assert.equal(preview.status, 200);
  assert.deepEqual((await preview.json() as { scopes: string[] }).scopes, REMOTE_MCP_DEFAULT_READ_SCOPES);
  const denied = await app.request('/authorize', post({ ...request, scope: 'write:files' }));
  assert.equal(denied.status, 400);
  assert.deepEqual(saved, []);
  const approved = await app.request('/authorize', post({ ...request, scope: 'read:tasks' }));
  assert.equal(approved.status, 200);
  assert.deepEqual(saved, [true]);
  const issued = await issueTokensForGrant('grant', 'workspace', 'reader', 'example', 'resource', ['read:tasks']);
  assert.equal(issued.scope, 'read:tasks');
  assert.ok(issued.refresh_token.length > 0);
});

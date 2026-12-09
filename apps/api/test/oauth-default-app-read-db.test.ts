// A person's assistant connected by OAuth without asking for scopes gets read
// access to the workspace's enabled Apps (read:modules), and nothing more:
// no App writes, no App actions, nothing for guests or disabled Apps, and an
// existing grant keeps the scopes it was given through every refresh.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test as nodeTest } from 'node:test';
import type { Hono } from 'hono';
import pg from 'pg';

import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const oldEnv = {
  DEFT_PUBLIC_URL: process.env.DEFT_PUBLIC_URL,
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  API_PORT: process.env.API_PORT,
};
delete process.env.DEFT_PUBLIC_URL;
process.env.API_PORT = '3301';
process.env.NEXT_PUBLIC_API_URL = 'http://localhost:3301';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3012';

const url = safeTestDatabaseUrl();
const test = url ? nodeTest : nodeTest.skip;
const suffix = randomUUID();
const ORG_ID = `oauth-app-read-org-${suffix}`;
const OWNER_ID = `oauth-app-read-owner-${suffix}`;
const GUEST_ID = `oauth-app-read-guest-${suffix}`;
const CLIENT_NAME = `Harbor Notes Assistant ${suffix}`;
const CONTACT = `Mara Quill ${suffix.slice(0, 8)}`;
const REDIRECT = 'http://localhost:3999/callback';
const OLD_DEFAULTS = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar'];
const NEW_DEFAULTS = [...OLD_DEFAULTS, 'read:modules'];

let app: Hono;
let helpers: typeof import('../src/lib/oauth-mcp.js');
let moduleService: typeof import('../src/lib/module-service.js');
let recordId = '';
let clientId = '';

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function cleanup(): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'DELETE FROM oauth_refresh_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE org_id = $1)', [ORG_ID]);
    for (const table of ['oauth_access_tokens', 'oauth_grants', 'oauth_authorization_codes', 'oauth_audit_events',
      'agent_mcp_call_audit', 'action_receipts', 'module_mutation_receipts', 'module_records', 'module_versions',
      'module_installations', 'audit_log', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_ID]);
    }
    await client.query('DELETE FROM oauth_clients WHERE client_name = $1', [CLIENT_NAME]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, GUEST_ID]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
}

async function post(path: string, body: unknown, bearer?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  return app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function issueToken(scopes: string[], userId = OWNER_ID) {
  const verifier = `verifier-${suffix}`;
  const resource = helpers.metadataUrls().resource;
  const { code } = await helpers.createAuthorizationCode({
    orgId: ORG_ID,
    userId,
    clientId,
    redirectUri: REDIRECT,
    codeChallenge: helpers.pkceS256(verifier),
    codeChallengeMethod: 'S256',
    resource,
    scopes,
  });
  const res = await post('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource,
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { access_token: string; refresh_token: string; scope: string };
}

/** The scopes a client that registered without a scope is offered by default. */
function scopeLessDefault(): string[] {
  const selection = helpers.authorizationScopeSelection(undefined, { client_name: CLIENT_NAME });
  assert.equal(selection.mode, 'deft-choice');
  return selection.scopes;
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await post('/api/mcp/v1', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);
  const body = (await res.json()) as any;
  const text = body.result
    ? (body.result.content ?? []).map((c: any) => c.text).join('')
    : JSON.stringify(body.error ?? body);
  const ok = res.status === 200 && body.result && body.result.isError !== true;
  return { status: res.status, ok, text };
}

async function recordCount(): Promise<number> {
  return withClient(async (client) => {
    const rows = await client.query('SELECT count(*)::int AS n FROM module_records WHERE org_id = $1', [ORG_ID]);
    return rows.rows[0].n as number;
  });
}

before(async () => {
  if (!url) return;
  helpers = await import('../src/lib/oauth-mcp.js');
  moduleService = await import('../src/lib/module-service.js');
  const routes = await import('../src/routes/oauth-mcp.js');
  const mcp = await import('../src/routes/mcp-server-v1.js');
  const { Hono: HonoCtor } = await import('hono');
  app = new HonoCtor();
  app.route('/oauth', routes.oauthPublicRoutes);
  app.route('/api/mcp/v1', mcp.mcpServerV1Routes);
  // The consent page's own request, as Ines.
  const signedIn = new HonoCtor();
  signedIn.use('*', async (c, next) => {
    c.set('user', { id: OWNER_ID, org_id: ORG_ID, email: `ines-${suffix}@example.test`, role: 'owner' } as any);
    await next();
  });
  signedIn.route('/', routes.oauthProtectedRoutes);
  app.route('/api/oauth', signedIn);

  await cleanup().catch(() => undefined);
  await withClient(async (client) => {
    await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [ORG_ID, 'Harbor Lane Studio', `harbor-${suffix.slice(0, 12)}`]);
    await client.query(
      `INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, 'Ines Ward', true), ($3, $4, 'Tomas Reed', true)`,
      [OWNER_ID, `ines-${suffix}@example.test`, GUEST_ID, `tomas-${suffix}@example.test`],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'owner', true), ($4, $2, $5, 'guest', true)`,
      [randomUUID(), ORG_ID, OWNER_ID, randomUUID(), GUEST_ID],
    );
  });
  const owner = moduleService.humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  const installation = await moduleService.installBundledModule(owner, 'contacts');
  // The App is closed to Defty and agent employees; a person's own assistant
  // reads it as that person.
  await moduleService.updateModuleInstallation(owner, 'contacts', { agent_access: 'none' });
  const created = await moduleService.createModuleRecord(owner, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: CONTACT },
    relations: {},
    expected_manifest_digest: installation.manifest_digest,
    idempotency_key: `seed-${suffix}`,
  });
  recordId = created.record!.id;

  // A client that registers without a scope, as most assistants do.
  const registered = await post('/oauth/register', {
    client_name: CLIENT_NAME,
    application_type: 'native',
    redirect_uris: [REDIRECT],
  });
  assert.equal(registered.status, 201);
  clientId = ((await registered.json()) as { client_id: string }).client_id;
});

after(async () => {
  if (url) {
    await cleanup();
    const { closeDb } = await import('../src/lib/db.js');
    await closeDb();
  }
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('a scope-less grant reads an enabled App closed to agents: search and fetch find its record', async () => {
  const agentAccess = await withClient(async (client) => (await client.query(
    `SELECT agent_access, is_enabled FROM module_installations WHERE org_id = $1`, [ORG_ID])).rows[0]);
  assert.equal(agentAccess.agent_access, 'none');
  assert.equal(agentAccess.is_enabled, true);

  const scopes = scopeLessDefault();
  assert.deepEqual(scopes, NEW_DEFAULTS);
  const token = await issueToken(scopes);
  assert.deepEqual(token.scope.split(' ').sort(), [...NEW_DEFAULTS].sort());

  const search = await callTool(token.access_token, 'search', { query: CONTACT, limit: 5 });
  assert.ok(search.ok, search.text);
  const results = JSON.parse(search.text) as Array<{ id: string; type: string }>;
  assert.ok(results.some((r) => r.type === 'module_record' && r.id === `module_record:${recordId}`), search.text);

  const fetched = await callTool(token.access_token, 'fetch', { id: `module_record:${recordId}` });
  assert.ok(fetched.ok, fetched.text);
  assert.match(fetched.text, new RegExp(CONTACT));

  const got = await callTool(token.access_token, 'module_record_get', { record_id: recordId });
  assert.ok(got.ok, got.text);
  assert.match(got.text, new RegExp(CONTACT));
});

test('the default grant cannot write App records or use App actions, and gives a guest no App record', async () => {
  const scopes = scopeLessDefault();
  for (const scope of ['write:modules', 'read:apps', 'invoke:apps', 'read:app-runs']) {
    assert.equal(scopes.includes(scope), false, scope);
  }
  const token = await issueToken(scopes);
  const before = await recordCount();
  const create = await callTool(token.access_token, 'module_record_create', {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: `Otto Vale ${suffix.slice(0, 8)}` },
    idempotency_key: `create-${suffix}`,
  });
  assert.equal(create.ok, false, create.text);
  assert.match(create.text, /write:modules/);
  assert.equal(await recordCount(), before);

  for (const [name, args] of [
    ['capability_list', {}],
    ['capability_get', { capability_id: 'com.deft.contacts' }],
    ['app_binding_invoke', { binding_id: `binding-${suffix}`, input: {} }],
    ['app_run_get', { run_id: `run-${suffix}` }],
  ] as const) {
    const refused = await callTool(token.access_token, name, args);
    assert.equal(refused.ok, false, `${name}: ${refused.text}`);
    assert.match(refused.text, /Missing MCP scope|Unknown tool/, name);
  }

  // A guest's assistant with the same default scopes gets no App record.
  const guestToken = await issueToken(scopes, GUEST_ID);
  const guestSearch = await callTool(guestToken.access_token, 'search', { query: CONTACT, limit: 5 });
  assert.doesNotMatch(guestSearch.text, new RegExp(CONTACT));
  assert.doesNotMatch(guestSearch.text, new RegExp(recordId));
  for (const [name, args] of [
    ['fetch', { id: `module_record:${recordId}` }],
    ['module_record_get', { record_id: recordId }],
    ['module_list', {}],
  ] as const) {
    const refused = await callTool(guestToken.access_token, name, args);
    assert.doesNotMatch(refused.text, new RegExp(CONTACT), name);
    if (name !== 'module_list') assert.equal(refused.ok, false, `${name}: ${refused.text}`);
  }
});

test('a disabled App is not readable through the default grant', async () => {
  const token = await issueToken(scopeLessDefault());
  const owner = moduleService.humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  await moduleService.updateModuleInstallation(owner, 'contacts', { enabled: false });
  try {
    const search = await callTool(token.access_token, 'search', { query: CONTACT, limit: 5 });
    assert.doesNotMatch(search.text, new RegExp(CONTACT));
    for (const [name, args] of [
      ['fetch', { id: `module_record:${recordId}` }],
      ['module_record_get', { record_id: recordId }],
    ] as const) {
      const refused = await callTool(token.access_token, name, args);
      assert.equal(refused.ok, false, `${name}: ${refused.text}`);
      assert.doesNotMatch(refused.text, new RegExp(CONTACT), name);
    }
  } finally {
    await moduleService.updateModuleInstallation(owner, 'contacts', { enabled: true });
  }
});

test('an existing grant keeps its scopes through refresh: no App read is added', async () => {
  // A grant made before this change carried the five old defaults.
  const token = await issueToken([...OLD_DEFAULTS]);
  const refreshed = await post('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: token.refresh_token,
  });
  assert.equal(refreshed.status, 200);
  const body = (await refreshed.json()) as { access_token: string; refresh_token: string; scope?: string };
  if (body.scope !== undefined) assert.deepEqual(body.scope.split(' ').sort(), [...OLD_DEFAULTS].sort());

  const stored = await withClient(async (client) => (await client.query(
    `SELECT g.scopes AS grant_scopes, t.scopes AS token_scopes
     FROM oauth_access_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.org_id = $1 AND t.token_hash = $2`,
    [ORG_ID, helpers.sha256(body.access_token)])).rows[0]);
  assert.ok(stored, 'refreshed access token row');
  assert.deepEqual([...stored.grant_scopes].sort(), [...OLD_DEFAULTS].sort());
  assert.deepEqual([...stored.token_scopes].sort(), [...OLD_DEFAULTS].sort());

  for (const access of [token.access_token, body.access_token]) {
    const refused = await callTool(access, 'fetch', { id: `module_record:${recordId}` });
    assert.equal(refused.ok, false, refused.text);
    assert.match(refused.text, /read:modules/);
    assert.doesNotMatch(refused.text, new RegExp(CONTACT));
    const search = await callTool(access, 'search', { query: CONTACT, limit: 5 });
    assert.doesNotMatch(search.text, new RegExp(CONTACT));
  }
});

test('authorizing with no scope still works for a client registered with the old read defaults, and adds no App read', async () => {
  const registered = await post('/oauth/register', {
    client_name: CLIENT_NAME,
    application_type: 'native',
    redirect_uris: [REDIRECT],
    scope: OLD_DEFAULTS.join(' '),
  });
  assert.equal(registered.status, 201);
  const oldClient = ((await registered.json()) as { client_id: string }).client_id;
  const authorize = (id: string, scope?: string) => post('/api/oauth/authorize', {
    response_type: 'code',
    client_id: id,
    redirect_uri: REDIRECT,
    state: 'state-1',
    code_challenge: helpers.pkceS256(`verifier-${suffix}`),
    code_challenge_method: 'S256',
    ...(scope === undefined ? {} : { scope }),
  });
  const codeScopes = (id: string) => withClient(async (client) => (await client.query(
    'SELECT scopes FROM oauth_authorization_codes WHERE client_id = $1 AND org_id = $2', [id, ORG_ID])).rows
    .map((row) => [...row.scopes].sort()));

  for (const scope of [undefined, '', 'unknown:scope']) {
    const res = await authorize(oldClient, scope);
    assert.equal(res.status, 200, `${JSON.stringify(scope)}: ${await res.clone().text()}`);
  }
  const oldCodes = await codeScopes(oldClient);
  assert.equal(oldCodes.length, 3);
  for (const scopes of oldCodes) assert.deepEqual(scopes, [...OLD_DEFAULTS].sort());

  // Asked for by name, an App read the client did not register is refused.
  const named = await authorize(oldClient, 'read:wiki read:modules');
  assert.equal(named.status, 400);
  assert.match(await named.text(), /invalid_scope/);
  assert.equal((await codeScopes(oldClient)).length, 3);

  // The scope-less client from the start gets the new defaults.
  const newDefaults = JSON.stringify([...NEW_DEFAULTS].sort());
  const before = (await codeScopes(clientId)).filter((scopes) => JSON.stringify(scopes) === newDefaults).length;
  const fresh = await authorize(clientId);
  assert.equal(fresh.status, 200, await fresh.clone().text());
  const after = (await codeScopes(clientId)).filter((scopes) => JSON.stringify(scopes) === newDefaults).length;
  assert.equal(after, before + 1);
});

nodeTest('empty or wholly unrecognised scope input falls back to the read defaults, now with App records', async () => {
  const { normalizeScopes, REMOTE_MCP_DEFAULT_READ_SCOPES } = await import('../src/lib/oauth-mcp.js');
  assert.deepEqual([...REMOTE_MCP_DEFAULT_READ_SCOPES], NEW_DEFAULTS);
  for (const input of [undefined, null, '', '   ', [], 'unknown:scope', 'admin:everything write:everything']) {
    assert.deepEqual(normalizeScopes(input as any), NEW_DEFAULTS, JSON.stringify(input));
  }
  for (const scope of ['write:modules', 'read:apps', 'invoke:apps', 'read:app-runs']) {
    assert.equal(normalizeScopes(undefined).includes(scope), false, scope);
  }
  // A recognised request is taken as asked, never padded with the defaults.
  assert.deepEqual(normalizeScopes('read:wiki unknown:scope'), ['read:wiki']);
});

/**
 * OAuth redirect URIs through the routes (release 165).
 *
 * - Registration refuses a redirect URI that is not https, or http on a
 *   loopback host, whatever its host, and one with userinfo or a fragment.
 * - A client stored before this rule (its row is written here directly) is
 *   refused at the consent preview, at Allow and at the token exchange, and
 *   no code is issued for it.
 * - Ordinary clients still get a code and exchange it: https, and http on
 *   localhost, 127.0.0.1 and [::1].
 *
 * Run (from apps/api, with DEFT_TEST_DATABASE_URL set to a disposable test
 * database): pnpm --config.enable-pre-post-scripts=false test test/oauth-redirect-uri-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

delete process.env.DEFT_PUBLIC_URL;
process.env.API_PORT = '3301';
process.env.NEXT_PUBLIC_API_URL = 'http://localhost:3301';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3012';
process.env.DEFT_OAUTH_PUBLIC_RATE_LIMIT_PER_MINUTE = '10000';

const url = safeTestDatabaseUrl();
const runId = randomUUID();
const orgId = `oauth-redirect-org-${runId}`;
const userId = `oauth-redirect-user-${runId}`;
const CLIENT_NAME = `OAuth redirect test ${runId}`;
const STORED_BAD = [
  'javascript://localhost/%0aalert(document.domain)//',
  'data://127.0.0.1/text/html,hello',
  'http://user@localhost:3999/callback',
  'https://example.test/callback#frag',
  'https://@example.test/callback',
  'http://127.1/callback',
];

let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let app: Hono;
let helpers: typeof import('../src/lib/oauth-mcp.js');

async function cleanup() {
  if (!client) return;
  await client.query(`DELETE FROM oauth_refresh_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE org_id = $1)`, [orgId]);
  await client.query('DELETE FROM oauth_access_tokens WHERE org_id = $1', [orgId]);
  await client.query('DELETE FROM oauth_grants WHERE org_id = $1', [orgId]);
  await client.query('DELETE FROM oauth_authorization_codes WHERE org_id = $1', [orgId]);
  await client.query('DELETE FROM oauth_audit_events WHERE org_id = $1 OR user_id = $2 OR client_id IN (SELECT client_id FROM oauth_clients WHERE client_name LIKE $3)', [orgId, userId, `${CLIENT_NAME}%`]);
  await client.query('DELETE FROM oauth_clients WHERE client_name LIKE $1', [`${CLIENT_NAME}%`]);
  await client.query('DELETE FROM org_members WHERE org_id = $1', [orgId]);
  await client.query('DELETE FROM users WHERE id = $1', [userId]);
  await client.query('DELETE FROM orgs WHERE id = $1', [orgId]);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); client = undefined; return; }
  await cleanup();
  await client.query('INSERT INTO orgs(id, name, slug) VALUES ($1, $2, $3)', [orgId, 'OAuth redirect test', `oauth-redirect-${runId.slice(0, 8)}`]);
  await client.query('INSERT INTO users(id, email, name, email_verified) VALUES ($1, $2, $3, true)', [userId, `${userId}@example.test`, 'Robin Example']);
  await client.query(`INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'owner', true)`, [randomUUID(), orgId, userId]);

  helpers = await import('../src/lib/oauth-mcp.js');
  const routes = await import('../src/routes/oauth-mcp.js');
  app = new Hono();
  app.route('/oauth', routes.oauthPublicRoutes);
  const signedIn = new Hono();
  signedIn.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, role: 'owner' } as any);
    await next();
  });
  signedIn.route('/', routes.oauthProtectedRoutes);
  app.route('/api/oauth', signedIn);
});

after(async () => {
  try { await cleanup(); } finally {
    await client?.end();
    const { closeDb } = await import('../src/lib/db.js');
    await closeDb?.();
  }
});

function post(path: string, body: unknown) {
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function register(redirectUri: string) {
  return post('/oauth/register', { client_name: `${CLIENT_NAME} ${redirectUri.slice(0, 40)}`, redirect_uris: [redirectUri] });
}

/** A client row as an earlier release could have stored it, before the rule. */
async function storedClient(redirectUri: string): Promise<string> {
  const clientId = `deft_dcr_${randomUUID()}`;
  await client!.query(
    `INSERT INTO oauth_clients(id, client_id, client_name, redirect_uris, metadata) VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
    [randomUUID(), clientId, `${CLIENT_NAME} stored`, [redirectUri]],
  );
  return clientId;
}

function authorizeParams(clientId: string, redirectUri: string, verifier: string) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state: 'state-123',
    code_challenge: helpers.pkceS256(verifier),
    code_challenge_method: 'S256',
  };
}

async function codesFor(clientId: string): Promise<number> {
  const result = await client!.query('SELECT count(*)::int AS n FROM oauth_authorization_codes WHERE client_id = $1', [clientId]);
  return result.rows[0].n;
}

test('registration refuses a redirect URI that is not https or loopback http, and stores nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const refused = [
    'javascript://localhost/%0aalert(document.domain)//',
    'javascript://127.0.0.1/%0aalert(1)',
    'javascript://[::1]/%0aalert(1)',
    'data://localhost/text/html,hello',
    'data://127.0.0.1/x',
    'vbscript://localhost/msgbox',
    'file://localhost/etc/passwd',
    'file://127.0.0.1/c:/windows',
    'http://example.test/callback',
    'http://localhost.example.test/callback',
    'https://user:pass@example.test/callback',
    'http://user@localhost:3999/callback',
    'http://localhost@example.test/callback',
    'https://example.test/callback#frag',
    'http://localhost:3999/callback#',
    'https://@example.test/callback',
    'https://:@example.test/callback',
    'http://127.1/callback',
    'http://2130706433/callback',
    'http://0x7f.1/callback',
    'http://%6cocalhost/callback',
    'http://[0:0:0:0:0:0:0:1]/callback',
  ];
  for (const uri of refused) {
    const res = await register(uri);
    assert.equal(res.status, 400, uri);
    const body = await res.json() as { error: string };
    assert.ok(body.error === 'invalid_redirect_uri' || body.error === 'invalid_client_metadata', `${uri}: ${body.error}`);
  }
  // One good URI does not carry a bad one through.
  const mixed = await post('/oauth/register', { client_name: `${CLIENT_NAME} mixed`, redirect_uris: ['https://example.test/callback', 'javascript://localhost/%0aalert(1)'] });
  assert.equal(mixed.status, 400);
  const stored = await client!.query('SELECT count(*)::int AS n FROM oauth_clients WHERE client_name LIKE $1', [`${CLIENT_NAME}%`]);
  assert.equal(stored.rows[0].n, 0, 'no client is stored for a refused registration');
});

test('a client stored before the rule is refused at the consent preview, at Allow and at the token exchange', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const uri of STORED_BAD) {
    const clientId = await storedClient(uri);
    const verifier = `verifier-${randomUUID()}`;
    const params = authorizeParams(clientId, uri, verifier);

    const preview = await app.request(`/api/oauth/authorize/preview?${new URLSearchParams(params)}`);
    assert.equal(preview.status, 400, `${uri}: preview`);
    assert.equal((await preview.json() as any).error, 'invalid_redirect_uri');

    const allow = await post('/api/oauth/authorize', { ...params, scope: 'read:workspace' });
    assert.equal(allow.status, 400, `${uri}: allow`);
    const allowBody = await allow.json() as Record<string, unknown>;
    assert.equal(allowBody.error, 'invalid_redirect_uri');
    assert.equal(Object.hasOwn(allowBody, 'redirect_to'), false, `${uri}: nothing to navigate to`);
    assert.equal(await codesFor(clientId), 0, `${uri}: no code is issued`);

    // A code stored for that URI (as an earlier release could have issued) is not exchanged.
    const { code } = await helpers.createAuthorizationCode({
      orgId, userId, clientId, redirectUri: uri,
      codeChallenge: helpers.pkceS256(verifier), codeChallengeMethod: 'S256',
      resource: helpers.metadataUrls().resource, scopes: ['read:workspace'],
    });
    const token = await post('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: uri, code_verifier: verifier });
    assert.equal(token.status, 400, `${uri}: token`);
    const tokenBody = await token.json() as Record<string, unknown>;
    assert.equal(Object.hasOwn(tokenBody, 'access_token'), false, `${uri}: no token`);
    const grants = await client!.query('SELECT count(*)::int AS n FROM oauth_grants WHERE client_id = $1', [clientId]);
    assert.equal(grants.rows[0].n, 0, `${uri}: no grant`);
  }
});

test('a stored client with a good and a bad URI keeps the good one working and is refused for the bad one', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const good = 'http://127.0.0.1:53682/callback';
  const bad = 'javascript://localhost/%0aalert(1)';
  const clientId = `deft_dcr_${randomUUID()}`;
  await client!.query(
    `INSERT INTO oauth_clients(id, client_id, client_name, redirect_uris, metadata) VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
    [randomUUID(), clientId, `${CLIENT_NAME} stored mixed`, [good, bad]],
  );
  const verifier = `verifier-${randomUUID()}`;
  const refused = await post('/api/oauth/authorize', { ...authorizeParams(clientId, bad, verifier), scope: 'read:workspace' });
  assert.equal(refused.status, 400);
  const allowed = await post('/api/oauth/authorize', { ...authorizeParams(clientId, good, verifier), scope: 'read:workspace' });
  assert.equal(allowed.status, 200);
  assert.ok(((await allowed.json()) as { redirect_to: string }).redirect_to.startsWith(`${good}?code=`));
});

test('ordinary clients still register, get a code on Allow and exchange it: https and loopback http', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const uri of [
    'https://example.test/oauth/callback',
    'http://localhost:3999/callback',
    'http://127.0.0.1:53682/callback',
    'http://[::1]:8080/callback',
  ]) {
    const registered = await register(uri);
    assert.equal(registered.status, 201, uri);
    const { client_id: clientId } = await registered.json() as { client_id: string };
    const verifier = `verifier-${randomUUID()}`;
    const params = authorizeParams(clientId, uri, verifier);

    const preview = await app.request(`/api/oauth/authorize/preview?${new URLSearchParams(params)}`);
    assert.equal(preview.status, 200, `${uri}: preview`);

    const allow = await post('/api/oauth/authorize', { ...params, scope: 'read:workspace' });
    assert.equal(allow.status, 200, `${uri}: allow`);
    const redirectTo = ((await allow.json()) as { redirect_to: string }).redirect_to;
    assert.ok(redirectTo.startsWith(`${uri}?`), `${uri}: ${redirectTo}`);
    const redirect = new URL(redirectTo);
    assert.equal(redirect.searchParams.get('state'), 'state-123');
    const code = redirect.searchParams.get('code');
    assert.ok(code, `${uri}: a code`);

    const token = await post('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: uri, code_verifier: verifier });
    assert.equal(token.status, 200, `${uri}: token`);
    assert.ok(((await token.json()) as { access_token?: string }).access_token, `${uri}: an access token`);
  }
});

test('an authorization code is exchanged once, also when the requests arrive together', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const uri = 'https://example.test/oauth/callback';
  const registered = await register(uri);
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json() as { client_id: string };
  const verifier = `verifier-${randomUUID()}`;
  const allow = await post('/api/oauth/authorize', { ...authorizeParams(clientId, uri, verifier), scope: 'read:workspace' });
  assert.equal(allow.status, 200);
  const code = new URL(((await allow.json()) as { redirect_to: string }).redirect_to).searchParams.get('code');
  assert.ok(code);
  const exchange = () => post('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: uri, code_verifier: verifier });

  const answers = await Promise.all(Array.from({ length: 6 }, exchange));
  const bodies = await Promise.all(answers.map((res) => res.json() as Promise<Record<string, unknown>>));
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 400, 400, 400, 400, 400], JSON.stringify(bodies));
  for (const [i, res] of answers.entries()) {
    if (res.status === 400) {
      assert.equal(bodies[i]!.error, 'invalid_grant');
      assert.equal(Object.hasOwn(bodies[i]!, 'access_token'), false);
    }
  }
  const grants = await client!.query('SELECT count(*)::int AS n FROM oauth_grants WHERE client_id = $1', [clientId]);
  assert.equal(grants.rows[0].n, 1, 'one grant for one code');

  // A later replay is refused the same way, and the first grant stays as it was.
  const later = await exchange();
  assert.equal(later.status, 400);
  assert.equal(((await later.json()) as { error: string }).error, 'invalid_grant');
  const after = await client!.query('SELECT count(*)::int AS n, count(revoked_at)::int AS revoked FROM oauth_grants WHERE client_id = $1', [clientId]);
  assert.deepEqual(after.rows[0], { n: 1, revoked: 0 });
});

test('the routes check the redirect URI exactly as sent: no space or control character is trimmed or dropped first', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const clientCount = async () => (await client!.query('SELECT count(*)::int AS n FROM oauth_clients WHERE client_name LIKE $1', [`${CLIENT_NAME}%`])).rows[0].n as number;
  const before = await clientCount();
  for (const uri of [' https://example.test/cb', 'https://example.test/cb ', 'https://example.test/cb\n', 'http://local\thost/cb', 'ht\ttps://example.test/cb']) {
    const res = await register(uri);
    assert.equal(res.status, 400, JSON.stringify(uri));
  }
  const mixed = await post('/oauth/register', { client_name: `${CLIENT_NAME} mixed spaces`, redirect_uris: ['https://example.test/cb', ' https://example.test/other'] });
  assert.equal(mixed.status, 400);
  assert.equal(await clientCount(), before, 'no client is stored');

  // A registered client asking for its URI with a space or tab added gets nothing.
  const uri = 'https://binding.example.test/cb';
  const registered = await register(uri);
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json() as { client_id: string };
  const verifier = `verifier-${randomUUID()}`;
  for (const altered of [` ${uri}`, `${uri}\t`, uri.replace('binding', 'bind\ning'), uri.replace('https', 'ht\ttps')]) {
    const params = authorizeParams(clientId, altered, verifier);
    const preview = await app.request(`/api/oauth/authorize/preview?${new URLSearchParams(params)}`);
    assert.equal(preview.status, 400, `${JSON.stringify(altered)}: preview`);
    const allow = await post('/api/oauth/authorize', { ...params, scope: 'read:workspace' });
    assert.equal(allow.status, 400, `${JSON.stringify(altered)}: allow`);
    assert.equal(Object.hasOwn(await allow.json() as object, 'redirect_to'), false);
  }
  assert.equal(await codesFor(clientId), 0, 'no code is issued');

  // A code issued for the exact URI is not exchanged against an altered one.
  const allow = await post('/api/oauth/authorize', { ...authorizeParams(clientId, uri, verifier), scope: 'read:workspace' });
  assert.equal(allow.status, 200);
  const code = new URL(((await allow.json()) as { redirect_to: string }).redirect_to).searchParams.get('code');
  const token = await post('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: ` ${uri}`, code_verifier: verifier });
  assert.equal(token.status, 400);
  const grants = await client!.query('SELECT count(*)::int AS n FROM oauth_grants WHERE client_id = $1', [clientId]);
  assert.equal(grants.rows[0].n, 0, 'no grant');
});

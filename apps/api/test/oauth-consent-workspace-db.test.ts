// The page where a person connects an AI app names the workspace the server
// will connect. A press on a page that shows another workspace or person than
// the session is refused, and nothing is granted.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb, db } from '../src/lib/db.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { pkceS256 } from '../src/lib/oauth-mcp.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { oauthProtectedRoutes, oauthPublicRoutes } from '../src/routes/oauth-mcp.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let first: Workspace, second: Workspace, ines: string, tomas: string, request: Record<string, string>;
let session: { id: string; org_id: string; role: string };
const app = new Hono();
app.route('/oauth', oauthPublicRoutes);
const signedIn = new Hono();
signedIn.use('*', async (c, next) => { c.set('user', session as any); await next(); });
signedIn.route('/', oauthProtectedRoutes);
app.route('/api/oauth', signedIn);
/** The same routes behind the real sign-in check. */
const real = new Hono();
real.use('/api/*', authMiddleware);
real.route('/api/oauth', oauthProtectedRoutes);
const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const preview = async () => (await app.request(`/api/oauth/authorize/preview?${new URLSearchParams(request)}`)).json() as Promise<any>;
const codes = async () => (await db.execute(sql`SELECT org_id, user_id FROM oauth_authorization_codes WHERE client_id = ${request.client_id}`)).rows;

before(async () => {
  if (options.skip) return;
  first = await createAgentAccessWorkspace('Harbor Lane');
  second = await createAgentAccessWorkspace('North Pier');
  ines = await first.person('Ines Ward', 'owner');
  tomas = await first.person('Tomas Reed', 'guest');
  const registered = await (await post('/oauth/register', { client_name: 'Notes helper', redirect_uris: ['https://notes.example.test/callback'] })).json() as any;
  request = { response_type: 'code', client_id: registered.client_id, redirect_uri: 'https://notes.example.test/callback', scope: 'read:tasks',
    code_challenge: pkceS256('verifier-verifier-verifier'), code_challenge_method: 'S256' };
  session = { id: ines, org_id: first.orgId, role: 'owner' };
});
after(async () => {
  if (request) {
    // Its tokens go with a grant.
    await db.execute(sql`DELETE FROM oauth_grants WHERE org_id = ${first.orgId}`);
    await db.execute(sql`DELETE FROM web_sessions WHERE org_id = ${first.orgId}`);
    await db.execute(sql`DELETE FROM oauth_authorization_codes WHERE client_id = ${request.client_id}`);
    await db.execute(sql`DELETE FROM oauth_audit_events WHERE client_id = ${request.client_id}`);
    await db.execute(sql`DELETE FROM oauth_clients WHERE client_id = ${request.client_id}`);
    await db.execute(sql`DELETE FROM org_members WHERE org_id = ${second.orgId}`);
    await second.drop();
    await first.drop();
  }
  await closeDb();
});

test('the page gets the name and logo of the workspace, the person, and whether there are others', options, async () => {
  const alone = await preview();
  assert.deepEqual(alone.workspace, { id: first.orgId, name: 'Harbor Lane', logo_url: null });
  assert.deepEqual(alone.person, { id: ines, name: 'Ines Ward', email: `${ines}@test.invalid`, role: 'owner' });
  assert.equal(alone.has_other_workspaces, false);

  // A membership that ended does not count; a live one does, and is not named.
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${second.orgId}, ${ines}, 'member', false)`);
  assert.equal((await preview()).has_other_workspaces, false);
  await db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${second.orgId} AND user_id = ${ines}`);
  await db.execute(sql`UPDATE orgs SET logo_url = 'https://cdn.example.test/harbor.png' WHERE id = ${first.orgId}`);
  const both = await preview();
  assert.equal(both.has_other_workspaces, true);
  assert.equal(both.workspace.logo_url, 'https://cdn.example.test/harbor.png');
  assert.doesNotMatch(JSON.stringify(both), /North Pier/);
});

test('a page that shows another workspace or person connects nothing', options, async () => {
  const shown = { shown_workspace_id: first.orgId, shown_user_id: ines };
  const press = (body: Record<string, unknown>) => post('/api/oauth/authorize', { ...request, ...body });
  try {
    for (const now of [{ id: ines, org_id: second.orgId, role: 'member' }, { id: tomas, org_id: first.orgId, role: 'guest' }]) {
      session = now;
      const refused = await press(shown);
      assert.equal(refused.status, 409);
      const body = await refused.json() as any;
      assert.equal(body.code, 'SESSION_CHANGED');
      assert.match(body.error, /another workspace or account/);
    }
    assert.deepEqual(await codes(), []);
  } finally {
    session = { id: ines, org_id: first.orgId, role: 'owner' };
  }
  assert.equal((await press({ shown_workspace_id: '' })).status, 400);
  assert.equal((await press(shown)).status, 200);
  assert.deepEqual(await codes(), [{ org_id: first.orgId, user_id: ines }]);
});

test('without a sign-in the page gets nothing, and names nobody', options, async () => {
  for (const headers of [{}, { Authorization: 'Bearer not-a-session' }]) {
    const answer = await real.request(`/api/oauth/authorize/preview?${new URLSearchParams(request)}`, { headers });
    assert.equal(answer.status, 401);
    assert.doesNotMatch(await answer.text(), /Harbor Lane|Ines|Notes helper/);
  }
});

test('a person removed after the page opened connects nothing', options, async () => {
  const leaving = await first.person('Noor Vale', 'member');
  const { accessToken } = await createWebSession({ id: leaving, email: `${leaving}@test.invalid`, org_id: first.orgId });
  const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  const opened = await real.request(`/api/oauth/authorize/preview?${new URLSearchParams(request)}`, { headers });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json() as any).person.role, 'member');
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${first.orgId} AND user_id = ${leaving}`);
  const pressed = await real.request('/api/oauth/authorize', { method: 'POST', headers,
    body: JSON.stringify({ ...request, shown_workspace_id: first.orgId, shown_user_id: leaving }) });
  assert.ok([401, 403].includes(pressed.status), String(pressed.status));
  assert.equal((await codes()).some((code: any) => code.user_id === leaving), false);
});

test('a page that does not say what it showed still connects the session', options, async () => {
  const before = (await codes()).length;
  assert.equal((await post('/api/oauth/authorize', request)).status, 200);
  const now = await codes();
  assert.equal(now.length, before + 1);
  assert.ok(now.every((code: any) => code.org_id === first.orgId && code.user_id === ines));
});

test('a guest connects an app with what a guest may give', options, async () => {
  session = { id: tomas, org_id: first.orgId, role: 'guest' };
  try {
    const wanted = { ...request, scope: 'read:tasks approve:actions' };
    const shown = await (await app.request(`/api/oauth/authorize/preview?${new URLSearchParams(wanted)}`)).json() as any;
    assert.deepEqual(shown.person, { id: tomas, name: 'Tomas Reed', email: `${tomas}@test.invalid`, role: 'guest' });
    const pressed = await post('/api/oauth/authorize', { ...wanted, scope: shown.scopes.join(' '), shown_workspace_id: shown.workspace.id, shown_user_id: shown.person.id });
    assert.equal(pressed.status, 200);
    const code = new URL((await pressed.json() as any).redirect_to).searchParams.get('code');
    const token = await (await post('/oauth/token', { grant_type: 'authorization_code', client_id: request.client_id, code, redirect_uri: request.redirect_uri, code_verifier: 'verifier-verifier-verifier' })).json() as any;
    const principal = await resolveMcpPrincipal(token.access_token) as any;
    assert.deepEqual([principal.org_id, principal.user_id, principal.role], [first.orgId, tomas, 'guest']);
    assert.ok(principal.scopes.includes('read:tasks') && !principal.scopes.includes('approve:actions'));
  } finally {
    session = { id: ines, org_id: first.orgId, role: 'owner' };
  }
});

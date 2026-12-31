/**
 * The permission ask:defty: only an app that named it when it registered can
 * get it, only from a current member while the switch is on, and turning the
 * switch off ends no connection.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/connected-writing-consent-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { authorizationScopeSelection, personalScopesForRole, pkceS256, REMOTE_MCP_DEFAULT_READ_SCOPES } from '../src/lib/oauth-mcp.js';
import { createWritingWorkspace, untilItWaits } from './fixtures/connected-writing-workspace.js';
import { madeUpProvider } from './fixtures/made-up-ai-provider.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const CALLBACK = 'https://letters.example/callback', VERIFIER = 'verifier-verifier-verifier';
const OFF = /^Writing for connected apps is off in this workspace\. An owner or admin can turn it on in Settings > AI configuration\.$/;
const NOT_HERE = /^This is not available to you here\.$/;

let app: any, house: Awaited<ReturnType<typeof createWritingWorkspace>>, provider: Awaited<ReturnType<typeof madeUpProvider>>;
let member: string, guest: string, named: string, unnamed: string, broad: string;
const clients: string[] = [];

const json = async (path: string, init: RequestInit = {}) => { const res = await app.request(path, init); return { status: res.status as number, body: await res.json() as any }; };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => json(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function register(scope?: string) {
  const { body } = await post('/oauth/register', { client_name: 'Letters', redirect_uris: [CALLBACK], ...(scope ? { scope } : {}) });
  clients.push(body.client_id);
  return body.client_id as string;
}
const link = (client: string, scope?: string) => ({ response_type: 'code', client_id: client, redirect_uri: CALLBACK, code_challenge: pkceS256(VERIFIER), code_challenge_method: 'S256', ...(scope ? { scope } : {}) });
const signedIn = async (who: string) => ({ Authorization: `Bearer ${await house.session(who)}` });
const preview = async (who: string, client: string, scope?: string) => (await json(`/api/oauth/authorize/preview?${new URLSearchParams(link(client, scope))}`, { headers: await signedIn(who) })).body;
const approve = async (who: string, client: string, scope?: string, session?: Record<string, string>) => post('/api/oauth/authorize', link(client, scope), session ?? await signedIn(who));
const codeOf = (said: { body: any }) => new URL(said.body.redirect_to).searchParams.get('code')!;
const exchange = (client: string, code: string) => post('/oauth/token', { grant_type: 'authorization_code', client_id: client, code, redirect_uri: CALLBACK, code_verifier: VERIFIER });
const refresh = (client: string, token: string) => post('/oauth/token', { grant_type: 'refresh_token', client_id: client, refresh_token: token });

before(async () => {
  if (skip) return;
  ({ app } = await import('../src/index.js') as any);
  provider = await madeUpProvider('openai');
  house = await createWritingWorkspace(app, 'Harbor Lane');
  member = await house.person('Tomas Reed', 'member');
  guest = await house.person('Noor Vale', 'guest');
  named = await register('ask:defty offline_access');
  unnamed = await register();
  broad = await register('read:workspace ask:defty offline_access');
  await house.configure({ keys: { openai: 'workspace-key' }, reason: { provider: 'openai', model: 'made-up-model', baseUrl: provider.baseUrl } });
});
beforeEach(async () => {
  if (skip) return;
  await house.turn(true);
  await house.run(sql`UPDATE org_members SET role = 'member' WHERE user_id = ${member}`);
});
after(async () => {
  delete process.env.DEFT_HOSTED;
  if (!skip) {
    await house.drop();
    for (const client of clients) for (const table of ['oauth_audit_events', 'oauth_clients']) await house.run(sql`DELETE FROM ${sql.raw(table)} WHERE client_id = ${client}`);
    await provider.close();
  }
  await closeDb();
});

test('it is in the list of the authorization server only, and in no default', { skip }, async () => {
  assert.ok((await json('/.well-known/oauth-authorization-server')).body.scopes_supported.includes('ask:defty'));
  for (const path of ['', '/api/mcp/v1', '/api/mcp/hermes/v1']) assert.ok(!(await json(`/.well-known/oauth-protected-resource${path}`)).body.scopes_supported.includes('ask:defty'));
  assert.ok(!(REMOTE_MCP_DEFAULT_READ_SCOPES as readonly string[]).includes('ask:defty'));
  const headers = await signedIn(member);
  assert.ok(!(await json('/api/oauth/readiness', { headers })).body.scopes.includes('ask:defty'));
  assert.ok(!(await json('/api/mcp-access/tokens', { headers })).body.allowed_scopes.includes('ask:defty'));
  assert.equal((await post('/api/mcp-access/tokens', { name: 'By hand', scopes: ['ask:defty'] }, headers)).status, 400);
  assert.deepEqual(personalScopesForRole(['read:tasks', 'ask:defty'], 'guest'), ['read:tasks']);
  assert.deepEqual(personalScopesForRole(['read:tasks', 'ask:defty'], undefined), ['read:tasks']);
  assert.deepEqual(personalScopesForRole(['ask:defty'], 'member'), ['ask:defty']);
});

test('on a hosted install no public answer names it', { skip }, async () => {
  process.env.DEFT_HOSTED = 'true';
  try {
    const { scopes_supported: listed } = (await json('/.well-known/oauth-authorization-server')).body;
    assert.ok(!listed.includes('ask:defty') && listed.includes('read:tasks') && listed.includes('offline_access'));
    for (const [scope, told] of [['ask:defty offline_access', 'offline_access'], ['ask:defty', undefined]] as const) {
      const { status, body } = await post('/oauth/register', { client_name: 'Letters', redirect_uris: [CALLBACK], scope });
      clients.push(body.client_id);
      assert.deepEqual([status, body.scope], [201, told]);
    }
  } finally {
    delete process.env.DEFT_HOSTED;
  }
});

test('an app that registered without naming it neither sees nor gets it, also when its link asks for it', { skip }, async () => {
  for (const scope of [undefined, 'read:tasks ask:defty', 'ask:defty', 'ask:defty offline_access']) {
    const shown = await preview(member, unnamed, scope);
    assert.ok(!shown.scopes.includes('ask:defty') && !shown.available_scopes.includes('ask:defty'), scope);
    assert.ok(shown.available_scopes.includes('write:tasks'), 'the rest is offered as before');
    assert.equal(shown.cannot_give, undefined);
  }
  for (const scope of ['read:tasks ask:defty', 'ask:defty']) {
    const said = await approve(member, unnamed, scope);
    assert.deepEqual([said.status, said.body.error], [400, 'invalid_scope'], scope);
  }
  // Registered with a list that does not name it.
  const selection = authorizationScopeSelection('read:tasks ask:defty', { scope: 'read:tasks' });
  assert.deepEqual([selection.scopes, selection.availableScopes], [['read:tasks'], ['read:tasks']]);
  assert.deepEqual((await house.run(sql`SELECT 1 FROM oauth_authorization_codes WHERE client_id = ${unnamed}`)).rows, []);
});

test('an app that named it gets it from a member, and turning the switch off and on again ends no connection', { skip }, async () => {
  const shown = await preview(member, named, 'ask:defty offline_access');
  assert.deepEqual([shown.scopes, shown.available_scopes, shown.cannot_give], [['ask:defty', 'offline_access'], ['ask:defty', 'offline_access'], undefined]);
  const tokens = (await exchange(named, codeOf(await approve(member, named, 'ask:defty offline_access')))).body;
  assert.equal(tokens.scope, 'ask:defty offline_access');
  const told = (await house.call((await house.connect(member, ['read:workspace'])).token, 'platform_context')).body.defty_writing;
  const ask = (token: string) => house.call(token, 'defty_write', { request: randomUUID(), to: told.to, wish: 'Say yes', text: 'Can we meet?' });
  assert.deepEqual((await ask(tokens.access_token)).body, { text: 'Friday suits me.' });

  await house.turn(false);
  assert.equal((await ask(tokens.access_token)).code, 'OFF');
  const later = (await refresh(named, tokens.refresh_token)).body;
  assert.equal(later.scope, 'ask:defty offline_access');
  assert.equal((await ask(later.access_token)).code, 'OFF');
  await house.turn(true);
  assert.deepEqual((await ask(later.access_token)).body, { text: 'Friday suits me.' });
  const grants = (await json('/api/oauth/grants', { headers: await signedIn(member) })).body.grants;
  assert.ok(grants.some((grant: any) => grant.client_id === named && grant.scopes.includes('ask:defty')));
});

test('when it cannot be given, the page says why if it was all the app asked for, and is without it otherwise', { skip }, async () => {
  const cases = [
    ['off', () => house.turn(false), member, OFF], ['no row', () => house.run(sql`DELETE FROM workspace_connected_writing WHERE org_id = ${house.orgId}`), member, OFF],
    ['guest', async () => undefined, guest, NOT_HERE], ['guest, and off', () => house.turn(false), guest, NOT_HERE],
    ['hosted', async () => { process.env.DEFT_HOSTED = 'true'; }, member, NOT_HERE],
  ] as const;
  for (const [name, set, who, words] of cases) {
    await house.turn(true);
    await set();
    try {
      const alone = await preview(who, named, 'ask:defty offline_access');
      assert.match(alone.cannot_give, words, name);
      assert.deepEqual([alone.scopes, alone.available_scopes], [['offline_access'], ['offline_access']], name);
      const refused = await approve(who, named, 'ask:defty offline_access');
      assert.deepEqual([refused.status, refused.body.error], [400, 'invalid_scope'], name);
      assert.match(refused.body.error_description, words, name);

      // With something else, the app gets that: an old page included.
      const among = await preview(who, broad, 'read:workspace ask:defty offline_access');
      assert.deepEqual([among.available_scopes, among.cannot_give], [['read:workspace', 'offline_access'], undefined], name);
      const given = await exchange(broad, codeOf(await approve(who, broad, 'read:workspace ask:defty offline_access')));
      assert.equal(given.body.scope, 'read:workspace offline_access', name);
    } finally {
      delete process.env.DEFT_HOSTED;
    }
  }
});

test('a member who becomes a guest in between gives nothing', { skip }, async () => {
  // Between the approval and the exchange of its code.
  const code = codeOf(await approve(member, named, 'ask:defty'));
  await house.run(sql`UPDATE org_members SET role = 'guest' WHERE user_id = ${member}`);
  assert.equal((await exchange(named, code)).body.error, 'invalid_scope');
  // While the approval waits for the change of the role.
  await house.run(sql`UPDATE org_members SET role = 'member' WHERE user_id = ${member}`);
  const change = new pg.Client({ connectionString: url! });
  await change.connect();
  // Signing in waits for the same row, so that comes first.
  const session = await signedIn(member);
  try {
    await change.query('BEGIN');
    await change.query(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [member]);
    const approving = approve(member, named, 'ask:defty', session);
    await untilItWaits(house.run, 'from "org_members"');
    await change.query('COMMIT');
    const said = await approving;
    assert.deepEqual([said.status, said.body.error], [400, 'invalid_scope']);
  } finally {
    await change.end();
  }
  // A connection from before gives no use of it, and its renewal is refused.
  await house.run(sql`UPDATE org_members SET role = 'member' WHERE user_id = ${member}`);
  const tokens = (await exchange(named, codeOf(await approve(member, named, 'ask:defty')))).body;
  await house.run(sql`UPDATE org_members SET role = 'guest' WHERE user_id = ${member}`);
  assert.equal((await house.call(tokens.access_token, 'defty_write', {})).code, 'insufficient_scope');
  // The word that makes an app ask the person to connect again.
  assert.equal((await refresh(named, tokens.refresh_token)).body.error, 'invalid_grant');
});

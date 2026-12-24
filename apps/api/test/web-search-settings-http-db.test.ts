/**
 * Settings of Defty's web search: off until an owner or admin saves a key that
 * works, the key never comes back, and off or deleted counts at once.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/web-search-settings-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { decrypt } from '../src/lib/encryption.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';
import { openWebSearch, webSearchDeps } from '../src/lib/web-search.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), removed = randomUUID(), outsider = randomUUID(), agent = randomUUID();
const agentKey = `deft_agent_${randomUUID()}`;
const personalToken = `deft_oat_${randomUUID()}`;
const tokens = new Map<string, string>();
const KEY = 'tvly-made-up-key-1';

let client: pg.Client;
let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
let sent: Array<{ url: string; init: RequestInit }> = [];
let tavily: () => Response | Promise<Response> = () => Response.json({ results: [] });
const realDeps = { ...webSearchDeps };

const call = async (method: string, path: string, as: string | null, body?: unknown) => {
  const res = await app.request(`/api/web-search${path}`, {
    method, headers: { ...(as ? { Authorization: `Bearer ${tokens.get(as) ?? as}` } : {}), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
};
const stored = async (id = org) => (await client.query('SELECT * FROM workspace_web_search WHERE org_id = $1', [id])).rows[0];
const audit = async () => (await client.query('SELECT actor_id, action, before_state, after_state, metadata FROM audit_log WHERE org_id = $1 ORDER BY created_at, id', [org])).rows;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  ({ app } = await import('../src/index.js') as any);
  webSearchDeps.fetch = async (input, init) => { sent.push({ url: String(input), init: init! }); return tavily(); };
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acorn', $1), ($2, 'Birch', $2)`, [org, otherOrg]);
  for (const [id, where, role] of [[owner, org, 'owner'], [admin, org, 'admin'], [member, org, 'member'], [guest, org, 'guest'], [removed, org, 'admin'], [outsider, otherOrg, 'owner']] as const) {
    await client.query('INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, $3, true)', [id, `${id}@test.local`, `Person ${role}`]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), where, id, role]);
    tokens.set(id, (await createWebSession({ id, email: `${id}@test.local`, org_id: where })).accessToken);
  }
  await client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [removed]);
  await client.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Robin', 'agent', true)`, [agent, `${agent}@test.local`]);
  await client.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), org, agent]);
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by, mcp_token_hash) VALUES ($1, $2, $3, 'Robin', $1, 'custom', 'x', $4, $5)`,
    [randomUUID(), org, agent, owner, createHash('sha256').update(agentKey).digest('hex')]);
  // The owner's own AI, connected to Deft.
  const grant = randomUUID();
  await client.query(`INSERT INTO oauth_grants (id, org_id, user_id, client_id, app_name, connector_profile, scopes) VALUES ($1, $2, $3, 'web-search-test', 'My AI', 'workspace_helper', ARRAY['read:workspace'])`, [grant, org, owner]);
  await client.query(`INSERT INTO oauth_access_tokens (id, token_hash, grant_id, org_id, user_id, client_id, resource, scopes, expires_at)
    VALUES ($1, $2, $3, $4, $5, 'web-search-test', $6, ARRAY['read:workspace'], now() + interval '1 hour')`,
  [randomUUID(), createHash('sha256').update(personalToken).digest('hex'), grant, org, owner, mcpResourceUrl()]);
});

beforeEach(async () => {
  if (skip) return;
  sent = [];
  tavily = () => Response.json({ results: [] });
  await client.query('DELETE FROM workspace_web_search WHERE org_id = ANY($1)', [[org, otherOrg]]);
  await client.query('DELETE FROM audit_log WHERE org_id = $1', [org]);
});

after(async () => {
  Object.assign(webSearchDeps, realDeps);
  if (!skip) {
    const orgs = [[org, otherOrg]];
    for (const table of ['workspace_web_search', 'audit_log', 'oauth_access_tokens', 'oauth_grants', 'agent_employees', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, orgs);
    await client.query('DELETE FROM web_sessions WHERE user_id = ANY($1)', [[owner, admin, member, guest, removed, outsider]]).catch(() => undefined);
    await client.query('DELETE FROM orgs WHERE id = ANY($1)', orgs);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [[owner, admin, member, guest, removed, outsider, agent]]);
    await client.end();
  }
  await closeDb();
});

test('it is off at first, and an owner or an admin turns it on with a key that works', { skip }, async () => {
  assert.deepEqual((await call('GET', '', owner)).body, { enabled: false, has_key: false, searches_today: 0, searches_per_day: 100 });
  assert.equal(await openWebSearch(org, member), null);
  for (const person of [owner, admin]) {
    const saved = await call('PUT', '/key', person, { api_key: `  ${KEY} ` });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { enabled: true, has_key: true, searches_today: 0, searches_per_day: 100 });
  }
  assert.equal(sent.length, 2, 'each key is tried once');
  assert.equal(sent[0]!.url, 'https://api.tavily.com/search');
  assert.equal((sent[0]!.init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
  assert.equal(sent[0]!.init.redirect, 'error');
  assert.deepEqual(JSON.parse(String(sent[0]!.init.body)), {
    query: 'weather', max_results: 5, search_depth: 'basic', include_answer: false, include_raw_content: false, include_images: false,
  });
  const row = await stored();
  assert.ok(!JSON.stringify(row).includes(KEY), 'the key is encrypted');
  assert.equal(decrypt(row.api_key_encrypted), KEY);
  assert.ok(!JSON.stringify((await call('GET', '', owner)).body).includes('tvly'));
  const entries = await audit();
  assert.deepEqual(entries.map((entry) => [entry.actor_id, entry.action]), [[owner, 'web_search.key_saved'], [admin, 'web_search.key_saved']]);
  assert.ok(!JSON.stringify(entries).includes('tvly'));
});

test('a key that Tavily refuses, that is used up or that cannot be checked is not saved', { skip }, async () => {
  for (const [answer, status, code] of [
    [() => new Response('{}', { status: 401 }), 400, 'KEY_REFUSED'],
    [() => new Response('{}', { status: 432 }), 400, 'KEY_USED_UP'],
    [() => new Response('{}', { status: 500 }), 502, 'KEY_NOT_CHECKED'],
    [() => { throw new Error(`no route, key ${KEY}`); }, 502, 'KEY_NOT_CHECKED'],
    [() => new Response('<html>', { status: 200 }), 502, 'KEY_NOT_CHECKED'],
    [() => new Response(JSON.stringify({ results: [], x: 'y'.repeat(600_000) })), 502, 'KEY_NOT_CHECKED'],
  ] as const) {
    tavily = answer as () => Response;
    const res = await call('PUT', '/key', owner, { api_key: KEY });
    assert.deepEqual([res.status, res.body.code], [status, code]);
    assert.ok(!JSON.stringify(res.body).includes(KEY));
    assert.equal(await stored(), undefined);
  }
  sent = [];
  for (const body of [{}, { api_key: '' }, { api_key: 'two words' }, { api_key: 'x'.repeat(301) }, { api_key: KEY, enabled: true }, null]) {
    assert.equal((await call('PUT', '/key', owner, body)).body.code, 'VALIDATION_ERROR');
  }
  assert.equal(sent.length, 0);
  // A key that no longer works does not replace one that does.
  tavily = () => Response.json({ results: [] });
  await call('PUT', '/key', owner, { api_key: KEY });
  tavily = () => new Response('{}', { status: 401 });
  await call('PUT', '/key', owner, { api_key: 'tvly-other' });
  assert.equal(decrypt((await stored()).api_key_encrypted), KEY);
});

test('off works at once, also in an answer that already began; on again uses the key it has', { skip }, async () => {
  assert.deepEqual((await call('PATCH', '', owner, { enabled: true })).body.code, 'KEY_REQUIRED');
  await call('PUT', '/key', owner, { api_key: KEY });
  const answer = await openWebSearch(org, member);
  assert.ok(answer);
  assert.equal((await call('PATCH', '', admin, { enabled: false })).body.enabled, false);
  sent = [];
  assert.equal((await answer.search({ query: 'tax rules' })).result.code, 'WEB_SEARCH_OFF');
  assert.equal(sent.length, 0);
  assert.deepEqual(answer.words, [], 'nothing was sent');
  assert.equal(await openWebSearch(org, member), null);
  await call('PATCH', '', admin, { enabled: false });
  assert.deepEqual((await call('PATCH', '', admin, { enabled: true })).body, { enabled: true, has_key: true, searches_today: 0, searches_per_day: 100 });
  assert.equal((await answer.search({ query: 'tax rules' })).failed, false);
  assert.deepEqual((await call('DELETE', '/key', owner)).body, { enabled: false, has_key: false, searches_today: 1, searches_per_day: 100 });
  assert.equal((await stored()).api_key_encrypted, null);
  assert.equal((await call('PATCH', '', owner, { enabled: true })).status, 409);
  await call('DELETE', '/key', owner);
  assert.deepEqual((await audit()).map((entry) => entry.action), ['web_search.key_saved', 'web_search.turned_off', 'web_search.turned_on', 'web_search.key_deleted']);
});

test('a key deleted while it is being turned on: it stays off, and says that a key is needed', { skip }, async () => {
  await call('PUT', '/key', owner, { api_key: KEY });
  await call('PATCH', '', owner, { enabled: false });
  const other = new pg.Client({ connectionString: url! });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query('UPDATE workspace_web_search SET enabled = false, api_key_encrypted = NULL WHERE org_id = $1', [org]);
    const turningOn = call('PATCH', '', admin, { enabled: true });
    for (;;) {
      const { rows } = await client.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%update "workspace_web_search"%'`);
      if (rows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await other.query('COMMIT');
    const answer = await turningOn;
    assert.deepEqual([answer.status, answer.body.code], [409, 'KEY_REQUIRED']);
  } finally {
    await other.end();
  }
  assert.equal((await stored()).enabled, false);
  assert.ok(!(await audit()).some((entry) => entry.action === 'web_search.turned_on'));
  await call('PUT', '/key', owner, { api_key: KEY });
  assert.equal((await call('PATCH', '', owner, { enabled: true })).status, 200, 'on already');
});

test('only an owner or admin of the workspace reads or changes it', { skip }, async () => {
  await call('PUT', '/key', owner, { api_key: KEY });
  sent = [];
  for (const [who, status] of [[member, 403], [guest, 403], [removed, 401], [agentKey, 401], [personalToken, 401], [null, 401]] as const) {
    for (const [method, path, body] of [['GET', '', undefined], ['PUT', '/key', { api_key: 'tvly-x' }], ['PATCH', '', { enabled: false }], ['DELETE', '/key', undefined]] as const) {
      const res = await call(method, path, who, body);
      assert.ok(res.status === status || (who === removed && res.status === 403), `${method} ${path} as ${who}: ${res.status}`);
      assert.ok(res.body.error && res.body.code);
    }
  }
  assert.equal(sent.length, 0, 'nobody else has a key tried');
  assert.equal((await call('GET', '', outsider)).body.has_key, false, 'another workspace sees its own');
  await call('DELETE', '/key', outsider);
  await call('PATCH', '', outsider, { enabled: false });
  assert.equal((await stored()).enabled, true);
});

test('someone who stops being an admin while their key is checked saves nothing', { skip }, async () => {
  tavily = async () => { await client.query(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [admin]); return Response.json({ results: [] }); };
  try {
    assert.equal((await call('PUT', '/key', admin, { api_key: KEY })).status, 403);
    assert.equal(await stored(), undefined);
  } finally {
    await client.query(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [admin]);
  }
});

test('100 searches a day in the workspace’s time zone, however many arrive together', { skip }, async () => {
  await call('PUT', '/key', owner, { api_key: KEY });
  const zoneDay = async () => (await client.query(`SELECT to_char(now() AT TIME ZONE 'Pacific/Kiritimati', 'YYYY-MM-DD') AS day`)).rows[0].day as string;
  await client.query(`UPDATE orgs SET timezone = 'Pacific/Kiritimati' WHERE id = $1`, [org]);
  await client.query('UPDATE workspace_web_search SET used_on = $2, used_count = 97 WHERE org_id = $1', [org, await zoneDay()]);
  assert.equal((await call('GET', '', owner)).body.searches_today, 97);
  sent = [];
  const answers = await Promise.all(Array.from({ length: 8 }, async () => (await openWebSearch(org, member))!.search({ query: 'tax rules' })));
  assert.equal(answers.filter((answer) => !answer.failed).length, 3);
  assert.deepEqual([...new Set(answers.filter((answer) => answer.failed).map((answer) => answer.result.code))], ['WEB_SEARCH_DAILY_LIMIT']);
  assert.equal(sent.length, 3);
  assert.equal((await stored()).used_count, 100);
  await client.query(`UPDATE workspace_web_search SET used_on = used_on - 1 WHERE org_id = $1`, [org]);
  assert.equal((await call('GET', '', owner)).body.searches_today, 0);
  assert.equal((await (await openWebSearch(org, member))!.search({ query: 'tax rules' })).failed, false, 'the next day starts again');
  assert.equal((await stored()).used_count, 1);
});

/**
 * The switch for connected writing: off until an owner or admin turns it on
 * with a provider of the workspace's own, one audit entry for a true change,
 * what it was used for, and nothing of it on hosted Deft.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/connected-writing-settings-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { createWritingWorkspace, untilItWaits } from './fixtures/connected-writing-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const NONE = { enabled: false, questions_30_days: 0, tokens_30_days: 0, per_person_a_day: 40, per_workspace_a_day: 200 };
const OPENAI = { keys: { openai: 'workspace-key' } };

let app: any, house: Awaited<ReturnType<typeof createWritingWorkspace>>, other: typeof house;
let owner: string, admin: string, member: string, guest: string, removed: string, outsider: string;

/** `as` is a person, or a token as it is. */
async function call(method: 'GET' | 'PATCH', as: string | null, body?: unknown, at = house) {
  const res = await app.request('/api/connected-writing', {
    method, headers: { ...(as ? { Authorization: `Bearer ${as.startsWith('deft_') || as.includes('.') ? as : await at.session(as)}` } : {}), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as any };
}
const audit = async () => (await house.run(sql`SELECT actor_id, action FROM audit_log WHERE org_id = ${house.orgId} AND action LIKE 'connected_writing.%' ORDER BY created_at, id`)).rows as any[];

before(async () => {
  if (skip) return;
  ({ app } = await import('../src/index.js') as any);
  house = await createWritingWorkspace(app, 'Harbor Lane');
  other = await createWritingWorkspace(app, 'North Pier');
  owner = await house.person('Ines Ward', 'owner');
  admin = await house.person('Mara Lind', 'admin');
  member = await house.person('Tomas Reed', 'member');
  guest = await house.person('Noor Vale', 'guest');
  removed = await house.person('Lea Brandt', 'admin');
  outsider = await other.person('Sven Holt', 'owner');
});
beforeEach(async () => {
  if (skip) return;
  await house.run(sql`DELETE FROM workspace_connected_writing WHERE org_id = ${house.orgId}`);
  await house.run(sql`DELETE FROM audit_log WHERE org_id = ${house.orgId}`);
  await house.configure(OPENAI);
});
after(async () => {
  delete process.env.DEFT_HOSTED;
  if (!skip) { await other.drop(); await house.drop(); }
  await closeDb();
});

test('it is off at first, an owner or admin turns it on and off, and only a true change is in the audit log', { skip }, async () => {
  assert.deepEqual(await call('GET', owner), { status: 200, body: NONE });
  assert.deepEqual((await call('PATCH', owner, { enabled: false })).body, NONE);
  for (const [who, enabled] of [[owner, true], [admin, true], [admin, false], [owner, false], [admin, true]] as const) {
    assert.deepEqual(await call('PATCH', who, { enabled }), { status: 200, body: { ...NONE, enabled } });
  }
  assert.deepEqual(await audit(), [
    { actor_id: owner, action: 'connected_writing.turned_on' }, { actor_id: admin, action: 'connected_writing.turned_off' }, { actor_id: admin, action: 'connected_writing.turned_on' },
  ]);
  for (const body of [{}, { enabled: 'yes' }, { enabled: false, more: 1 }, null]) assert.deepEqual([(await call('PATCH', owner, body)).body.code], ['VALIDATION_ERROR']);
  assert.equal((await call('GET', outsider, undefined, other)).body.enabled, false, 'another workspace has its own');
});

test('without a provider of its own it stays off, and says what to do', { skip }, async () => {
  const refused = async () => { const { status, body } = await call('PATCH', owner, { enabled: true }); assert.deepEqual([status, body.code], [409, 'NO_PROVIDER']); return body.error as string; };
  const before = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://127.0.0.1:11434';
  try {
    // The key of the server in ANTHROPIC_API_KEY and its Ollama do not count.
    for (const config of [{}, { reason: { provider: 'anthropic' as const, model: 'claude-sonnet-5-5' } }, { reason: { provider: 'ollama' as const, model: 'llama3.1' } }]) {
      await house.configure(config);
      assert.match(await refused(), /Add its key or its Ollama address under Providers/);
    }
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-of-the-server: 1';
    await house.configure({});
    assert.match(await refused(), /Add its key or its Ollama address under Providers/, 'a key is what is missing first');
    await house.configure({ keys: { anthropic: 'workspace-key' }, reason: { provider: 'anthropic', model: 'claude-sonnet-5-5' } });
    assert.match(await refused(), /ANTHROPIC_CUSTOM_HEADERS.*Choose another provider/);
    delete process.env.ANTHROPIC_CUSTOM_HEADERS;
    assert.equal((await call('PATCH', owner, { enabled: true })).status, 200);
    // Off works whatever the provider is.
    await house.configure({});
    assert.equal((await call('PATCH', owner, { enabled: false })).body.enabled, false);
    await house.configure({ ollama_url: 'http://10.0.0.7:11434', reason: { provider: 'ollama', model: 'llama3.1' } });
    assert.equal((await call('PATCH', owner, { enabled: true })).status, 200);
  } finally {
    delete process.env.ANTHROPIC_CUSTOM_HEADERS;
    if (before === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = before;
  }
});

test('only an owner or admin of the workspace reads or changes it', { skip }, async () => {
  await house.turn(true);
  const key = (await house.connect(owner)).token;
  const left = await house.session(removed);
  await house.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${removed}`);
  for (const [who, status] of [[member, 403], [guest, 403], [key, 401], [null, 401]] as const) {
    for (const [method, body] of [['GET', undefined], ['PATCH', { enabled: false }]] as const) {
      const said = await call(method, who, body);
      assert.equal(said.status, status, `${method} as ${who}`);
      assert.ok(said.body.error && said.body.code);
    }
  }
  const gone = await app.request('/api/connected-writing', { headers: { Authorization: `Bearer ${left}` } });
  assert.ok([401, 403].includes(gone.status));
  assert.equal((await call('GET', owner)).body.enabled, true);
  assert.deepEqual(await audit(), []);
});

test('someone who stops being an admin while it is changed changes nothing', { skip }, async () => {
  const change = new pg.Client({ connectionString: url! });
  await change.connect();
  // Signing in waits for the same row, so that comes first.
  const session = await house.session(admin);
  try {
    await change.query('BEGIN');
    await change.query(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [admin]);
    const turning = call('PATCH', session, { enabled: true });
    await untilItWaits(house.run, 'for share');
    await change.query('COMMIT');
    assert.equal((await turning).status, 403);
    assert.equal((await call('GET', owner)).body.enabled, false);
  } finally {
    await change.end();
    await house.run(sql`UPDATE org_members SET role = 'admin' WHERE user_id = ${admin}`);
  }
});

test('it says how many questions there were in 30 days, and their tokens', { skip }, async () => {
  const row = (days: number, tokensIn: number | null, tokensOut: number | null, at = house) => house.run(sql`INSERT INTO connected_writing_questions (org_id, id, user_id, client_id, asked_at, run_until, ended_at, outcome, tokens_in, tokens_out)
    VALUES (${at.orgId}, gen_random_uuid(), ${owner}, 'x', now() - ${days} * interval '1 day', now(), now(), 'written', ${tokensIn}, ${tokensOut})`);
  await row(0, 2_000_000_000, 2_000_000_000);
  await row(29, 100, null);
  await row(12, null, null);
  await row(31, 5_000, 5_000);
  await row(1, 7, 7, other);
  assert.deepEqual((await call('GET', admin)).body, { ...NONE, questions_30_days: 3, tokens_30_days: 4_000_000_100 });
});

test('on hosted Deft both answer 404, for everybody', { skip }, async () => {
  const sessions = await Promise.all([owner, member, guest].map((who) => house.session(who)));
  // A hosted owner had set up two-step verification before they signed in.
  await house.run(sql`INSERT INTO user_two_step (user_id, secret_encrypted, confirmed_at) VALUES (${owner}, 'made up', now() - interval '1 hour')`);
  process.env.DEFT_HOSTED = 'true';
  try {
    for (const who of sessions) for (const [method, body] of [['GET', undefined], ['PATCH', { enabled: true }]] as const) {
      assert.deepEqual(await call(method, who, body), { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
    }
  } finally {
    delete process.env.DEFT_HOSTED;
    await house.run(sql`DELETE FROM user_two_step WHERE user_id = ${owner}`);
  }
  assert.equal((await call('GET', owner)).body.enabled, false);
});

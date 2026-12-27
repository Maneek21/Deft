/**
 * Fix #7 — webhook HMAC-SHA256 auth.
 *
 * Run: cd apps/api && pnpm exec tsx --env-file=../../.env --test test/agent-webhook-hmac.test.ts
 *
 * Exercises the signature rule:
 *  - A new webhook returns only `hmac_key` (no raw secret) and refuses a
 *    raw secret sent without a signature, in either header.
 *  - A webhook made before release 158 keeps its legacy raw secret (simulated
 *    by storing a known secret's hash, as creation used to).
 *  - Dispatch with valid HMAC signature → 200 (auth_method=hmac).
 *  - Dispatch with INVALID signature → 401.
 *  - Dispatch with TAMPERED body (signed for original) → 401.
 *  - Dispatch with legacy raw secret still works (auth_method=legacy +
 *    deprecation warning logged).
 *  - Dispatch with neither header → 401.
 *  - Pre-existing webhook (NULL hmac_key_encrypted) still authenticates
 *    via legacy header.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, scryptSync } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  db, agentWebhooks, agentEmployees, orgs, users, orgMembers,
} from '@deft/db';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { Hono } from 'hono';

let testOrgId: string;
let testUserId: string;
let testEmployeeId: string;

const authedApp = new Hono();
authedApp.use('*', async (c, next) => {
  c.set('user', { id: testUserId, org_id: testOrgId, email: 'hmac-t@t.local', role: 'admin' });
  await next();
});
authedApp.route('/api/agent-webhooks', agentWebhookRoutes);

const publicApp = new Hono();
publicApp.route('/api/agent-webhooks', publicAgentWebhookRoutes);

before(async () => {
  const existingOrg = await db.query.orgs.findFirst();
  testOrgId = existingOrg?.id ?? crypto.randomUUID();
  if (!existingOrg) await db.insert(orgs).values({ id: testOrgId, name: 'hmac', slug: 'hmac' });

  const existingUser = await db.query.users.findFirst();
  testUserId = existingUser?.id ?? crypto.randomUUID();
  if (!existingUser) await db.insert(users).values({ id: testUserId, email: `hmac-${Date.now()}@t.local`, name: 'hmac' });

  const mem = await db.query.orgMembers.findFirst({
    where: (m, { and, eq }) => and(eq(m.user_id, testUserId), eq(m.org_id, testOrgId)),
  });
  if (!mem) {
    await db.insert(orgMembers).values({ id: crypto.randomUUID(), org_id: testOrgId, user_id: testUserId, role: 'admin' });
  }

  testEmployeeId = crypto.randomUUID();
  // The agent's own member-level account, as a real agent has (an agent
  // that is or was an admin is the owner's alone: lib/agent-management.ts).
  const agentUserId = crypto.randomUUID();
  await db.insert(users).values({ id: agentUserId, email: `${agentUserId}@agents.test`, name: 'Fixture agent', kind: 'agent', is_agent: true });
  await db.insert(orgMembers).values({ id: crypto.randomUUID(), org_id: testOrgId, user_id: agentUserId, role: 'member' });
  await db.insert(agentEmployees).values({
    id: testEmployeeId, org_id: testOrgId, user_id: agentUserId,
    slug: `hmac-emp-${Date.now()}`, name: 'HMAC Agent', system_prompt: 'test',
    is_byoa: true, trust_level: 'standard',
    created_by: testUserId, role: 'project_manager',
  });
});

afterEach(async () => {
  await db.delete(agentWebhooks).where(eq(agentWebhooks.agent_employee_id, testEmployeeId));
  await db.execute(sql`DELETE FROM job_queue WHERE queue='agent-jobs' AND name='employee-trigger' AND (data->>'trigger_kind')='webhook'`);
});

after(async () => {
  await db.delete(agentEmployees).where(eq(agentEmployees.id, testEmployeeId));
});

async function createHook(label = 'hmac-test') {
  const res = await authedApp.request('/api/agent-webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent_employee_id: testEmployeeId, label }),
  });
  const body = await res.json() as any;
  return { res, body };
}

function sign(body: string, key: string): string {
  return `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
}

/**
 * Turns a webhook into one made before release 158: creation then also
 * stored the scrypt hash of a raw secret it returned to the caller.
 */
async function makeLegacy(webhookId: string, options: { dropHmacKey?: boolean } = {}): Promise<string> {
  const secret = `legacy-${crypto.randomUUID()}`;
  await db.update(agentWebhooks)
    .set({
      secret_hash: scryptSync(secret, 'deft-webhook-salt', 32).toString('hex'),
      ...(options.dropHmacKey ? { hmac_key_encrypted: null } : {}),
    })
    .where(eq(agentWebhooks.id, webhookId));
  return secret;
}

test('a new webhook returns only its hmac_key, no raw secret', async () => {
  const { res, body } = await createHook();
  assert.equal(res.status, 201);
  assert.equal(body.secret, undefined, 'no raw secret for a new webhook');
  assert.ok(body.hmac_key && body.hmac_key.length > 20, 'hmac_key returned');
  assert.match(body.auth_instructions, /HMAC-SHA256/);
  assert.doesNotMatch(body.auth_instructions, /x-deft-webhook-secret/);
});

test('a new webhook refuses a raw secret sent without a signature, in either header', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  // Whatever creation handed out (before 158: a raw secret), it is not accepted unsigned.
  const candidate = body.secret ?? body.hmac_key;
  for (const headers of [{ 'x-deft-webhook-secret': candidate }, { authorization: `Bearer ${candidate}` }]) {
    const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ unsigned: true }),
    });
    assert.equal(res.status, 401, Object.keys(headers)[0]);
  }
  const [row] = await db.select({ fire_count: agentWebhooks.fire_count }).from(agentWebhooks).where(eq(agentWebhooks.slug, slug));
  assert.equal(row!.fire_count, 0);
});

test('dispatch with valid HMAC signature → 200 + auth_method=hmac', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const payload = JSON.stringify({ event: 'order.created', order_id: 'ord_456' });
  const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-deft-webhook-signature': sign(payload, body.hmac_key),
    },
    body: payload,
  });
  const out = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.accepted, true);
  assert.equal(out.auth_method, 'hmac');
});

test('dispatch with HMAC accepts a bare hex signature (no sha256= prefix)', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const payload = JSON.stringify({ ok: true });
  const sigPrefixed = sign(payload, body.hmac_key);
  const sigBare = sigPrefixed.slice(7);
  const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': sigBare },
    body: payload,
  });
  assert.equal(res.status, 200);
});

test('a signed body that is not JSON reaches the agent as text', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  for (const [sent, given] of [['status=paid&order=41', 'status=paid&order=41'], ['{"a":\u0000', '{"a":'], ['', {}], ['[1,2]', [1, 2]],
    // JSON may name signs that the database cannot store. The rest of the call arrives.
    [String.raw`{"na\u0000me":"A\u0000da \ud83d","list":["\udc00x",{"smile":"\ud83d\ude00"},null,1.5,true],"path":"C:\\u0000"}`,
      { 'na\ufffdme': 'A\ufffdda \ufffd', list: ['\ufffdx', { smile: '\u{1f600}' }, null, 1.5, true], path: String.raw`C:\u0000` }]] as const) {
    await db.execute(sql`DELETE FROM job_queue WHERE name = 'employee-trigger' AND data->'context'->>'webhook_slug' = ${slug}`);
    const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST', headers: { 'x-deft-webhook-signature': sign(sent, body.hmac_key) }, body: sent,
    });
    assert.equal(res.status, 200);
    const { rows } = await db.execute<{ payload: unknown }>(sql`SELECT data->'context'->'payload' AS payload FROM job_queue
      WHERE name = 'employee-trigger' AND data->'context'->>'webhook_slug' = ${slug}`);
    assert.deepEqual(rows.map((row) => row.payload), [given]);
  }
});

test('when no more calls can wait for a paused agent or one at its limit, the sender is told to send again', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const call = async (order: number) => {
    const payload = JSON.stringify({ order });
    const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST', headers: { 'x-deft-webhook-signature': sign(payload, body.hmac_key) }, body: payload,
    });
    return { status: res.status, again: res.headers.get('retry-after'), code: ((await res.json()) as { code?: string }).code };
  };
  const waiting = async () => (await db.execute<{ orders: number[] }>(sql`SELECT coalesce(jsonb_agg((data->'context'->'payload'->>'order')::int ORDER BY created_at), '[]') AS orders
    FROM job_queue WHERE name = 'employee-trigger' AND status = 'pending' AND data->'context'->>'webhook_slug' = ${slug}`)).rows[0]!.orders;
  const agent = (values: Partial<typeof agentEmployees.$inferInsert>) => db.update(agentEmployees).set(values).where(eq(agentEmployees.id, testEmployeeId));
  const [before] = await db.select({ limit: agentEmployees.max_daily_actions }).from(agentEmployees).where(eq(agentEmployees.id, testEmployeeId));
  const full = { status: 429, again: '3600', code: 'AGENT_QUEUE_FULL' };
  try {
    await agent({ is_active: false, max_daily_actions: 2 });
    assert.equal((await call(1)).status, 200);
    // The worker has looked at the first one and left its note.
    await db.execute(sql`UPDATE job_queue SET error = ${`waits while agent ${testEmployeeId} is paused`} WHERE name = 'employee-trigger' AND data->'context'->>'webhook_slug' = ${slug}`);
    assert.equal((await call(2)).status, 200);
    assert.deepEqual(await call(3), full);
    assert.deepEqual(await waiting(), [1, 2], 'the two that were accepted are kept');

    await agent({ is_active: true, daily_action_count: 2, daily_action_reset_at: new Date() });
    assert.deepEqual(await call(4), full);
    // Under its limit it takes everything.
    await agent({ daily_action_count: 0 });
    assert.equal((await call(5)).status, 200);
    assert.deepEqual(await waiting(), [1, 2, 5]);
    const [counted] = await db.select({ fires: agentWebhooks.fire_count }).from(agentWebhooks).where(eq(agentWebhooks.slug, slug));
    assert.equal(counted!.fires, 3, 'a refused call is not counted');

    // Two webhooks of one agent, called at the same moment, share its places.
    await db.execute(sql`DELETE FROM job_queue WHERE name = 'employee-trigger' AND org_id = ${testOrgId}`);
    await agent({ is_active: false });
    const second = (await createHook('second')).body;
    const both = await Promise.all([body, second, body, second, body, second].map(async (hook) => {
      const res = await publicApp.request(`/api/agent-webhooks/${hook.webhook.slug}`, { method: 'POST', headers: { 'x-deft-webhook-signature': sign('{}', hook.hmac_key) }, body: '{}' });
      return res.status;
    }));
    assert.deepEqual(both.sort(), [200, 200, 429, 429, 429, 429]);
  } finally {
    await agent({ is_active: true, daily_action_count: 0, max_daily_actions: before!.limit });
  }
});

test('dispatch with invalid HMAC signature → 401', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const payload = JSON.stringify({ x: 1 });
  const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-deft-webhook-signature': 'sha256=deadbeef',
    },
    body: payload,
  });
  assert.equal(res.status, 401);
});

test('tampered body → signature mismatch → 401', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const original = JSON.stringify({ amount: 100 });
  const tampered = JSON.stringify({ amount: 9999 });
  const sig = sign(original, body.hmac_key);
  const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': sig },
    body: tampered,
  });
  assert.equal(res.status, 401, 'signature for original must NOT validate tampered body');
});

test('a webhook made before 158: its raw secret still works, in either header', async () => {
  const { body } = await createHook();
  const slug = body.webhook.slug;
  const legacySecret = await makeLegacy(body.webhook.id);
  const original = console.warn;
  let warned = '';
  console.warn = (msg: any) => { warned += String(msg); };
  try {
    const res = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deft-webhook-secret': legacySecret },
      body: JSON.stringify({ legacy: true }),
    });
    const out = await res.json() as any;
    assert.equal(res.status, 200);
    assert.equal(out.auth_method, 'legacy');
    assert.match(warned, /DEPRECATED auth/, 'deprecation warning logged');
    const bearer = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${legacySecret}` },
      body: JSON.stringify({ legacy: 'bearer' }),
    });
    assert.equal(bearer.status, 200);
    // Its HMAC key works too, as before.
    const payload = JSON.stringify({ signed: true });
    const signed = await publicApp.request(`/api/agent-webhooks/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': sign(payload, body.hmac_key) },
      body: payload,
    });
    assert.equal(signed.status, 200);
  } finally {
    console.warn = original;
  }
});

test('no auth header at all → 401', async () => {
  const { body } = await createHook();
  const res = await publicApp.request(`/api/agent-webhooks/${body.webhook.slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x: 1 }),
  });
  assert.equal(res.status, 401);
});

test('pre-existing webhook (NULL hmac_key_encrypted) authenticates via legacy', async () => {
  // Simulate a row that pre-dates migration 0060: a legacy secret and no HMAC key.
  const { body } = await createHook();
  const legacySecret = await makeLegacy(body.webhook.id, { dropHmacKey: true });

  const res = await publicApp.request(`/api/agent-webhooks/${body.webhook.slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deft-webhook-secret': legacySecret },
    body: JSON.stringify({ legacy_only: true }),
  });
  const out = await res.json() as any;
  assert.equal(res.status, 200);
  assert.equal(out.auth_method, 'legacy');
});

test('HMAC header on a pre-existing webhook (NULL hmac_key) falls through to legacy', async () => {
  // If an attacker sends a forged HMAC header on a row that never had a
  // key, we must NOT accept it — the HMAC branch should skip and the
  // request should fail (no legacy secret either).
  const { body } = await createHook();
  await db
    .update(agentWebhooks)
    .set({ hmac_key_encrypted: null })
    .where(eq(agentWebhooks.id, body.webhook.id));

  const res = await publicApp.request(`/api/agent-webhooks/${body.webhook.slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-deft-webhook-signature': 'sha256=deadbeef',
    },
    body: JSON.stringify({ x: 1 }),
  });
  assert.equal(res.status, 401);
});

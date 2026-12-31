/**
 * Paused start (DEFT_PAUSED_START=true): every request that could change
 * something is refused with 503 PAUSED before routing, on every route, except
 * login, token refresh and logout. Reads and health keep working. With the
 * setting off, the same requests behave as before.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { MODULE_LIMITS } from '@deft/shared/modules';
import { PAUSED_REASONS, _setPausedStartForTest, assertPausedStartSettingValid, isRefusedWhilePaused, parsePausedStartSetting } from '../src/lib/paused-start.js';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const RUN = crypto.randomUUID();
const ORG_ID = crypto.randomUUID();
const USER_ID = `paused-start-${RUN}`;
const EMAIL = `paused-start-${RUN}@test.local`;
const PASSWORD = 'paused-start-password';
const AGENT_USER_ID = `paused-start-agent-${RUN}`;
const EMPLOYEE_ID = crypto.randomUUID();
const EVENT_ID = crypto.randomUUID();

type App = typeof import('../src/index.js')['app'];
let app: App;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  const hash = await bcrypt.hash(PASSWORD, 4);
  await withClient(async (c) => {
    await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'paused-start-org', $2) ON CONFLICT (id) DO NOTHING`,
      [ORG_ID, `paused-start-${ORG_ID.slice(0, 8)}`]);
    await c.query(`INSERT INTO users (id, email, name, password_hash, email_verified) VALUES ($1, $2, 'Paused Start', $3, true)
      ON CONFLICT (id) DO NOTHING`, [USER_ID, EMAIL, hash]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')
      ON CONFLICT (org_id, user_id) DO NOTHING`, [crypto.randomUUID(), ORG_ID, USER_ID]);
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Paused agent', 'agent', true, true)`,
      [AGENT_USER_ID, `${AGENT_USER_ID}@agents.test`]);
    await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
      VALUES ($1, $2, $3, 'Paused agent', $4, 'project_manager', 'Fixture', 'conservative', true, true, $5)`,
      [EMPLOYEE_ID, ORG_ID, AGENT_USER_ID, `paused-agent-${EMPLOYEE_ID.slice(0, 8)}`, USER_ID]);
    await c.query(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, idempotency_key)
      VALUES ($1, $2, $3, 'message.created', $1)`, [EVENT_ID, ORG_ID, EMPLOYEE_ID]);
  });
  ({ app } = await import('../src/index.js'));
});

afterEach(() => _setPausedStartForTest(false));

after(async () => {
  _setPausedStartForTest(false);
  await withClient(async (c) => {
    await c.query('DELETE FROM agent_channel_events WHERE id = $1', [EVENT_ID]);
    await c.query('DELETE FROM agent_employees WHERE id = $1', [EMPLOYEE_ID]);
    await c.query('DELETE FROM web_sessions WHERE user_id = $1', [USER_ID]);
    await c.query('DELETE FROM onboarding_state WHERE user_id = $1', [USER_ID]);
    await c.query('DELETE FROM org_members WHERE user_id = $1', [USER_ID]);
    await c.query('DELETE FROM users WHERE id IN ($1, $2)', [USER_ID, AGENT_USER_ID]);
    await c.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

const json = (body: unknown, token?: string): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

async function login(): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await app.request('/api/auth/login', json({ email: EMAIL, password: PASSWORD }));
  assert.equal(res.status, 200, 'login must work');
  return await res.json() as { accessToken: string; refreshToken: string };
}

test('the refusal rule: writes refused everywhere except login, refresh, logout and health', () => {
  _setPausedStartForTest(true);
  for (const [method, path] of [
    ['POST', '/api/tasks'], ['PATCH', '/api/tasks/x'], ['DELETE', '/api/files/x'], ['PUT', '/api/wiki/x'],
    ['POST', '/api/mcp/v1'], ['POST', '/api/mcp/hermes/v1'], ['POST', '/mcp/tools/call'], ['POST', '/oauth/token'],
    ['POST', '/api/webhooks/github'], ['POST', '/api/agent-webhooks/slug'], ['POST', '/api/agent-channel/v1/events/ack'],
    ['POST', '/api/app-runtime/channel/x'], ['POST', '/api/upload/presign'], ['POST', '/api/auth/signup'],
    ['POST', '/api/auth/reset-password'], ['PATCH', '/api/auth/password'], ['POST', '/api/invites/accept/x'],
    ['GET', '/api/agent-channel/v1/events'], ['GET', '/api/agent-channel/v1/connect'], ['HEAD', '/api/agent-channel/v1/events'],
    ['GET', '/api/ics/my-feed-url'], ['GET', '/api/ics/feed/token'], ['HEAD', '/api/ics/feed/token'],
    ['GET', '/api/attention'], ['GET', '/api/agent/conversations'],
    ['GET', '/api/spaces/x/canvas'], ['HEAD', '/api/spaces/x/canvas/'],
  ] as const) assert.equal(isRefusedWhilePaused(method, path), true, `${method} ${path}`);
  for (const [method, path] of [
    ['GET', '/api/tasks'], ['HEAD', '/api/tasks'], ['OPTIONS', '/api/tasks'], ['POST', '/api/auth/login'],
    ['POST', '/api/auth/refresh'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/login/'], ['GET', '/health'],
    ['GET', '/api/agent-channel/v1/contract'], ['OPTIONS', '/api/agent-channel/v1/events'], ['GET', '/api/ics/subscriptions'],
    ['GET', '/api/auth/onboarding'], ['GET', '/api/members'], ['GET', '/api/members/directory'],
  ] as const) assert.equal(isRefusedWhilePaused(method, path), false, `${method} ${path}`);
  _setPausedStartForTest(false);
  assert.equal(isRefusedWhilePaused('POST', '/api/tasks'), false);
});

test('paused app lists and totals have the same contents and access and leave the workspace unchanged', async () => {
  const { getBundledModule } = await import('../src/lib/bundled-modules.js');
  const { humanModuleActor, installModuleFromManifest } = await import('../src/lib/module-service.js');
  const { issueScopedEmployeeMcpToken } = await import('../src/lib/mcp-token.js');
  const { accessToken } = await login();
  const base = '/api/modules/contacts';
  const read = async (token?: string, more: object = {}) => {
    const answers = [];
    for (const [path, body] of [
      ['query', { collection_key: 'deals', search: 'Gate' }],
      ['summary', { collection_key: 'deals', group_field: 'stage', value_field: 'value' }],
    ] as const) {
      const response = await app.request(`${base}/records/${path}`, json({ ...body, ...more }, token));
      answers.push({ status: response.status, body: await response.json() });
    }
    return answers;
  };
  await withClient(async c => {
    try {
      const actor = humanModuleActor({ orgId: ORG_ID, userId: USER_ID, role: 'owner', source: 'rest' });
      const installed = await installModuleFromManifest(actor, getBundledModule('contacts')!, { source: 'bundled' });
      const created = await app.request(base + '/records', json({
        collection_key: 'deals', data: { name: 'Gate', stage: 'lead', value: 7 },
        expected_manifest_digest: installed.manifest_digest, idempotency_key: crypto.randomUUID(),
      }, accessToken));
      assert.equal(created.status, 201);
      const agent = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, bcryptRounds: 4 });
      const live = await read(accessToken);
      assert.deepEqual(live.map(answer => answer.status), [200, 200]);
      assert.equal(live[0]!.body.records[0].data.name, 'Gate');
      assert.equal(live[1]!.body.groups[0].total, '7');
      // The longest filters a list can ask for: 16, as large together as a whole app
      // file may be. Those in the address of the page hold 8192 characters at most.
      const longest = { search: '\u6f22'.repeat(500), filters: Array.from({ length: 16 }, () => ({
        field: 'name', operator: 'contains', value: '\u6f22'.repeat(Math.ceil(MODULE_LIMITS.manifest_bytes / 16 / 3)) })) };
      assert.ok(Buffer.byteLength(JSON.stringify(longest)) > MODULE_LIMITS.manifest_bytes);
      const liveLongest = await read(accessToken, longest);
      assert.deepEqual(liveLongest.map(answer => answer.status), [200, 200]);

      // Every insert or update makes a new tuple, even if the values are the same.
      // Compare live row versions directly, without waiting for statistics to flush.
      const tables = await c.query(`SELECT format(
        'SELECT %L AS name, array_agg((xmin::text, ctid)::text ORDER BY ctid) AS versions FROM public.%I WHERE %I::text = $1',
        t.tablename, t.tablename, CASE WHEN t.tablename = 'orgs' THEN 'id' ELSE 'org_id' END) AS statement
        FROM pg_tables t WHERE t.schemaname='public' AND (t.tablename='orgs' OR EXISTS (
          SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=t.tablename AND column_name='org_id'))`);
      const snapshot = async () => (await c.query(tables.rows.map(row => row.statement).join(' UNION ALL ') +
        " UNION ALL SELECT 'users', array_agg((xmin::text, ctid)::text ORDER BY ctid) FROM users WHERE id IN ($2,$3) ORDER BY name",
      [ORG_ID, USER_ID, AGENT_USER_ID])).rows;
      _setPausedStartForTest(true);
      const before = await snapshot();
      assert.deepEqual(await read(accessToken), live);
      assert.deepEqual(await read(accessToken, longest), liveLongest);
      assert.deepEqual(await snapshot(), before);
      for (const path of ['records', 'records/export', 'records/query/x', 'records/query/', 'records/summary/',
        'records/%71uery', 'import/preview', 'import/commit', 'merge/preview', 'merge/commit', 'saved-views',
        'date-reminders', 'date-reminders/x', 'records/x/restore']) {
        const res = await app.request(base + '/' + path, json({}, accessToken));
        assert.equal(res.status, 503, path);
        assert.equal((await res.json()).code, 'PAUSED', path);
      }
      const checkAccess = async (token: string | undefined, status: number) => {
        _setPausedStartForTest(false);
        const refused = await read(token);
        assert.deepEqual(refused.map(answer => answer.status), [status, status]);
        _setPausedStartForTest(true);
        assert.deepEqual(await read(token), refused);
      };
      await checkAccess(undefined, 401);
      await checkAccess(agent.raw, 401);
      await c.query("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [ORG_ID, USER_ID]);
      await checkAccess(accessToken, 404);
      await c.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [ORG_ID, USER_ID]);
      await checkAccess(accessToken, 403);
    } finally {
      await c.query("UPDATE org_members SET role='owner', is_active=true WHERE org_id=$1 AND user_id=$2", [ORG_ID, USER_ID]);
      for (const table of ['mcp_tokens', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'audit_log']) {
        await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [ORG_ID]);
      }
    }
  });
});

test('a request for an app list or its totals holds at most 1 MB, paused or not', async () => {
  const { accessToken } = await login();
  const limit = 1024 * 1024;
  const chunk = new TextEncoder().encode(' '.repeat(64 * 1024));
  for (const paused of [false, true]) {
    _setPausedStartForTest(paused);
    for (const path of ['query', 'summary']) {
      const send = (body: BodyInit, headers: Record<string, string> = {}, token: string | null = accessToken) =>
        app.request(`/api/modules/contacts/records/${path}`, {
          method: 'POST', body, duplex: 'half',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        } as RequestInit);
      const label = `${path}, ${paused ? 'paused' : 'running'}`;
      const fits = '{}'.padEnd(limit);
      const over = '{}'.padEnd(limit + 1);
      for (const headers of [(text: string) => ({ 'Content-Length': String(text.length) }), () => ({})]) {
        assert.equal((await send(fits, headers(fits))).status, 400, `${label}: at the limit the content is read`);
        const refused = await send(over, headers(over));
        assert.equal(refused.status, 413, `${label}: over the limit`);
        assert.deepEqual(await refused.json(), { error: 'This request is too large.', code: 'PAYLOAD_TOO_LARGE' });
      }
      // Sent piece by piece without a length: reading stops at the limit.
      let sent = 0;
      const endless = () => new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += chunk.length;
          if (sent > 8 * limit) controller.close(); else controller.enqueue(chunk);
        },
      });
      assert.equal((await send(endless())).status, 413, `${label}: without a length`);
      assert.ok(sent < 2 * limit, `${label}: ${sent} bytes were taken`);
      // Nobody signed in: refused before the content is read.
      sent = 0;
      assert.equal((await send(endless(), {}, null)).status, 401, `${label}: signed out`);
      assert.ok(sent < limit, `${label}: ${sent} bytes were taken for a signed-out request`);
    }
  }
});

test('the paused reason reaches only signed-in people, through GET /api/auth/me', async () => {
  const { accessToken } = await login();
  const me = async (token?: string) => app.request('/api/auth/me', token ? { headers: { Authorization: `Bearer ${token}` } } : {});

  // Not paused: the session response is unchanged (no paused field).
  const live = await me(accessToken);
  assert.equal(live.status, 200);
  assert.equal('paused' in (await live.json()), false);

  for (const reason of PAUSED_REASONS) {
    _setPausedStartForTest(true, reason);
    const res = await me(accessToken);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).paused, { reason });

    // Signed out or with a bad token: no reason, and no public route names it.
    for (const token of [undefined, 'not-a-token']) {
      const anon = await me(token);
      assert.equal(anon.status, 401);
      assert.doesNotMatch(await anon.text(), /restore_review|billing|emergency_stop/);
    }
    for (const path of ['/health', '/health/ready']) {
      assert.doesNotMatch(await (await app.request(path)).text(), /restore_review|billing|emergency_stop|reason/, path);
    }
    const refused = await app.request('/api/tasks', json({ title: 'x' }));
    assert.equal(refused.status, 503);
    assert.doesNotMatch(await refused.text(), /restore_review|billing|emergency_stop|reason/);
  }
});

test('paused billing reason is read_only for a guest and billing for other roles; DEFT_PAUSED_REASON rejects read_only', async () => {
  const { accessToken } = await login();
  const me = () => app.request('/api/auth/me', { headers: { Authorization: `Bearer ${accessToken}` } });
  const setRole = (role: string) => withClient((c) =>
    c.query('UPDATE org_members SET role = $1 WHERE org_id = $2 AND user_id = $3', [role, ORG_ID, USER_ID]));

  try {
    _setPausedStartForTest(true, 'billing');
    for (const role of ['owner', 'admin', 'member']) {
      await setRole(role);
      const res = await me();
      assert.equal(res.status, 200, role);
      assert.deepEqual((await res.json()).paused, { reason: 'billing' }, role);
    }

    await setRole('guest');
    const guestBilling = await me();
    assert.equal(guestBilling.status, 200);
    const guestText = await guestBilling.text();
    assert.deepEqual(JSON.parse(guestText).paused, { reason: 'read_only' });
    assert.doesNotMatch(guestText, /billing/i);

    for (const reason of ['restore_review', 'emergency_stop'] as const) {
      _setPausedStartForTest(true, reason);
      const res = await me();
      assert.equal(res.status, 200, reason);
      assert.deepEqual((await res.json()).paused, { reason }, reason);
    }

    for (const start of ['true', 'false', undefined]) {
      assert.throws(() => assertPausedStartSettingValid(parsePausedStartSetting(start, 'read_only')), /DEFT_PAUSED_REASON must be one of/);
    }
  } finally {
    await setRole('owner');
  }
});

test('paused: ordinary and MCP writes get 503 PAUSED; login, refresh, logout and reads work; health says paused', async () => {
  _setPausedStartForTest(true);
  const { accessToken, refreshToken } = await login();

  for (const [path, init] of [
    ['/api/tasks', json({ title: 'x' }, accessToken)],
    ['/api/mcp/v1', json({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'not-a-token')],
    ['/mcp/tools/call', json({ name: 'x' }, 'not-a-token')],
    ['/oauth/token', json({ grant_type: 'refresh_token' })],
  ] as const) {
    const res = await app.request(path, init);
    assert.equal(res.status, 503, path);
    assert.deepEqual(Object.keys(await res.json()).sort(), ['code', 'error']);
  }
  const patched = await app.request('/api/auth/me', { ...json({ name: 'x' }, accessToken), method: 'PATCH' });
  assert.equal((await patched.json()).code, 'PAUSED');

  const me = await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${accessToken}` } });
  assert.equal(me.status, 200, 'reads keep working');

  const refreshed = await app.request('/api/auth/refresh', json({ refreshToken }));
  assert.equal(refreshed.status, 200, 'refresh must work');
  const rotated = await refreshed.json() as { refreshToken: string };
  const loggedOut = await app.request('/api/auth/logout', json({ refreshToken: rotated.refreshToken }));
  assert.equal(loggedOut.status, 200, 'logout must work');

  const health = await app.request('/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).paused, true);
  const ready = await app.request('/health/ready');
  assert.equal((await ready.json()).paused, true);
});

test('paused: an owner or admin can still finish a two-step sign-in; two-step security changes are refused', async () => {
  const { ensureTwoStepTables } = await import('./fixtures/two-step-tables.js');
  await ensureTwoStepTables(DATABASE_URL);
  const { encrypt } = await import('../src/lib/encryption.js');
  const { generateTwoStepSecret, twoStepCodeForStep, twoStepStepAt } = await import('../src/lib/two-step.js');
  const hash = await bcrypt.hash(PASSWORD, 4);
  const enrolledId = `paused-two-step-${RUN}`;
  const newAdminId = `paused-two-step-new-${RUN}`;
  const secret = generateTwoStepSecret();
  const hostedBefore = process.env.DEFT_HOSTED;
  await withClient(async (c) => {
    for (const [id, role] of [[enrolledId, 'owner'], [newAdminId, 'admin']] as const) {
      await c.query(`INSERT INTO users (id, email, name, password_hash, email_verified) VALUES ($1, $2, 'Two-step', $3, true)`, [id, `${id}@test.local`, hash]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)`, [crypto.randomUUID(), ORG_ID, id, role]);
    }
    await c.query(`INSERT INTO user_two_step (user_id, secret_encrypted, confirmed_at) VALUES ($1, $2, now() - interval '1 minute')`, [enrolledId, encrypt(secret)]);
  });
  const signIn = async (id: string) => {
    const res = await app.request('/api/auth/login', json({ email: `${id}@test.local`, password: PASSWORD }));
    assert.equal(res.status, 200);
    return (await res.json()) as { two_step: { status: string; token: string } };
  };
  try {
    _setPausedStartForTest(true);
    process.env.DEFT_HOSTED = 'true';

    // Enrolled: the password gives a challenge, the code gives a session.
    const first = await signIn(enrolledId);
    assert.equal(first.two_step.status, 'code_required');
    const verified = await app.request('/api/auth/two-step/verify',
      json({ challenge_token: first.two_step.token, code: twoStepCodeForStep(secret, twoStepStepAt(Date.now())) }));
    assert.equal(verified.status, 200, 'verify must work while paused');
    const session = await verified.json() as { accessToken: string };
    assert.equal((await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${session.accessToken}` } })).status, 200);

    // A signed-in person cannot change two-step settings while paused.
    for (const path of ['/api/auth/two-step/enrol/start', '/api/auth/two-step/disable', '/api/auth/two-step/recovery-codes']) {
      const res = await app.request(path, json({ code: '000000', current_password: PASSWORD }, session.accessToken));
      assert.equal(res.status, 503, path);
      assert.equal((await res.json()).code, 'PAUSED', path);
    }

    // An admin who has not set it up yet can do so with the enrol-only token.
    const pending = await signIn(newAdminId);
    assert.equal(pending.two_step.status, 'enrolment_required');
    const started = await app.request('/api/auth/two-step/enrol/start', json({}, pending.two_step.token));
    assert.equal(started.status, 200);
    const { secret: newSecret } = await started.json() as { secret: string };
    const confirmed = await app.request('/api/auth/two-step/enrol/confirm',
      json({ code: twoStepCodeForStep(newSecret, twoStepStepAt(Date.now())) }, pending.two_step.token));
    assert.equal(confirmed.status, 200);
    const done = await confirmed.json() as { accessToken: string; recovery_codes: string[] };
    assert.equal(done.recovery_codes.length, 10);
    assert.equal((await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${done.accessToken}` } })).status, 200);
  } finally {
    if (hostedBefore === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hostedBefore;
    await withClient(async (c) => {
      for (const id of [enrolledId, newAdminId]) {
        await c.query('DELETE FROM web_sessions WHERE user_id = $1', [id]);
        await c.query('DELETE FROM onboarding_state WHERE user_id = $1', [id]);
        await c.query('DELETE FROM org_members WHERE user_id = $1', [id]);
        await c.query('DELETE FROM users WHERE id = $1', [id]);
      }
    });
  }
});

test('not paused: the same requests reach their routes and health says not paused', async () => {
  _setPausedStartForTest(false);
  const { accessToken } = await login();
  const task = await app.request('/api/tasks', json({}, accessToken));
  assert.notEqual(task.status, 503);
  assert.notEqual((await task.json()).code, 'PAUSED');
  const mcp = await app.request('/api/mcp/v1', json({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'not-a-token'));
  assert.equal(mcp.status, 401);
  assert.equal((await (await app.request('/health')).json()).paused, false);
});

async function eventRow() {
  return withClient(async (c) => (await c.query(
    `SELECT status, delivery_count, claim_token, claim_owner, claimed_at, lease_expires_at FROM agent_channel_events WHERE id = $1`,
    [EVENT_ID],
  )).rows[0]);
}

test('paused: an agent-channel poll gets 503 and the pending event is not handed out', async () => {
  _setPausedStartForTest(true);
  const before = await eventRow();
  assert.equal(before.status, 'pending');
  for (const path of ['/api/agent-channel/v1/events?worker_id=w', '/api/agent-channel/v1/connect?worker_id=w']) {
    const res = await app.request(path, { headers: { Authorization: 'Bearer any-restored-token' } });
    assert.equal(res.status, 503, path);
    assert.equal((await res.json()).code, 'PAUSED');
  }
  assert.deepEqual(await eventRow(), before, 'the event row changed while paused');
  const contract = await app.request('/api/agent-channel/v1/contract');
  assert.equal(contract.status, 200, 'the static contract stays readable');
});

test('paused: opening a link outside is refused, to a file and to a copy of a document', async () => {
  const paths = ['/api/file-links/open', '/api/file-links/download', '/api/file-links/document', '/api/file-links/document-image'];
  const ask = (path: string) => app.request(path, json({ token: 'A'.repeat(43), image: 0 }));
  _setPausedStartForTest(true);
  for (const path of paths) {
    const res = await ask(path);
    assert.equal(res.status, 503, path);
    assert.equal((await res.json()).code, 'PAUSED', path);
  }
  _setPausedStartForTest(false);
  for (const path of paths) assert.equal((await ask(path)).status, 404, path);
});

test('paused: a GET that writes is refused (feed address, public feed); one left open still answers', async () => {
  _setPausedStartForTest(true);
  const { accessToken } = await login();
  const auth = { headers: { Authorization: `Bearer ${accessToken}` } };
  const hasFeedTokens = await withClient(async (c) =>
    (await c.query(`SELECT to_regclass('public.ics_publish_tokens') IS NOT NULL AS ok`)).rows[0].ok as boolean);
  const countTokens = () => withClient(async (c) =>
    Number((await c.query('SELECT count(*)::int AS n FROM ics_publish_tokens WHERE user_id = $1', [USER_ID])).rows[0].n));
  const before = hasFeedTokens ? await countTokens() : 0;
  const mint = await app.request('/api/ics/my-feed-url', auth);
  assert.equal(mint.status, 503);
  if (hasFeedTokens) assert.equal(await countTokens(), before, 'a feed token was minted while paused');
  const feed = await app.request('/api/ics/feed/some-restored-token');
  assert.equal(feed.status, 503);
  const members = await app.request('/api/members/directory', auth);
  assert.equal(members.status, 200, 'a GET left open must still answer');
});

test('paused: shared-state GET writes are refused, personal onboarding bookkeeping stays open', async () => {
  _setPausedStartForTest(true);
  for (const path of ['/api/attention', '/api/agent/conversations', `/api/spaces/${crypto.randomUUID()}/canvas`]) {
    for (const method of ['GET', 'HEAD']) {
      const res = await app.request(path, { method });
      assert.equal(res.status, 503, `${method} ${path} must be refused before auth or handler writes`);
    }
  }
  const { accessToken } = await login();
  const onboarding = await app.request('/api/auth/onboarding', { headers: { Authorization: `Bearer ${accessToken}` } });
  assert.equal(onboarding.status, 200);
  assert.equal((await onboarding.json()).user_id, USER_ID);
});

test('paused: GET /api/members matches open answers byte for byte and leaves the database unchanged', async () => {
  const { issueScopedEmployeeMcpToken } = await import('../src/lib/mcp-token.js');
  const hash = await bcrypt.hash(PASSWORD, 4);
  const memberId = `paused-member-${RUN}`;
  const guestId = `paused-guest-${RUN}`;
  const sharedSpaceId = crypto.randomUUID();
  const memberEmail = `${memberId}@test.local`;
  const guestEmail = `${guestId}@test.local`;
  const signInAs = async (email: string) => {
    const res = await app.request('/api/auth/login', json({ email, password: PASSWORD }));
    assert.equal(res.status, 200, `login for ${email}`);
    return (await res.json() as { accessToken: string }).accessToken;
  };
  const readMembers = async (token: string, method = 'GET') => {
    const res = await app.request('/api/members', { method, headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, text: await res.text() };
  };

  try {
    await withClient(async (c) => {
      await c.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified, status_emoji, status_text, status_expires_at)
         VALUES ($1, $2, 'Paused Member', $3, true, '🔕', 'Do Not Disturb', now() - interval '10 minutes')`,
        [memberId, memberEmail, hash],
      );
      await c.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified) VALUES ($1, $2, 'Paused Guest', $3, true)`,
        [guestId, guestEmail, hash],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member'), ($4, $2, $5, 'guest'), ($6, $2, $7, 'member')`,
        [crypto.randomUUID(), ORG_ID, memberId, crypto.randomUUID(), guestId, crypto.randomUUID(), AGENT_USER_ID],
      );
      await c.query(
        `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'paused-members-shared', 'private', $3)`,
        [sharedSpaceId, ORG_ID, USER_ID],
      );
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
        [crypto.randomUUID(), sharedSpaceId, USER_ID, crypto.randomUUID(), guestId],
      );
    });

    const [ownerToken, memberToken, guestToken] = await Promise.all([
      login().then((s) => s.accessToken),
      signInAs(memberEmail),
      signInAs(guestEmail),
    ]);
    const agent = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, bcryptRounds: 4 });

    await withClient(async (c) => {
      const orgTables = await c.query(`SELECT format(
        'SELECT %L AS name, array_agg((xmin::text, ctid)::text ORDER BY ctid) AS versions FROM public.%I WHERE %I::text = $1',
        t.tablename, t.tablename, CASE WHEN t.tablename = 'orgs' THEN 'id' ELSE 'org_id' END) AS statement
        FROM pg_tables t WHERE t.schemaname='public' AND (t.tablename='orgs' OR EXISTS (
          SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=t.tablename AND column_name='org_id'))`);
      const snapshot = async () => (await c.query(
        orgTables.rows.map((row) => row.statement).join(' UNION ALL ') +
        " UNION ALL SELECT 'users', array_agg((xmin::text, ctid)::text ORDER BY ctid) FROM users WHERE id IN ($2,$3,$4,$5)" +
        " UNION ALL SELECT 'space_members', array_agg((xmin::text, ctid)::text ORDER BY ctid) FROM space_members WHERE space_id = $6 ORDER BY name",
        [ORG_ID, USER_ID, AGENT_USER_ID, memberId, guestId, sharedSpaceId],
      )).rows;

      // Taken before the first read, so that a read which writes shows also when Deft is open.
      const before = await snapshot();
      _setPausedStartForTest(false);
      const openOwner = await readMembers(ownerToken);
      const openMember = await readMembers(memberToken);
      const openGuest = await readMembers(guestToken);
      const openAgent = await readMembers(agent.raw);

      assert.equal(openOwner.status, 200);
      assert.equal(openMember.status, 200);
      assert.equal(openGuest.status, 200);
      assert.equal(openAgent.status, 401);

      const ownerList = JSON.parse(openOwner.text) as Array<{ id: string; status_emoji: string | null; status_text: string | null; status_expires_at: string | null }>;
      const memberRow = ownerList.find((row) => row.id === memberId);
      assert.ok(memberRow, 'member must appear in owner list');
      assert.equal(memberRow.status_emoji, null);
      assert.equal(memberRow.status_text, null);
      assert.equal(memberRow.status_expires_at, null);

      const guestList = JSON.parse(openGuest.text) as Array<{ id: string }>;
      assert.ok(guestList.some((row) => row.id === USER_ID), 'guest sees shared-space peer');
      assert.ok(!guestList.some((row) => row.id === memberId), 'guest does not see unshared member');

      _setPausedStartForTest(true);
      assert.deepEqual(await readMembers(ownerToken), openOwner);
      assert.deepEqual(await readMembers(memberToken), openMember);
      assert.deepEqual(await readMembers(guestToken), openGuest);
      assert.deepEqual(await readMembers(agent.raw), openAgent);
      assert.deepEqual(await readMembers(memberToken, 'HEAD'), { status: 200, text: '' });
      assert.deepEqual(await readMembers(agent.raw, 'HEAD'), { status: 401, text: '' });
      assert.deepEqual(await snapshot(), before);
      const { rows: [stored] } = await c.query('SELECT status_text FROM users WHERE id = $1', [memberId]);
      assert.equal(stored.status_text, 'Do Not Disturb', 'the ended status is left out of the answer and stays stored');
    });
  } finally {
    _setPausedStartForTest(false);
    await withClient(async (c) => {
      await c.query('DELETE FROM mcp_tokens WHERE org_id = $1', [ORG_ID]);
      await c.query('DELETE FROM space_members WHERE space_id = $1', [sharedSpaceId]);
      await c.query('DELETE FROM spaces WHERE id = $1', [sharedSpaceId]);
      await c.query('DELETE FROM web_sessions WHERE user_id IN ($1, $2)', [memberId, guestId]);
      await c.query('DELETE FROM org_members WHERE user_id IN ($1, $2, $3)', [memberId, guestId, AGENT_USER_ID]);
      await c.query('DELETE FROM users WHERE id IN ($1, $2)', [memberId, guestId]);
    });
  }
});

test('paused: live source resolution and adapter initialization are refused before journals or factories', async () => {
  _setPausedStartForTest(true);
  for (const path of ['/api/app-owner-connections/example/connections', '/api/app-integrations/knowledge/source/example',
    '/api/app-integrations/destinations/status/example', '/api/app-integrations/destinations/source/example',
    '/api/app-integrations/destinations/attention/source/example', '/api/app-integrations/destinations/calendar/status/example',
    '/api/email-adoption/source/example']) {
    for (const method of ['GET', 'HEAD']) {
      const res = await app.request(path, { method });
      assert.equal(res.status, 503, `${method} ${path}`);
      if (method === 'GET') assert.equal((await res.json()).code, 'PAUSED');
    }
  }
});

test('paused: GET /api/drives and GET /api/spaces/:id/documents read without creating a drive; open creates Workspace as before', async () => {
  const spaceId = crypto.randomUUID();
  const otherSpaceId = crypto.randomUUID();
  const countDrives = () => withClient(async (c) =>
    Number((await c.query('SELECT count(*)::int AS n FROM drives WHERE org_id = $1', [ORG_ID])).rows[0].n));
  await withClient(async (c) => {
    await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'paused-docs-space', 'private', $3)`,
      [spaceId, ORG_ID, USER_ID]);
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
      [crypto.randomUUID(), spaceId, USER_ID]);
    await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'paused-other-space', 'private', $3)`,
      [otherSpaceId, ORG_ID, AGENT_USER_ID]);
  });
  try {
    const { accessToken } = await login();
    const auth = { headers: { Authorization: `Bearer ${accessToken}` } };

    _setPausedStartForTest(true);
    assert.equal(await countDrives(), 0);

    // Access checks remain enforced while paused.
    assert.equal((await app.request('/api/drives')).status, 401);
    assert.equal((await app.request(`/api/spaces/${otherSpaceId}/documents`, auth)).status, 403);

    const listPaused = await app.request('/api/drives', auth);
    assert.equal(listPaused.status, 200);
    assert.deepEqual((await listPaused.json()).drives, []);
    assert.equal(await countDrives(), 0, 'GET /api/drives must not create the Workspace drive while paused');

    const spaceDocsPaused = await app.request(`/api/spaces/${spaceId}/documents`, auth);
    assert.equal(spaceDocsPaused.status, 200);
    assert.equal(await countDrives(), 0, 'GET /api/spaces/:id/documents must not create the Workspace drive while paused');

    // Open: GET /api/drives creates the Workspace drive as before.
    _setPausedStartForTest(false);
    const listOpen = await app.request('/api/drives', auth);
    assert.equal(listOpen.status, 200);
    const openDrives = (await listOpen.json()).drives as Array<{ system_key: string | null }>;
    assert.ok(openDrives.some((d) => d.system_key === 'workspace'));
    assert.equal(await countDrives(), 1);
  } finally {
    _setPausedStartForTest(false);
    await withClient(async (c) => {
      await c.query('DELETE FROM drive_members WHERE org_id = $1', [ORG_ID]);
      await c.query('DELETE FROM drives WHERE org_id = $1', [ORG_ID]);
      await c.query('DELETE FROM space_members WHERE space_id IN ($1, $2)', [spaceId, otherSpaceId]);
      await c.query('DELETE FROM spaces WHERE id IN ($1, $2)', [spaceId, otherSpaceId]);
    });
  }
});

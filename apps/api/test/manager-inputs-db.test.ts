/**
 * Manager 1:1 prep input validation, scoped prep updates, and atomic manager
 * settings upsert against a disposable PostgreSQL database.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Exercise the route without asking a provider to generate a prep.
mock.module('../src/services/oneone-prep.js', {
  namedExports: {
    generateOneOnePrep: async (managerId: string, reportId: string, workspace: string) => ({
      prep: { id: 'test-prep', managerId, reportId, workspace },
    }),
  },
});

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const orgId = randomUUID();
const otherOrgId = randomUUID();
const ids = {
  owner: randomUUID(),
  admin: randomUUID(),
  member: randomUUID(),
  report: randomUUID(),
  guest: randomUUID(),
};
const roles: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [ids.owner]: 'owner',
  [ids.admin]: 'admin',
  [ids.member]: 'member',
  [ids.report]: 'member',
  [ids.guest]: 'guest',
};

let client: pg.Client | undefined;
let seeded = false;
let managerRoutes: Hono;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

type CallBody = { raw: string } | { json: unknown } | undefined;

async function call(viewer: string, method: string, path: string, body?: CallBody, viewerOrg = orgId) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: viewerOrg, email: `${viewer}@example.test`, role: roles[viewer] } as any);
    await next();
  });
  app.route('/api/manager', managerRoutes);
  const serialized = body === undefined ? undefined : 'raw' in body ? body.raw : JSON.stringify(body.json);
  const response = await app.request(`/api/manager${path}`, {
    method,
    headers: serialized === undefined ? undefined : { 'content-type': 'application/json' },
    body: serialized,
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON response body
  }
  return { status: response.status, text, json };
}

/** Polls PostgreSQL lock waiters behind `blockerPid` with a bounded deadline. */
async function waitForBlocked(
  blockerPid: number,
  expected: number,
  stopEarly: () => boolean = () => false,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (stopEarly()) return false;
    const { rows } = await q(
      `WITH RECURSIVE held(pid) AS (
        SELECT $1::int
        UNION
        SELECT behind.pid
        FROM held
        JOIN pg_stat_activity behind ON held.pid = ANY(pg_blocking_pids(behind.pid))
      )
      SELECT count(*)::int - 1 AS count FROM held`,
      [blockerPid],
    );
    if (rows[0].count >= expected) return true;
    assert.ok(Date.now() < deadline, `expected ${expected} blocked backend(s) behind pid ${blockerPid}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function seedPrep(managerId: string, content: Record<string, unknown>, status = 'generated', prepOrg = orgId) {
  const id = randomUUID();
  await q(
    `INSERT INTO oneone_preps(id, org_id, manager_id, report_id, prep_content, status)
     VALUES($1, $2, $3, $4, $5::jsonb, $6)`,
    [id, prepOrg, managerId, ids.report, JSON.stringify(content), status],
  );
  return id;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: 10_000 });
  await client.connect();
  await q('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [orgId, 'Manager Inputs Org', `mgr-in-${orgId}`]);
  await q('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [otherOrgId, 'Other Inputs Org', `mgr-other-${otherOrgId}`]);
  for (const [label, id] of Object.entries(ids)) {
    await q(
      "INSERT INTO users(id, email, name, kind, is_agent) VALUES($1, $2, $3, 'human', false)",
      [id, `${id}@example.test`, `Test ${label}`],
    );
    await q(
      'INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)',
      [randomUUID(), orgId, id, roles[id]],
    );
  }
  managerRoutes = (await import('../src/routes/manager.js')).managerRoutes;
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await q('DELETE FROM oneone_preps WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await q('DELETE FROM manager_settings WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await q('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await q('DELETE FROM orgs WHERE id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('POST /oneone-prep validates JSON and report_id while keeping manager and member checks', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const badBodies: Array<[string, CallBody]> = [
    ['malformed JSON', { raw: '{not json' }],
    ['null JSON', { json: null }],
    ['array JSON', { json: [] }],
    ['missing report_id', { json: {} }],
    ['empty report_id', { json: { report_id: '' } }],
    ['blank report_id', { json: { report_id: '   ' } }],
    ['numeric report_id', { json: { report_id: 42 } }],
    ['object report_id', { json: { report_id: { id: ids.report } } }],
    ['NUL in report_id', { json: { report_id: `${ids.report}\u0000` } }],
  ];
  for (const [label, body] of badBodies) {
    const res = await call(ids.owner, 'POST', '/oneone-prep', body);
    assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`);
    assert.equal(res.json?.code, 'VALIDATION_ERROR', label);
  }

  // Valid unknown ID returns 404 for a manager; non-managers stay forbidden.
  const unknown = await call(ids.owner, 'POST', '/oneone-prep', { json: { report_id: randomUUID() } });
  assert.equal(unknown.status, 404, unknown.text);
  assert.equal(unknown.json?.code, 'NOT_FOUND');

  for (const viewer of [ids.member, ids.guest]) {
    const refused = await call(viewer, 'POST', '/oneone-prep', { json: { report_id: ids.report } });
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.json?.code, 'FORBIDDEN');
  }

  const created = await call(ids.owner, 'POST', '/oneone-prep', { json: { report_id: ids.report } });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(created.json?.prep, {
    id: 'test-prep', managerId: ids.owner, reportId: ids.report, workspace: orgId,
  });
});

test('saved preps follow current membership, including a role change during the write', { timeout: 30_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const prep = await seedPrep(ids.admin, { manager_notes: 'Keep these notes' });
  const list = (workspace = orgId) => call(ids.admin, 'GET', '/oneone-preps', undefined, workspace);
  const update = (id = prep, workspace = orgId) =>
    call(ids.admin, 'PATCH', '/oneone-preps/' + id, { json: { notes: 'New notes' } }, workspace);
  const original = await list();
  assert.equal(original.status, 200);
  assert.deepEqual(original.json.preps.map((row: { id: string }) => row.id), [prep]);
  const unknown = await update(randomUUID());
  assert.equal(unknown.status, 404);
  const role = (value: string, active = true) =>
    q('UPDATE org_members SET role = $3, is_active = $4 WHERE org_id = $1 AND user_id = $2', [orgId, ids.admin, value, active]);
  const holder = new pg.Client({ connectionString: url, statement_timeout: 10_000 });
  await holder.connect();
  let pending: ReturnType<typeof update> | undefined;
  try {
    // The request still says admin. A different workspace's admin role cannot authorize this prep.
    await q("INSERT INTO org_members(id, org_id, user_id, role) VALUES ($1, $2, $3, 'admin')", [randomUUID(), otherOrgId, ids.admin]);
    assert.deepEqual((await list(otherOrgId)).json, { preps: [] });
    assert.deepEqual(await update(prep, otherOrgId), unknown);
    for (const [value, active] of [['member', true], ['guest', true], ['admin', false]] as const) {
      await role(value, active);
      const hidden = await list();
      assert.equal(hidden.status, 200);
      assert.deepEqual(hidden.json, { preps: [] });
      assert.deepEqual(await update(), unknown);
    }
    await role('admin');
    assert.deepEqual((await list()).json, original.json);

    // The initial read sees the committed admin role. Commit the demotion once the write waits.
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
    await holder.query('BEGIN');
    await holder.query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, ids.admin]);
    let finished = false;
    pending = update().finally(() => { finished = true; });
    assert.ok(await waitForBlocked(pid, 1, () => finished), 'write should wait for the pending role change');
    await holder.query('COMMIT');
    assert.deepEqual(await pending, unknown);
    await role('admin');
    assert.deepEqual((await list()).json, original.json, 'all stored fields survived demotion unchanged');
    assert.equal((await update()).status, 200);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await pending;
    await role('admin');
    await q('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [otherOrgId, ids.admin]);
  }
});

test('PATCH /oneone-preps/:id validates input without a status enum or length cap and preserves clearing notes', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const initialContent = { summary: 'Weekly check-in', wins: ['Shipped parser'], manager_notes: 'Initial note' };
  const prepId = await seedPrep(ids.owner, initialContent);

  const badBodies: Array<[string, CallBody]> = [
    ['malformed JSON', { raw: '{not json' }],
    ['null JSON', { json: null }],
    ['array JSON', { json: [] }],
    ['empty update', { json: {} }],
    ['empty status', { json: { status: '' } }],
    ['blank status', { json: { status: '   ' } }],
    ['numeric status', { json: { status: 7 } }],
    ['null status', { json: { status: null } }],
    ['object status', { json: { status: { label: 'done' } } }],
    ['NUL in status', { json: { status: 'reviewed\u0000' } }],
    ['object notes', { json: { notes: { nested: true } } }],
    ['array notes', { json: { notes: ['note'] } }],
    ['numeric notes', { json: { notes: 123 } }],
    ['null notes', { json: { notes: null } }],
    ['incomplete Unicode in notes', { json: { notes: '\uD800' } }],
    ['NUL in notes', { json: { notes: 'first\u0000second' } }],
  ];
  for (const [label, body] of badBodies) {
    const res = await call(ids.owner, 'PATCH', `/oneone-preps/${prepId}`, body);
    assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`);
    assert.equal(res.json?.code, 'VALIDATION_ERROR', label);
  }

  // Stored prep remains untouched after every rejected payload.
  const { rows: [untouched] } = await q('SELECT status, prep_content FROM oneone_preps WHERE id = $1', [prepId]);
  assert.equal(untouched.status, 'generated');
  assert.deepEqual(untouched.prep_content, initialContent);

  // Guest, non-owner managers, and cross-org callers still get 404.
  for (const [viewer, viewerOrg] of [
    [ids.guest, orgId],
    [ids.admin, orgId],
    [ids.owner, otherOrgId],
  ] as const) {
    const malformed = await call(viewer, 'PATCH', `/oneone-preps/${prepId}`, { json: {} }, viewerOrg);
    assert.equal(malformed.status, 404, malformed.text);
    const denied = await call(viewer, 'PATCH', `/oneone-preps/${prepId}`, { json: { status: 'reviewed' } }, viewerOrg);
    assert.equal(denied.status, 404, denied.text);
    assert.equal(denied.json?.code, 'NOT_FOUND');
  }

  // Arbitrary nonblank status and long text with newlines/tabs are stored as-is without truncation.
  const longNotes = `${'Notes line with\ttab\n'.repeat(1200)}end`;
  const updated = await call(ids.owner, 'PATCH', `/oneone-preps/${prepId}`, {
    json: { status: 'custom-stage', notes: longNotes },
  });
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.json?.prep?.status, 'custom-stage');
  assert.equal(updated.json?.prep?.prep_content?.manager_notes, longNotes);
  assert.equal(updated.json?.prep?.prep_content?.summary, 'Weekly check-in');
  assert.deepEqual(updated.json?.prep?.prep_content?.wins, ['Shipped parser']);

  // Clearing notes with an empty string keeps other prep_content fields and status intact.
  const cleared = await call(ids.owner, 'PATCH', `/oneone-preps/${prepId}`, { json: { notes: '' } });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json?.prep?.status, 'custom-stage');
  assert.equal(cleared.json?.prep?.prep_content?.manager_notes, '');
  assert.equal(cleared.json?.prep?.prep_content?.summary, 'Weekly check-in');
  assert.deepEqual(cleared.json?.prep?.prep_content?.wins, ['Shipped parser']);
});

test('PATCH /oneone-preps/:id returns 404 when the row is deleted or reassigned before the write', { timeout: 30_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);

  // Case 1: row is deleted after the route's ownership read and before its UPDATE executes.
  const deletedPrepId = await seedPrep(ids.owner, { summary: 'Disappearing prep' });
  const holderA = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: 10_000 });
  await holderA.connect();
  try {
    const { rows: [{ pid }] } = await holderA.query('SELECT pg_backend_pid() AS pid');
    await holderA.query('BEGIN');
    await holderA.query('SELECT id FROM oneone_preps WHERE id = $1 FOR UPDATE', [deletedPrepId]);
    let early = false;
    const pending = call(ids.owner, 'PATCH', `/oneone-preps/${deletedPrepId}`, { json: { status: 'reviewed' } })
      .then((res) => { early = true; return res; });
    assert.equal(await waitForBlocked(pid, 1, () => early), true, 'PATCH write should wait behind the row lock');
    await holderA.query('DELETE FROM oneone_preps WHERE id = $1', [deletedPrepId]);
    await holderA.query('COMMIT');
    const res = await pending;
    assert.equal(res.status, 404, res.text);
    assert.equal(res.json?.code, 'NOT_FOUND');
  } finally {
    await holderA.query('ROLLBACK').catch(() => undefined);
    await holderA.end().catch(() => undefined);
  }

  // Case 2: row's manager_id changes after the route's read and before its UPDATE executes.
  const reassignedPrepId = await seedPrep(ids.owner, { summary: 'Reassigned prep' });
  const holderB = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: 10_000 });
  await holderB.connect();
  try {
    const { rows: [{ pid }] } = await holderB.query('SELECT pg_backend_pid() AS pid');
    await holderB.query('BEGIN');
    await holderB.query('SELECT id FROM oneone_preps WHERE id = $1 FOR UPDATE', [reassignedPrepId]);
    let early = false;
    const pending = call(ids.owner, 'PATCH', `/oneone-preps/${reassignedPrepId}`, { json: { status: 'stale-write' } })
      .then((res) => { early = true; return res; });
    assert.equal(await waitForBlocked(pid, 1, () => early), true, 'PATCH write should wait behind the row lock');
    await holderB.query('UPDATE oneone_preps SET manager_id = $2 WHERE id = $1', [reassignedPrepId, ids.admin]);
    await holderB.query('COMMIT');
    const res = await pending;
    assert.equal(res.status, 404, res.text);
    assert.equal(res.json?.code, 'NOT_FOUND');
    const { rows: [stored] } = await q('SELECT manager_id, status FROM oneone_preps WHERE id = $1', [reassignedPrepId]);
    assert.equal(stored.manager_id, ids.admin);
    assert.equal(stored.status, 'generated');
  } finally {
    await holderB.query('ROLLBACK').catch(() => undefined);
    await holderB.end().catch(() => undefined);
  }
});

test('PATCH /settings preserves defaults, omitted fields, 0, false, and member access', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const badBodies: Array<[string, CallBody]> = [
    ['malformed JSON', { raw: '{not json' }],
    ['null JSON', { json: null }],
    ['NUL in frequency', { json: { team_pulse_frequency: 'daily\u0000' } }],
    ['bad threshold', { json: { overload_threshold: 'lots' } }],
    ['bad flag', { json: { weekly_digest_enabled: 'yes' } }],
  ];
  for (const [label, body] of badBodies) {
    const res = await call(ids.member, 'PATCH', '/settings', body);
    assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`);
    assert.equal(res.json?.code, 'VALIDATION_ERROR', label);
  }
  const { rows: [{ count: beforeCount }] } = await q(
    'SELECT count(*)::int AS count FROM manager_settings WHERE org_id = $1 AND user_id = $2',
    [orgId, ids.member],
  );
  assert.equal(beforeCount, 0);

  // First save as a regular member keeps explicit 0 and false and applies schema defaults to omitted columns.
  const first = await call(ids.member, 'PATCH', '/settings', {
    json: { overload_threshold: 0, weekly_digest_enabled: false },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json?.settings?.overload_threshold, 0);
  assert.equal(first.json?.settings?.weekly_digest_enabled, false);
  assert.equal(first.json?.settings?.team_pulse_frequency, 'daily');
  assert.equal(first.json?.settings?.oneone_prep_enabled, true);
  assert.equal(first.json?.settings?.burnout_alerts_enabled, true);
  assert.equal(first.json?.settings?.blocked_threshold_hours, 24);

  // Second save updates only supplied fields (including 0 and false) and preserves prior values.
  const second = await call(ids.member, 'PATCH', '/settings', {
    json: { blocked_threshold_hours: 0, oneone_prep_enabled: false },
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json?.settings?.overload_threshold, 0);
  assert.equal(second.json?.settings?.weekly_digest_enabled, false);
  assert.equal(second.json?.settings?.blocked_threshold_hours, 0);
  assert.equal(second.json?.settings?.oneone_prep_enabled, false);
  assert.equal(second.json?.settings?.burnout_alerts_enabled, true);
  assert.equal(second.json?.settings?.team_pulse_frequency, 'daily');

  // Empty update preserves existing row and GET returns the persisted settings.
  const noop = await call(ids.member, 'PATCH', '/settings', { json: {} });
  assert.equal(noop.status, 200, noop.text);
  assert.equal(noop.json?.settings?.overload_threshold, 0);
  assert.equal(noop.json?.settings?.blocked_threshold_hours, 0);
  assert.equal(noop.json?.settings?.oneone_prep_enabled, false);

  const fetched = await call(ids.member, 'GET', '/settings');
  assert.equal(fetched.status, 200, fetched.text);
  assert.equal(fetched.json?.settings?.overload_threshold, 0);
  assert.equal(fetched.json?.settings?.blocked_threshold_hours, 0);
  assert.equal(fetched.json?.settings?.oneone_prep_enabled, false);
  assert.equal(fetched.json?.settings?.weekly_digest_enabled, false);
  assert.equal(fetched.json?.settings?.burnout_alerts_enabled, true);
  assert.equal(fetched.json?.settings?.team_pulse_frequency, 'daily');
});

test('PATCH /settings handles concurrent initial saves atomically and retains both disjoint edits', { timeout: 30_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);

  // Use a member with no existing manager_settings row so both concurrent saves race on initial creation.
  const targetUser = ids.report;
  const { rows: [{ count: initialCount }] } = await q(
    'SELECT count(*)::int AS count FROM manager_settings WHERE org_id = $1 AND user_id = $2',
    [orgId, targetUser],
  );
  assert.equal(initialCount, 0);

  const locker = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: 10_000 });
  await locker.connect();
  try {
    const { rows: [{ pid }] } = await locker.query('SELECT pg_backend_pid() AS pid');
    await locker.query('BEGIN');
    // SHARE ROW EXCLUSIVE allows plain SELECTs through while holding back INSERT/UPDATE writes
    // until both concurrent requests are queued at the write boundary.
    await locker.query('LOCK TABLE manager_settings IN SHARE ROW EXCLUSIVE MODE');

    let settledEarly = false;
    const saveA = call(targetUser, 'PATCH', '/settings', {
      json: { overload_threshold: 0, weekly_digest_enabled: false },
    }).then((res) => { settledEarly = true; return res; });
    const saveB = call(targetUser, 'PATCH', '/settings', {
      json: { blocked_threshold_hours: 12, burnout_alerts_enabled: false, team_pulse_frequency: 'weekly' },
    }).then((res) => { settledEarly = true; return res; });

    assert.equal(await waitForBlocked(pid, 2, () => settledEarly), true, 'both initial saves should reach the table lock');
    await locker.query('COMMIT');

    const [resA, resB] = await Promise.all([saveA, saveB]);
    assert.equal(resA.status, 200, resA.text);
    assert.equal(resB.status, 200, resB.text);
  } finally {
    await locker.query('ROLLBACK').catch(() => undefined);
    await locker.end().catch(() => undefined);
  }

  const { rows } = await q(
    `SELECT team_pulse_frequency, oneone_prep_enabled, burnout_alerts_enabled,
            overload_threshold, blocked_threshold_hours, weekly_digest_enabled
     FROM manager_settings
     WHERE org_id = $1 AND user_id = $2`,
    [orgId, targetUser],
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    team_pulse_frequency: 'weekly',
    oneone_prep_enabled: true,
    burnout_alerts_enabled: false,
    overload_threshold: 0,
    blocked_threshold_hours: 12,
    weekly_digest_enabled: false,
  });
});

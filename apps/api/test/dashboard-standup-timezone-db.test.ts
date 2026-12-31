/**
 * The daily standup is generated once per workspace day in the workspace's
 * timezone (standup-automation.ts), storing `standups.date = now` and
 * `raw_data.date_key`. Home (GET /api/dashboard) finds it by that day as well
 * as by the viewer's own, so a teammate in New York sees the standup generated
 * at 9:00 AM IST, as POST /api/dashboard/standup tells them.
 *
 * Run:
 *   DEFT_TEST_DATABASE_URL=... npx tsx --test test/dashboard-standup-timezone-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';
import pg from 'pg';

const actualSocket = await import('../src/socket.js');
mock.module(new URL('../src/socket.ts', import.meta.url).href, {
  namedExports: {
    ...actualSocket,
    getIO: () => ({ to: () => ({ emit: () => true }) }),
  },
});
const actualRunner = await import('../src/lib/agent-runner.js');
mock.module(new URL('../src/lib/agent-runner.ts', import.meta.url).href, {
  namedExports: {
    ...actualRunner,
    runAgentQuery: async () => { throw new Error('standup tests must not call a model'); },
  },
});
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, {
  namedExports: {
    ...actualAiConfig,
    resolveReasonProvider: async () => ({ provider: 'anthropic', apiKey: null }),
  },
});

const { Hono } = await import('hono');
const { closeDb } = await import('../src/lib/db.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { generateDailyStandup } = await import('../src/lib/standup-automation.js');
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');

const dbUrl = safeTestDatabaseUrl();
const skip = !dbUrl;

test('Home shows today’s workspace standup to a teammate in New York when the workspace runs in Asia/Kolkata', { skip, timeout: 60_000 }, async (t) => {
  const c = new pg.Client({ connectionString: dbUrl! });
  await c.connect();
  const org = randomUUID();
  const indiaMember = randomUUID();
  const nyMember = randomUUID();
  const space = randomUUID();
  const project = randomUUID();
  const taskId = randomUUID();
  try {
    await c.query(
      `INSERT INTO orgs(id, name, slug, timezone, created_at) VALUES ($1, $1, $1, 'Asia/Kolkata', '2026-12-01T00:00:00Z')`,
      [org],
    );
    for (const [id, name, tz] of [
      [indiaMember, 'Rohan Verma', 'Asia/Kolkata'],
      [nyMember, 'Maya Brooks', 'America/New_York'],
    ] as const) {
      await c.query(`INSERT INTO users(id, email, name, timezone) VALUES ($1, $1 || '@test.local', $2, $3)`, [id, name, tz]);
      await c.query(`INSERT INTO org_members(id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), org, id]);
    }
    await c.query(
      `INSERT INTO spaces(id, org_id, name, type, is_default, created_by) VALUES ($1, $2, 'general', 'public', true, $3)`,
      [space, org, indiaMember],
    );
    await c.query(`INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'Release', 'REL')`, [project, org]);
    await c.query(
      `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id, updated_at)
       VALUES ($1, $2, $3, 1, 'Check holiday billing run', 'in_progress', $4, $4, '2027-01-01T03:00:00Z')`,
      [taskId, org, project, indiaMember],
    );

    // 2027-01-01 09:00 IST = 2027-01-01T03:30:00Z: the workspace's daily standup runs.
    const generated = await generateDailyStandup({
      orgId: org,
      requestedByUserId: indiaMember,
      now: new Date('2027-01-01T03:30:00.000Z'),
    });
    assert.ok(generated.standup, 'standup was generated for 2027-01-01 in Asia/Kolkata');

    // 2027-01-01 09:00 EST in New York = 2027-01-01T14:00:00Z (19:30 IST — still 2027-01-01 in both zones).
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T14:00:00.000Z') });

    const app = new Hono();
    app.use('*', async (ctx, next) => {
      const uid = ctx.req.header('x-user-id')!;
      ctx.set('user', { id: uid, email: `${uid}@test.local`, org_id: org, sid: 'sid', role: 'member' });
      await next();
    });
    app.route('/api/dashboard', dashboardRoutes);

    // Clicking "Generate standup" from New York confirms today's standup already exists.
    const postRes = await app.request('/api/dashboard/standup', {
      method: 'POST',
      headers: { 'x-user-id': nyMember },
    });
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json() as { standup: { summary: string } | null; already_existed: boolean };
    assert.equal(postBody.already_existed, true);
    assert.ok(postBody.standup?.summary.includes('REL-1'));

    // Opening Home from India sees it; opening Home from New York on the same calendar day must also see it.
    const indiaRes = await app.request('/api/dashboard?tz=Asia/Kolkata', { headers: { 'x-user-id': indiaMember } });
    assert.equal(indiaRes.status, 200);
    const indiaBody = await indiaRes.json() as { standup: { summary: string } | null };
    assert.ok(indiaBody.standup?.summary.includes('REL-1'), 'teammate in Asia/Kolkata sees today’s standup');

    const nyRes = await app.request('/api/dashboard?tz=America/New_York', { headers: { 'x-user-id': nyMember } });
    assert.equal(nyRes.status, 200);
    const nyBody = await nyRes.json() as { standup: { summary: string } | null };
    assert.ok(
      nyBody.standup?.summary.includes('REL-1'),
      `teammate in America/New_York should see today’s workspace standup, got ${JSON.stringify(nyBody.standup)}`,
    );

    // A newer one that only its author may read does not stand in the way, and is not shown.
    await c.query(
      `INSERT INTO standups(id, org_id, date, generated_by, summary, raw_data, created_at)
       VALUES ($1, $2, '2027-01-01T03:40:00Z', $3, 'For Rohan alone', '{"date_key":"2027-01-01"}'::jsonb, now() + interval '1 day')`,
      [randomUUID(), org, indiaMember],
    );
    const readable = await (await app.request('/api/dashboard?tz=America/New_York', { headers: { 'x-user-id': nyMember } })).json() as { standup: { summary: string } | null };
    assert.ok(readable.standup?.summary.includes('REL-1'), `the newest standup a person may read is shown, got ${JSON.stringify(readable.standup)}`);
    const own = await (await app.request('/api/dashboard?tz=Asia/Kolkata', { headers: { 'x-user-id': indiaMember } })).json() as { standup: { summary: string } | null };
    assert.equal(own.standup?.summary, 'For Rohan alone');
    await c.query(`DELETE FROM standups WHERE org_id = $1 AND summary = 'For Rohan alone'`, [org]);

    // Older standup rows without raw_data.date_key still match by date within the workspace's day.
    await c.query(
      `UPDATE standups SET raw_data = jsonb_build_object('audience', 'workspace_members') WHERE org_id = $1`,
      [org],
    );
    const legacyNyRes = await app.request('/api/dashboard?tz=America/New_York', { headers: { 'x-user-id': nyMember } });
    assert.equal(legacyNyRes.status, 200);
    const legacyNyBody = await legacyNyRes.json() as { standup: { summary: string } | null };
    assert.ok(
      legacyNyBody.standup?.summary.includes('REL-1'),
      `legacy row without date_key should still show via workspace day bounds, got ${JSON.stringify(legacyNyBody.standup)}`,
    );

    // A standup stored in the viewer's own day (outside the workspace's current day) stays visible too.
    await c.query(`DELETE FROM standups WHERE org_id = $1`, [org]);
    await c.query(
      `INSERT INTO standups(id, org_id, date, generated_by, summary, raw_data)
       VALUES ($1, $2, '2027-01-01T19:00:00Z', $3, 'Viewer-day standup', '{"audience":"workspace_members","date_key":"2027-01-02"}'::jsonb)`,
      [randomUUID(), org, nyMember],
    );
    const viewerDayRes = await app.request('/api/dashboard?tz=America/New_York', { headers: { 'x-user-id': nyMember } });
    assert.equal(viewerDayRes.status, 200);
    const viewerDayBody = await viewerDayRes.json() as { standup: { summary: string } | null };
    assert.equal(viewerDayBody.standup?.summary, 'Viewer-day standup');
  } finally {
    t.mock.timers.reset();
    for (const q of [
      'DELETE FROM messages WHERE org_id = $1',
      'DELETE FROM standups WHERE org_id = $1',
      'DELETE FROM automation_runs WHERE org_id = $1',
      'DELETE FROM tasks WHERE org_id = $1',
      'DELETE FROM projects WHERE org_id = $1',
      'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)',
      'DELETE FROM spaces WHERE org_id = $1',
      'DELETE FROM org_members WHERE org_id = $1',
      'DELETE FROM orgs WHERE id = $1',
    ]) {
      await c.query(q, [org]).catch(() => undefined);
    }
    await c.query('DELETE FROM users WHERE id = ANY($1)', [[indiaMember, nyMember]]).catch(() => undefined);
    await c.end();
    await closeDb();
  }
});

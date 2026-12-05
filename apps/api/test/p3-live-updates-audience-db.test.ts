import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

after(async () => {
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

type Role = 'owner' | 'admin' | 'member' | 'guest';

async function waitFor(cond: () => boolean, label: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(cond(), `timed out waiting for: ${label}`);
}

test('P3 (007, N1): user:status_changed follows people visibility + actor tabs; task:agent_progress gates step_description/error by visibleTaskSql for all roles', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');

  const [{ setupSocket, getIO, emitTaskAgentProgress }, { userStatusRoutes }] = await Promise.all([
    import('../src/socket.js'),
    import('../src/routes/user-status.js'),
  ]);

  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();

  const run = randomUUID().slice(0, 8);
  const orgId = randomUUID();

  const actorMember = randomUUID();
  const namedMember = randomUUID();
  const unnamedOwner = randomUUID();
  const unnamedAdmin = randomUUID();
  const unnamedMember = randomUUID();
  const sharedGuest = randomUUID();
  const unsharedGuest = randomUUID();
  const namedGuest = randomUUID();
  const inactiveAgent = randomUUID();

  const roles: Record<string, Role> = {
    [actorMember]: 'member',
    [namedMember]: 'member',
    [unnamedOwner]: 'owner',
    [unnamedAdmin]: 'admin',
    [unnamedMember]: 'member',
    [sharedGuest]: 'guest',
    [unsharedGuest]: 'guest',
    [namedGuest]: 'guest',
    [inactiveAgent]: 'member',
  };

  const sharedSpaceId = randomUUID();
  const isolatedGuestSpaceId = randomUUID();
  const projectId = randomUUID();
  const restrictedTaskId = randomUUID();
  const openTaskId = randomUUID();

  const statusApp = new Hono();
  statusApp.use('*', async (ctx, next) => {
    const raw = ctx.req.header('x-test-user');
    if (raw) ctx.set('user', JSON.parse(raw));
    await next();
  });
  statusApp.route('/api/users', userStatusRoutes);

  const server = createServer();
  let sockets: ReturnType<typeof setupSocket> | null = null;
  const clients: any[] = [];

  try {
    await c.query(
      `INSERT INTO orgs (id, name, slug, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())`,
      [orgId, `P3 Live Org ${run}`, `p3-live-org-${run}`],
    );

    for (const [id, role] of Object.entries(roles)) {
      const isAgent = id === inactiveAgent;
      await c.query(
        `INSERT INTO users (id, email, name, kind, is_agent, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [id, `p3-${id}@test.local`, `P3 User ${id.slice(0, 6)}`, isAgent ? 'agent' : 'human', isAgent],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active, joined_at)
         VALUES ($1, $2, $3, $4, true, NOW())`,
        [randomUUID(), orgId, id, role],
      );
    }

    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_archived, created_at, updated_at)
       VALUES
         ($1, $3, $4, 'private', false, NOW(), NOW()),
         ($2, $3, $5, 'private', false, NOW(), NOW())`,
      [sharedSpaceId, isolatedGuestSpaceId, orgId, `P3 Shared ${run}`, `P3 Isolated ${run}`],
    );

    // sharedGuest shares sharedSpaceId with actorMember; unsharedGuest only belongs to isolatedGuestSpaceId
    for (const [spaceId, userId] of [
      [sharedSpaceId, actorMember],
      [sharedSpaceId, sharedGuest],
      [isolatedGuestSpaceId, unsharedGuest],
    ] as const) {
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
         VALUES ($1, $2, $3, false, 'all', NOW())`,
        [randomUUID(), spaceId, userId],
      );
    }

    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, 'P3T', false, NOW(), NOW())`,
      [projectId, orgId, `P3 Project ${run}`],
    );

    // Restricted task names ONLY namedMember (created_by) and namedGuest (assignee_id).
    // Open task is unrestricted in projectId (not linked to unsharedGuest's space).
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, title, number, status, priority, created_by, assignee_id, metadata, is_deleted, created_at, updated_at)
       VALUES
         ($1, $3, $4, $5, 1, 'in_progress', 'p1', $7, $8, '{"visibility":"restricted"}'::jsonb, false, NOW(), NOW()),
         ($2, $3, $4, $6, 2, 'todo', 'p2', $7, NULL, '{}'::jsonb, false, NOW(), NOW())`,
      [
        restrictedTaskId,
        openTaskId,
        orgId,
        projectId,
        `Restricted Task ${run}`,
        `Open Task ${run}`,
        namedMember,
        namedGuest,
      ],
    );

    const exp = Math.floor(Date.now() / 1000) + 600;
    const tokenUsers: Record<string, { id: string; sid: string }> = {
      actorTab1: { id: actorMember, sid: `p3-actor-1-${run}` },
      actorTab2: { id: actorMember, sid: `p3-actor-2-${run}` },
      guestActorTab1: { id: unsharedGuest, sid: `p3-gactor-1-${run}` },
      guestActorTab2: { id: unsharedGuest, sid: `p3-gactor-2-${run}` },
      sharedGuest: { id: sharedGuest, sid: `p3-shared-guest-${run}` },
      namedMember: { id: namedMember, sid: `p3-named-mem-${run}` },
      namedGuest: { id: namedGuest, sid: `p3-named-guest-${run}` },
      unnamedOwner: { id: unnamedOwner, sid: `p3-owner-${run}` },
      unnamedAdmin: { id: unnamedAdmin, sid: `p3-admin-${run}` },
      unnamedMember: { id: unnamedMember, sid: `p3-member-${run}` },
      inactiveAgent: { id: inactiveAgent, sid: `p3-inactive-agent-${run}` },
    };

    sockets = setupSocket(server, {
      verifyAccess: async (token: string) => {
        const entry = tokenUsers[token];
        if (!entry) throw new Error(`unknown token ${token}`);
        return {
          id: entry.id,
          org_id: orgId,
          email: `p3-${entry.id}@test.local`,
          sid: entry.sid,
          exp,
        } as any;
      },
      requireMembership: async (_orgId: string, userId: string) => ({ role: roles[userId] }) as any,
      getSpaceAccess: async () => undefined,
      recordLastSeen: () => {},
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const openClient = async (token: string) => {
      const client = connectSocket(`http://127.0.0.1:${port}`, {
        auth: { token },
        transports: ['websocket'],
        reconnection: false,
      });
      clients.push(client);
      const events: Array<{ event: string; data: any }> = [];
      client.onAny((event: string, data: unknown) => events.push({ event, data }));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`presence:init timed out for ${token}`)), 5_000);
        client.once('presence:init', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return events;
    };

    const actorTab1 = await openClient('actorTab1');
    const actorTab2 = await openClient('actorTab2');
    const guestTab1 = await openClient('guestActorTab1');
    const guestTab2 = await openClient('guestActorTab2');
    const sharedGuestEvents = await openClient('sharedGuest');
    const namedMemberEvents = await openClient('namedMember');
    const namedGuestEvents = await openClient('namedGuest');
    const ownerEvents = await openClient('unnamedOwner');
    const adminEvents = await openClient('unnamedAdmin');
    const memberEvents = await openClient('unnamedMember');
    const inactiveAgentEvents = await openClient('inactiveAgent');

    // Deactivate the agent's org membership while its socket stays connected
    await c.query(
      `UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`,
      [orgId, inactiveAgent],
    );

    // ─── 1. user:status_changed (007) ─────────────────────────────────────
    const secretStatus = `CANARY-STATUS-PRIVATE-${run}`;
    const patchRes = await statusApp.request('/api/users/status', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-test-user': JSON.stringify({ id: actorMember, org_id: orgId, role: 'member' }),
      },
      body: JSON.stringify({ emoji: '🔒', text: secretStatus }),
    });
    assert.equal(patchRes.status, 200);

    await waitFor(
      () =>
        actorTab1.some((e) => e.event === 'user:status_changed' && e.data?.status_text === secretStatus) &&
        actorTab2.some((e) => e.event === 'user:status_changed' && e.data?.status_text === secretStatus) &&
        ownerEvents.some((e) => e.event === 'user:status_changed' && e.data?.status_text === secretStatus) &&
        sharedGuestEvents.some((e) => e.event === 'user:status_changed' && e.data?.status_text === secretStatus),
      'status_changed delivered to actor tabs, org members, and shared guest',
    );
    await new Promise((r) => setTimeout(r, 300));

    // Actor's second tab must get exactly 1 copy (no duplicate emit)
    assert.equal(
      actorTab2.filter((e) => e.event === 'user:status_changed' && e.data?.status_text === secretStatus).length,
      1,
      'actor second tab receives exactly one user:status_changed event',
    );
    // Unshared guest must NOT see actorMember's status change at all
    assert.equal(
      guestTab1.some((e) => e.event === 'user:status_changed' && e.data?.user_id === actorMember),
      false,
      'unshared guest must NOT receive user:status_changed for hidden member',
    );
    assert.ok(
      !JSON.stringify(guestTab1).includes(secretStatus),
      'unshared guest payload must never contain secretStatus',
    );

    // Guest actor updating their own status: their own second tab + org members receive it; unrelated guest does not
    const guestStatus = `CANARY-GUEST-STATUS-${run}`;
    const guestPatch = await statusApp.request('/api/users/status', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-test-user': JSON.stringify({ id: unsharedGuest, org_id: orgId, role: 'guest' }),
      },
      body: JSON.stringify({ emoji: '👋', text: guestStatus }),
    });
    assert.equal(guestPatch.status, 200);

    await waitFor(
      () =>
        guestTab1.some((e) => e.event === 'user:status_changed' && e.data?.status_text === guestStatus) &&
        guestTab2.some((e) => e.event === 'user:status_changed' && e.data?.status_text === guestStatus) &&
        memberEvents.some((e) => e.event === 'user:status_changed' && e.data?.status_text === guestStatus),
      'guest status_changed delivered to both guest actor tabs and org members',
    );
    await new Promise((r) => setTimeout(r, 300));

    assert.equal(
      sharedGuestEvents.some((e) => e.event === 'user:status_changed' && e.data?.user_id === unsharedGuest),
      false,
      'unrelated guest must NOT receive unsharedGuest status change',
    );

    // ─── 2. task:agent_progress (N1) ──────────────────────────────────────
    const secretStep = `CANARY-RESTRICTED-STEP-${run}`;
    const secretError = `CANARY-RESTRICTED-ERROR-${run}`;
    getIO()!.to(`org:${orgId}`).emit('task:agent_progress', {
      task_id: restrictedTaskId,
      agent_employee_id: null,
      step_index: 1,
      total_steps: 4,
      status: 'failed',
      step_description: secretStep,
      error: secretError,
    });

    await waitFor(
      () =>
        namedMemberEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId) &&
        namedGuestEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId) &&
        ownerEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId) &&
        adminEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId) &&
        memberEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId),
      'restricted task:agent_progress routed to readers and org members',
    );
    await new Promise((r) => setTimeout(r, 300));

    // Readers of the restricted task (member AND named guest) receive full step_description + error
    for (const [label, evs] of [
      ['namedMember', namedMemberEvents],
      ['namedGuest', namedGuestEvents],
    ] as const) {
      const hit = evs.find((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId);
      assert.ok(hit, `${label} should receive restricted task:agent_progress`);
      assert.equal(hit.data.step_description, secretStep, `${label} should see step_description`);
      assert.equal(hit.data.error, secretError, `${label} should see error`);
      assert.equal(hit.data.status, 'failed');
    }

    // Unnamed owner, admin, and member get ids-and-status-only (NO step_description, NO error!)
    for (const [label, evs] of [
      ['unnamedOwner', ownerEvents],
      ['unnamedAdmin', adminEvents],
      ['unnamedMember', memberEvents],
    ] as const) {
      const hit = evs.find((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId);
      assert.ok(hit, `${label} should receive ids-and-status-only task:agent_progress`);
      assert.equal(hit.data.task_id, restrictedTaskId);
      assert.equal(hit.data.status, 'failed');
      assert.equal(hit.data.step_index, 1);
      assert.equal(hit.data.total_steps, 4);
      assert.equal(hit.data.step_description, undefined, `${label} must NOT receive step_description on restricted task`);
      assert.equal(hit.data.error, undefined, `${label} must NOT receive error on restricted task`);
      assert.ok(!JSON.stringify(hit.data).includes(secretStep), `${label} leaked secretStep`);
      assert.ok(!JSON.stringify(hit.data).includes(secretError), `${label} leaked secretError`);
    }

    // Unnamed guest receives NOTHING AT ALL for restricted task
    assert.equal(
      guestTab1.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === restrictedTaskId),
      false,
      'unnamed guest must NOT receive restricted task:agent_progress',
    );
    assert.ok(!JSON.stringify(guestTab1).includes(restrictedTaskId), 'unnamed guest leaked restrictedTaskId');

    // Positive control: unrestricted task still delivers step_description + error to org members, nothing to unrelated guest
    const openStep = `OPEN-STEP-${run}`;
    getIO()!.to(`org:${orgId}`).emit('task:agent_progress', {
      task_id: openTaskId,
      agent_employee_id: null,
      step_index: 0,
      total_steps: 2,
      status: 'started',
      step_description: openStep,
    });

    await waitFor(
      () => memberEvents.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === openTaskId),
      'open task:agent_progress delivered to org member',
    );
    await new Promise((r) => setTimeout(r, 300));

    const openHit = memberEvents.find((e) => e.event === 'task:agent_progress' && e.data?.task_id === openTaskId);
    assert.equal(openHit!.data.step_description, openStep, 'member should still see step_description on unrestricted task');
    assert.equal(
      guestTab1.some((e) => e.event === 'task:agent_progress' && e.data?.task_id === openTaskId),
      false,
      'unrelated guest must NOT receive open task in unlinked project',
    );
    // Also verify DND and DELETE /api/users/status follow the exact same people-visibility rule
    const dndRes = await statusApp.request('/api/users/dnd', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-test-user': JSON.stringify({ id: actorMember, org_id: orgId, role: 'member' }),
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(dndRes.status, 200);
    await waitFor(
      () => sharedGuestEvents.some((e) => e.event === 'user:status_changed' && e.data?.dnd === true),
      'shared guest receives DND status change',
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      guestTab1.some((e) => e.event === 'user:status_changed' && e.data?.user_id === actorMember),
      false,
      'unshared guest must NOT receive actorMember DND status change',
    );

    const clearRes = await statusApp.request('/api/users/status', {
      method: 'DELETE',
      headers: {
        'x-test-user': JSON.stringify({ id: actorMember, org_id: orgId, role: 'member' }),
      },
    });
    assert.equal(clearRes.status, 200);
    await waitFor(
      () => sharedGuestEvents.some((e) => e.event === 'user:status_changed' && e.data?.user_id === actorMember && e.data?.status_text === null),
      'shared guest receives cleared status change',
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      guestTab1.some((e) => e.event === 'user:status_changed' && e.data?.user_id === actorMember),
      false,
      'unshared guest must NOT receive cleared status change',
    );

    // Direct helper emitTaskAgentProgress parity check on open task
    const openStep2 = `OPEN-DIRECT-STEP-${run}`;
    emitTaskAgentProgress(orgId, {
      task_id: openTaskId,
      agent_employee_id: null,
      step_index: 1,
      total_steps: 2,
      status: 'completed',
      step_description: openStep2,
    });
    await waitFor(
      () => memberEvents.some((e) => e.event === 'task:agent_progress' && e.data?.step_description === openStep2),
      'direct emitTaskAgentProgress reaches org member on open task',
    );
    await new Promise((r) => setTimeout(r, 200));

    // Deactivated agent with a retained socket must receive neither user:status_changed nor task:agent_progress
    assert.equal(
      inactiveAgentEvents.some((e) => e.event === 'user:status_changed' || e.event === 'task:agent_progress'),
      false,
      'inactive agent with retained socket must not receive status or task progress events',
    );
  } finally {
    for (const client of clients) client.close();
    if (sockets) {
      await new Promise<void>((resolve) => sockets!.close(() => resolve()));
    }
    await c.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[sharedSpaceId, isolatedGuestSpaceId]]);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [Object.keys(roles)]);
    await c.end();
  }
});

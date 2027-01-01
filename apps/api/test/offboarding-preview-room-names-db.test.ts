/**
 * W1-MEMBERS-004 (release 162): the offboarding preview names only the rooms
 * and open tasks the viewing owner/admin can read; the rest are counts by
 * type. The hand-over (replacement for every open primary task, led project
 * and led team) still covers the hidden ones.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), leaver: randomUUID(), other: randomUUID(), replacement: randomUUID() };
const roleOf: Record<string, string> = {
  [people.owner]: 'owner', [people.admin]: 'admin', [people.leaver]: 'member', [people.other]: 'member', [people.replacement]: 'member',
};
const rooms = {
  publicRoom: randomUUID(), sharedPrivate: randomUUID(), sharedDm: randomUUID(),
  hiddenPrivate: randomUUID(), hiddenPrivate2: randomUUID(), hiddenDm: randomUUID(), hiddenGroupDm: randomUUID(), hiddenAgent: randomUUID(),
};
const project = randomUUID();
const taskIds = { open: randomUUID(), restricted: randomUUID(), done: randomUUID() };
const nameOf = (id: string) => `offboard-room-${id}`;
const titleOf = (id: string) => `offboard-task-${id}`;
let client: pg.Client | undefined;
let routes: Hono;

before(async () => {
  if (!url) return;
  assert.equal(process.env.DATABASE_URL, url);
  await ensureTwoStepTables(url);
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Offboarding names', $2)`, [org, `offboard-${org}`]);
  for (const id of Object.values(people)) {
    await client.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`, [id, `${id}@example.test`, `person-${id}`]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`, [randomUUID(), org, id, roleOf[id]]);
  }
  // Viewers (owner and admin) share the public room, one private room and one DM with the leaver.
  const viewerRooms = [rooms.publicRoom, rooms.sharedPrivate, rooms.sharedDm];
  const types: Record<string, string> = {
    [rooms.publicRoom]: 'public', [rooms.sharedPrivate]: 'private', [rooms.sharedDm]: 'dm',
    [rooms.hiddenPrivate]: 'private', [rooms.hiddenPrivate2]: 'private', [rooms.hiddenDm]: 'dm', [rooms.hiddenGroupDm]: 'group_dm', [rooms.hiddenAgent]: 'agent_conversation',
  };
  for (const [id, type] of Object.entries(types)) {
    await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)`, [id, org, nameOf(id), type, people.leaver]);
    const members = [people.leaver, people.other, ...(viewerRooms.includes(id) ? [people.owner, people.admin] : [])];
    for (const user of members) await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [randomUUID(), id, user]);
  }
  await client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Open project', $3, $4)`,
    [project, org, `P${project.slice(0, 6)}`.toUpperCase(), people.other]);
  const insertTask = (id: string, status: string, metadata: Record<string, unknown>, number: number) => client!.query(
    `INSERT INTO tasks (id, org_id, project_id, title, status, priority, assignee_id, created_by, number, metadata)
     VALUES ($1, $2, $3, $4, $5, 'p2', $6, $7, $8, $9)`,
    [id, org, project, titleOf(id), status, people.leaver, people.other, number, JSON.stringify(metadata)]);
  await insertTask(taskIds.open, 'todo', {}, 1);
  // A restricted task created by another member, assigned to the leaver: the viewers are not named on it.
  await insertTask(taskIds.restricted, 'in_progress', { visibility: 'restricted' }, 2);
  await insertTask(taskIds.done, 'done', {}, 3);
  const { memberRoutes } = await import('../src/routes/members.js');
  routes = memberRoutes;
});

after(async () => {
  if (!client) return;
  try {
    await client.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [org]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(people)]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  } finally {
    await client.end();
  }
});

async function preview(viewer: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: org, email: `${viewer}@example.test`, sid: 'offboard-test', role: roleOf[viewer] } as never);
    await next();
  });
  app.route('/api/members', routes);
  const response = await app.request(`/api/members/${people.leaver}/offboarding-preview`);
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

const hiddenRooms = [rooms.hiddenPrivate, rooms.hiddenPrivate2, rooms.hiddenDm, rooms.hiddenGroupDm, rooms.hiddenAgent];

for (const role of ['owner', 'admin'] as const) {
  const viewer = people[role];

  test(`${role}: preview names only the leaver's rooms the viewer can read and counts the rest by type`, { skip: !url }, async () => {
    const body = await preview(viewer);
    const listed = body.revoke_now.spaces.map((space: { id: string }) => space.id).sort();
    assert.deepEqual(listed, [rooms.publicRoom, rooms.sharedPrivate, rooms.sharedDm].sort());
    const text = JSON.stringify(body);
    for (const id of hiddenRooms) {
      assert.equal(text.includes(nameOf(id)), false, `no name of an unreadable room (${id})`);
      assert.equal(text.includes(id), false, `no id of an unreadable room (${id})`);
    }
    assert.deepEqual(body.revoke_now.hidden_spaces, { private: 2, dm: 1, group_dm: 1, agent_conversation: 1 });
    assert.equal(body.counts.spaces, 8, 'the total still counts every room access ends for');
    assert.equal(body.counts.hidden_spaces, 5);
  });

  test(`${role}: preview lists only open tasks the viewer can see and counts the rest`, { skip: !url }, async () => {
    const body = await preview(viewer);
    const listed = body.needs_reassignment.primary_open_tasks.map((task: { id: string }) => task.id);
    assert.deepEqual(listed, [taskIds.open]);
    assert.equal(JSON.stringify(body).includes(titleOf(taskIds.restricted)), false, 'no title of a hidden task');
    assert.equal(body.needs_reassignment.hidden_primary_open_tasks, 1);
    assert.equal(body.counts.primary_open_tasks, 2, 'the hand-over count covers every open primary task');
  });
}

async function removeMember(leaver: string, replacement: string | null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: people.owner, org_id: org, email: `${people.owner}@example.test`, sid: 'offboard-test', role: 'owner' } as never);
    await next();
  });
  app.route('/api/members', routes);
  return app.request(`/api/members/${leaver}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ replacement_user_id: replacement }),
  });
}

test('handoff moves hidden tasks and only channels the replacement already belongs to', { skip: !url }, async () => {
  const joined = [rooms.publicRoom, rooms.hiddenPrivate, rooms.sharedDm, rooms.hiddenGroupDm, rooms.hiddenAgent];
  for (const room of joined) {
    await client!.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, people.replacement]);
  }
  const response = await removeMember(people.leaver, people.replacement);
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.receipt.reassigned.primary_open_tasks, 2);
  assert.equal(JSON.stringify(body).includes(nameOf(rooms.hiddenPrivate)), false, 'the removal receipt names no unreadable room');
  const rows = await client!.query(`SELECT id, assignee_id FROM tasks WHERE id = ANY($1::text[])`, [[taskIds.open, taskIds.restricted]]);
  for (const row of rows.rows) assert.equal(row.assignee_id, people.replacement);
  const managed = await client!.query('SELECT id FROM spaces WHERE org_id = $1 AND created_by = $2', [org, people.replacement]);
  assert.deepEqual(managed.rows.map(r => r.id).sort(), [rooms.publicRoom, rooms.hiddenPrivate].sort());
  const memberships = await client!.query('SELECT space_id FROM space_members WHERE user_id = $1', [people.replacement]);
  assert.deepEqual(memberships.rows.map(r => r.space_id).sort(), joined.sort(), 'no automatic joins');
  assert.equal(JSON.stringify(body).includes(rooms.hiddenPrivate), false);
});

test('channel management has no fallback when the replacement is inactive, a guest or omitted', { skip: !url }, async () => {
  const id = randomUUID();
  await client!.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
    [id, org, nameOf(id), people.other]);
  for (const user of [people.other, people.admin, people.owner]) {
    await client!.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  const creator = async () => (await client!.query('SELECT created_by FROM spaces WHERE id = $1', [id])).rows[0].created_by;
  await client!.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, people.admin]);
  assert.equal((await removeMember(people.other, people.admin)).status, 400);
  assert.equal(await creator(), people.other);
  await client!.query("UPDATE org_members SET is_active = true, role = 'guest' WHERE org_id = $1 AND user_id = $2", [org, people.admin]);
  assert.equal((await removeMember(people.other, people.admin)).status, 200);
  assert.equal(await creator(), people.other);
  await client!.query('UPDATE spaces SET created_by = $2 WHERE id = $1', [id, people.admin]);
  assert.equal((await removeMember(people.admin, null)).status, 200);
  assert.equal(await creator(), people.admin);
});

test('offboarding preview enforces removal eligibility and omits counts when refused', { skip: !url }, async () => {
  const eligOrg = randomUUID();
  const foreignOrg = randomUUID();
  const actors = {
    owner: randomUUID(),
    admin: randomUUID(),
    peerAdmin: randomUUID(),
    formerAdmin: randomUUID(),
    fixedPersonalAgent: randomUUID(),
    otherPersonalAgent: randomUUID(),
    ordinaryMember: randomUUID(),
    inactiveFormerAdmin: randomUUID(),
    foreignOwner: randomUUID(),
    foreignMember: randomUUID(),
  };
  const allUserIds = Object.values(actors);
  const fixedEmployeeId = randomUUID();
  const otherEmployeeId = randomUUID();
  const eligSpace = randomUUID();
  const foreignSpace = randomUUID();
  const eligProject = randomUUID();
  const foreignProject = randomUUID();

  try {
    await client!.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Preview eligibility', $2), ($3, 'Foreign preview org', $4)`,
      [eligOrg, `preview-elig-${eligOrg}`, foreignOrg, `preview-foreign-${foreignOrg}`]);

    const agentUsers = new Set<string>([actors.fixedPersonalAgent, actors.otherPersonalAgent]);
    for (const [label, id] of Object.entries(actors)) {
      const isAgent = agentUsers.has(id);
      await client!.query(
        `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
        [id, `${id}@example.test`, `synth-${label}`, isAgent ? 'agent' : 'human', isAgent],
      );
    }

    const memberships: Array<[string, string, string, boolean]> = [
      [eligOrg, actors.owner, 'owner', true],
      [eligOrg, actors.admin, 'admin', true],
      [eligOrg, actors.peerAdmin, 'admin', true],
      [eligOrg, actors.formerAdmin, 'member', true],
      [eligOrg, actors.fixedPersonalAgent, 'member', true],
      [eligOrg, actors.otherPersonalAgent, 'member', true],
      [eligOrg, actors.ordinaryMember, 'member', true],
      [eligOrg, actors.inactiveFormerAdmin, 'member', false],
      [foreignOrg, actors.foreignOwner, 'owner', true],
      [foreignOrg, actors.foreignMember, 'member', true],
    ];
    for (const [orgId, userId, role, isActive] of memberships) {
      await client!.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), orgId, userId, role, isActive],
      );
    }

    // Formerly privileged memberships stay owner-only after demotion.
    for (const userId of [actors.formerAdmin, actors.inactiveFormerAdmin]) {
      await client!.query(
        `INSERT INTO org_member_privilege_history (org_id, user_id, first_generation) VALUES ($1, $2, 1)`,
        [eligOrg, userId],
      );
    }

    await client!.query(
      `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, runtime_kind, created_by, trust_level, heartbeat_overrides)
       VALUES ($1, $2, $3, 'Synth Fixed Agent', $4, 'custom', 'Synthetic test prompt', true, true, 'claude_code', $5, 'autonomous', '{"personal_agent":"claude"}'::jsonb),
              ($6, $2, $7, 'Synth Peer Agent', $8, 'custom', 'Synthetic test prompt', true, true, 'codex', $9, 'autonomous', '{}'::jsonb)`,
      [
        fixedEmployeeId, eligOrg, actors.fixedPersonalAgent, `synth-fixed-${fixedEmployeeId}`, actors.owner,
        otherEmployeeId, actors.otherPersonalAgent, `synth-peer-${otherEmployeeId}`, actors.peerAdmin,
      ],
    );
    await client!.query(`UPDATE users SET agent_employee_id = $2 WHERE id = $1`, [actors.fixedPersonalAgent, fixedEmployeeId]);
    await client!.query(`UPDATE users SET agent_employee_id = $2 WHERE id = $1`, [actors.otherPersonalAgent, otherEmployeeId]);

    // Give every target one room and one open task so refused previews prove counts are withheld.
    await client!.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'synth-private', 'private', $3)`,
      [eligSpace, eligOrg, actors.owner]);
    await client!.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'foreign-private', 'private', $3)`,
      [foreignSpace, foreignOrg, actors.foreignOwner]);
    const eligTargets = [
      actors.owner, actors.admin, actors.peerAdmin, actors.formerAdmin,
      actors.fixedPersonalAgent, actors.otherPersonalAgent, actors.ordinaryMember, actors.inactiveFormerAdmin,
    ];
    for (const userId of eligTargets) {
      await client!.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [randomUUID(), eligSpace, userId]);
    }
    for (const userId of [actors.foreignOwner, actors.foreignMember]) {
      await client!.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [randomUUID(), foreignSpace, userId]);
    }

    await client!.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Elig project', $3, $4)`,
      [eligProject, eligOrg, `E${eligProject.slice(0, 6)}`.toUpperCase(), actors.owner]);
    await client!.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Foreign project', $3, $4)`,
      [foreignProject, foreignOrg, `F${foreignProject.slice(0, 6)}`.toUpperCase(), actors.foreignOwner]);

    for (let i = 0; i < eligTargets.length; i += 1) {
      const targetId = eligTargets[i]!;
      await client!.query(
        `INSERT INTO tasks (id, org_id, project_id, title, status, priority, assignee_id, created_by, number, metadata)
         VALUES ($1, $2, $3, $4, 'todo', 'p2', $5, $6, $7, '{}'::jsonb)`,
        [randomUUID(), eligOrg, eligProject, `synth-task-${i + 1}`, targetId, actors.owner, i + 1],
      );
    }
    for (const [idx, targetId] of [actors.foreignOwner, actors.foreignMember].entries()) {
      await client!.query(
        `INSERT INTO tasks (id, org_id, project_id, title, status, priority, assignee_id, created_by, number, metadata)
         VALUES ($1, $2, $3, $4, 'todo', 'p2', $5, $6, $7, '{}'::jsonb)`,
        [randomUUID(), foreignOrg, foreignProject, `foreign-task-${idx + 1}`, targetId, actors.foreignOwner, idx + 1],
      );
    }

    const requestPreview = async (viewerId: string, viewerRole: 'owner' | 'admin', targetId: string) => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('user', { id: viewerId, org_id: eligOrg, email: `${viewerId}@example.test`, sid: 'offboard-elig-test', role: viewerRole } as never);
        await next();
      });
      app.route('/api/members', routes);
      const response = await app.request(`/api/members/${targetId}/offboarding-preview`);
      const body = await response.json() as {
        code?: string;
        error?: string;
        counts?: { spaces: number; primary_open_tasks: number };
      };
      return { status: response.status, body };
    };

    type PreviewResponse = Awaited<ReturnType<typeof requestPreview>>;
    const assertRefused = (
      res: PreviewResponse,
      expectedStatus: 403 | 404,
      expectedCode: 'FORBIDDEN' | 'NOT_FOUND',
      errorPattern: RegExp,
    ) => {
      assert.equal(res.status, expectedStatus, JSON.stringify(res.body));
      assert.equal(res.body.code, expectedCode, JSON.stringify(res.body));
      assert.match(String(res.body.error ?? ''), errorPattern);
      assert.deepEqual(Object.keys(res.body).sort(), ['code', 'error'], 'no counts or other preview data');
    };

    const assertAllowed = (res: PreviewResponse) => {
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.counts?.spaces, 1);
      assert.equal(res.body.counts?.primary_open_tasks, 1);
    };

    // Self is refused before counts for both admin and owner.
    assertRefused(await requestPreview(actors.admin, 'admin', actors.admin), 403, 'FORBIDDEN', /cannot remove yourself/i);
    assertRefused(await requestPreview(actors.owner, 'owner', actors.owner), 403, 'FORBIDDEN', /cannot remove yourself/i);

    // Org owner remains refused to an admin.
    assertRefused(await requestPreview(actors.admin, 'admin', actors.owner), 403, 'FORBIDDEN', /cannot remove the org owner/i);

    // Admin peer and formerly privileged accounts are owner-only.
    assertRefused(await requestPreview(actors.admin, 'admin', actors.peerAdmin), 403, 'FORBIDDEN', /only the owner/i);
    assertAllowed(await requestPreview(actors.owner, 'owner', actors.peerAdmin));
    assertRefused(await requestPreview(actors.admin, 'admin', actors.formerAdmin), 403, 'FORBIDDEN', /only the owner/i);
    assertAllowed(await requestPreview(actors.owner, 'owner', actors.formerAdmin));

    // Fixed personal agent account is refused to both admin and owner; another person's personal agent is refused to non-owners.
    assertRefused(await requestPreview(actors.admin, 'admin', actors.fixedPersonalAgent), 403, 'FORBIDDEN', /settings of a personal agent are fixed/i);
    assertRefused(await requestPreview(actors.owner, 'owner', actors.fixedPersonalAgent), 403, 'FORBIDDEN', /settings of a personal agent are fixed/i);
    assertRefused(await requestPreview(actors.admin, 'admin', actors.otherPersonalAgent), 403, 'FORBIDDEN', /only the owner of this personal agent/i);
    assertRefused(await requestPreview(actors.owner, 'owner', actors.otherPersonalAgent), 403, 'FORBIDDEN', /only the owner of this personal agent/i);
    assertAllowed(await requestPreview(actors.peerAdmin, 'admin', actors.otherPersonalAgent));

    // Ordinary active member remains previewable by both admin and owner.
    assertAllowed(await requestPreview(actors.admin, 'admin', actors.ordinaryMember));
    assertAllowed(await requestPreview(actors.owner, 'owner', actors.ordinaryMember));

    // Out-of-workspace and inactive targets fail as 404 before eligibility checks.
    assertRefused(await requestPreview(actors.admin, 'admin', actors.foreignMember), 404, 'NOT_FOUND', /member not found/i);
    assertRefused(await requestPreview(actors.owner, 'owner', actors.foreignMember), 404, 'NOT_FOUND', /member not found/i);
    assertRefused(await requestPreview(actors.admin, 'admin', actors.foreignOwner), 404, 'NOT_FOUND', /member not found/i);
    assertRefused(await requestPreview(actors.admin, 'admin', actors.inactiveFormerAdmin), 404, 'NOT_FOUND', /member not found/i);
  } finally {
    await client!.query(`UPDATE users SET agent_employee_id = NULL WHERE id = ANY($1::text[])`, [allUserIds]);
    await client!.query(`DELETE FROM tasks WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM projects WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM agent_employees WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM org_member_privilege_history WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
    await client!.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [allUserIds]);
    await client!.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[eligOrg, foreignOrg]]);
  }
});

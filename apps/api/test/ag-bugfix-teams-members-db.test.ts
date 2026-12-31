// Regression tests for AG BUGFIX PR #03 (teams, members, manager, skills):
// H-2, H-3, H-11, M-11, M-20, L-2.1
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { authMiddleware } from '../src/middleware/auth.js';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { personListRefusal } from '../src/lib/team-workload.js';
import { generateManagerPulse } from '../src/services/manager-pulse.js';
import { teamRoutes } from '../src/routes/teams.js';
import { memberRoutes } from '../src/routes/members.js';
import { managerRoutes } from '../src/routes/manager.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const run = randomUUID().slice(0, 8);
const orgA = randomUUID();
const orgB = randomUUID();

const ownerId = randomUUID();
const adminAId = randomUUID();
const adminBId = randomUUID();
const formerAdminId = randomUUID();
const leadId = randomUUID();
const memberId = randomUUID();
const guestId = randomUUID();
const pendingId = randomUUID();
const personalAgentUserId = randomUUID();
const personalAgentEmpId = randomUUID();
const orgBUserId = randomUUID();

const allUserIds = [
  ownerId,
  adminAId,
  adminBId,
  formerAdminId,
  leadId,
  memberId,
  guestId,
  pendingId,
  personalAgentUserId,
  orgBUserId,
];

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/teams', teamRoutes);
app.route('/api/members', memberRoutes);
app.route('/api/manager', managerRoutes);
app.route('/api/skills', skillsRoutes);

const mcpApp = new Hono();
mcpApp.route('/api/mcp/v1', mcpServerV1Routes);

const tokens = new Map<string, string>();
let leadMcpToken = '';
let ownerMcpToken = '';
let client: pg.Client | undefined;

async function req(
  userId: string,
  method: string,
  path: string,
  body?: unknown,
  rawBody?: string,
) {
  const token = tokens.get(userId);
  assert.ok(token, `missing token for ${userId}`);
  const hasBody = rawBody !== undefined || body !== undefined;
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON
  }
  return { status: res.status, text, json };
}

async function callMcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await mcpApp.request('/api/mcp/v1', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.ok(!body.error, JSON.stringify(body));
  assert.ok(!body.result?.isError, JSON.stringify(body.result));
  return JSON.parse(body.result.content[0].text);
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();

  await client.query(
    `INSERT INTO orgs (id, name, slug, timezone) VALUES ($1, $2, $3, 'UTC'), ($4, $5, $6, 'UTC')`,
    [orgA, `AG Bugfix Teams A ${run}`, `ag-tm-a-${run}`, orgB, `AG Bugfix Teams B ${run}`, `ag-tm-b-${run}`],
  );

  const humanUsers: Array<[string, string, string, string, string, boolean]> = [
    [ownerId, `owner-${run}@test.local`, `Owner ${run}`, orgA, 'owner', true],
    [adminAId, `admin-a-${run}@test.local`, `AdminA ${run}`, orgA, 'admin', true],
    [adminBId, `admin-b-${run}@test.local`, `AdminB ${run}`, orgA, 'admin', true],
    [formerAdminId, `former-${run}@test.local`, `Former ${run}`, orgA, 'admin', true],
    [leadId, `lead-${run}@test.local`, `Lead ${run}`, orgA, 'member', true],
    [memberId, `member-${run}@test.local`, `Member ${run}`, orgA, 'member', true],
    [guestId, `guest-${run}@test.local`, `Guest ${run}`, orgA, 'guest', true],
    [pendingId, `pending-${run}@test.local`, `Pending ${run}`, orgA, 'member', false],
    [orgBUserId, `orgb-${run}@test.local`, `OrgB ${run}`, orgB, 'owner', true],
  ];

  for (const [id, email, name, orgId, role, joined] of humanUsers) {
    await client.query(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
       VALUES ($1, $2, $3, 'human', false, $4, $5)`,
      [id, email, name, joined ? 'test-hash' : null, joined],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), orgId, id, role],
    );
    if (joined) {
      const session = await createWebSession({ id, email, org_id: orgId });
      tokens.set(id, session.accessToken);
    }
  }

  // Personal agent owned by memberId (for H-11)
  await client.query(
    `INSERT INTO users (id, email, name, kind, is_agent, email_verified)
     VALUES ($1, $2, $3, 'agent', true, true)`,
    [personalAgentUserId, `pa-${run}@test.local`, `PersonalAgent ${run}`],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`,
    [randomUUID(), orgA, personalAgentUserId],
  );
  await client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, heartbeat_overrides, created_by, is_active, is_deleted)
     VALUES ($1, $2, $3, $4, $5, 'custom', 'Personal helper', '{"personal_agent":"claude"}'::jsonb, $6, true, false)`,
    [personalAgentEmpId, orgA, personalAgentUserId, `PA ${run}`, `pa-${run}`, memberId],
  );

  // Record privilege history for formerAdminId and demote to member
  const demote = await req(ownerId, 'PATCH', `/api/members/${formerAdminId}`, { role: 'member' });
  assert.equal(demote.status, 200, demote.text);

  leadMcpToken = (
    await issuePersonalMcpToken({
      orgId: orgA,
      userId: leadId,
      createdBy: leadId,
      name: `lead-mcp-${run}`,
      scopes: ['read:workspace', 'read:tasks', 'read:messages', 'read:wiki'],
    })
  ).raw;
  ownerMcpToken = (
    await issuePersonalMcpToken({
      orgId: orgA,
      userId: ownerId,
      createdBy: ownerId,
      name: `owner-mcp-${run}`,
      scopes: ['read:workspace', 'read:tasks', 'read:messages', 'read:wiki'],
    })
  ).raw;
});

after(async () => {
  if (client) {
    const orgs = [orgA, orgB];
    await client.query(`DELETE FROM oauth_audit_events WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM agent_mcp_call_audit WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM mcp_tokens WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM web_sessions WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM team_dashboard_snapshots WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM team_resources WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM team_members WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM teams WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM ics_subscriptions WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM oneone_preps WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM team_health_snapshots WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM manager_settings WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM tasks WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM projects WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM skills WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM agent_employees WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM notifications WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM audit_log WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM org_member_privilege_history WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [allUserIds]).catch(() => undefined);
    await client.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
  await closeDb();
});

describe('AG BUGFIX PR #03: teams, members, manager, skills', { skip }, () => {
  test('H-2: demoting team lead via POST /api/teams/:id/members clears teams.lead_user_id and revokes manager rights', async () => {
    const created = await req(ownerId, 'POST', '/api/teams', {
      name: `H2 Team ${run}`,
      handle: `h2-team-${run}`,
      lead_user_id: leadId,
      member_ids: [memberId],
    });
    assert.equal(created.status, 201, created.text);
    const teamId = created.json.id as string;

    // Demote lead via POST /members upsert
    const demoted = await req(ownerId, 'POST', `/api/teams/${teamId}/members`, {
      user_id: leadId,
      role: 'member',
    });
    assert.equal(demoted.status, 201, demoted.text);
    assert.equal(demoted.json.role, 'member');

    // Verify teams.lead_user_id is cleared in DB
    const { rows } = await client!.query<{ lead_user_id: string | null }>(
      `SELECT lead_user_id FROM teams WHERE id = $1`,
      [teamId],
    );
    assert.equal(rows[0]?.lead_user_id, null);

    // Demoted lead can no longer edit team or manage members
    const patchAfter = await req(leadId, 'PATCH', `/api/teams/${teamId}`, { description: 'should-fail' });
    assert.equal(patchAfter.status, 403, patchAfter.text);
    assert.equal(patchAfter.json.code, 'FORBIDDEN');

    const addAfter = await req(leadId, 'POST', `/api/teams/${teamId}/members`, {
      user_id: guestId,
      role: 'viewer',
    });
    assert.equal(addAfter.status, 403, addAfter.text);

    // Re-promoting via POST /members restores lead_user_id; demoting a non-lead keeps it intact
    const promoted = await req(ownerId, 'POST', `/api/teams/${teamId}/members`, {
      user_id: leadId,
      role: 'lead',
    });
    assert.equal(promoted.status, 201);
    const demoteOther = await req(ownerId, 'POST', `/api/teams/${teamId}/members`, {
      user_id: memberId,
      role: 'viewer',
    });
    assert.equal(demoteOther.status, 201);
    const afterOther = await client!.query<{ lead_user_id: string | null }>(
      `SELECT lead_user_id FROM teams WHERE id = $1`,
      [teamId],
    );
    assert.equal(afterOther.rows[0]?.lead_user_id, leadId);
  });

  test('H-3: non-guest team lead cannot link/probe private spaces, DMs, agent conversations, or foreign ICS feeds; MCP team_context redacts foreign feeds', async () => {
    const publicSpaceId = randomUUID();
    const ownerPrivateSpaceId = randomUUID();
    const leadPrivateSpaceId = randomUUID();
    const ownerDmId = randomUUID();
    const leadDmId = randomUUID();
    const ownerAgentConvId = randomUUID();
    const ownerFeedId = randomUUID();
    const leadFeedId = randomUUID();
    const missingId = randomUUID();

    await client!.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES
        ($1, $7, $8, 'public', $9),
        ($2, $7, $10, 'private', $9),
        ($3, $7, $11, 'private', $12),
        ($4, $7, $13, 'dm', $9),
        ($5, $7, $14, 'dm', $12),
        ($6, $7, $15, 'agent_conversation', $9)`,
      [
        publicSpaceId,
        ownerPrivateSpaceId,
        leadPrivateSpaceId,
        ownerDmId,
        leadDmId,
        ownerAgentConvId,
        orgA,
        `h3-pub-${run}`,
        ownerId,
        `h3-owner-priv-${run}`,
        `h3-lead-priv-${run}`,
        leadId,
        `h3-owner-dm-${run}`,
        `h3-lead-dm-${run}`,
        `h3-agent-conv-${run}`,
      ],
    );
    await client!.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES
        ($1, $2, $3),
        ($4, $5, $6),
        ($7, $8, $3),
        ($9, $10, $6),
        ($11, $12, $3)`,
      [
        randomUUID(), ownerPrivateSpaceId, ownerId,
        randomUUID(), leadPrivateSpaceId, leadId,
        randomUUID(), ownerDmId,
        randomUUID(), leadDmId,
        randomUUID(), ownerAgentConvId,
      ],
    );
    await client!.query(
      `INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url, label, last_error, is_active) VALUES
        ($1, $3, $4, 'https://calendar.example.test/owner.ics', 'H3-SECRET-BOARD-CAL', 'h3-secret-sync-detail', true),
        ($2, $3, $5, 'https://calendar.example.test/lead.ics', 'H3-LEAD-CAL', NULL, true)`,
      [ownerFeedId, leadFeedId, orgA, ownerId, leadId],
    );

    const created = await req(ownerId, 'POST', '/api/teams', {
      name: `H3 Team ${run}`,
      handle: `h3-team-${run}`,
      lead_user_id: leadId,
    });
    assert.equal(created.status, 201, created.text);
    const teamId = created.json.id as string;

    const linkSpace = (id: string) =>
      req(leadId, 'POST', `/api/teams/${teamId}/resources`, { resource_type: 'space', resource_id: id });
    const missingSpaceRes = await linkSpace(missingId);
    assert.equal(missingSpaceRes.status, 400);
    assert.equal(missingSpaceRes.json.code, 'INVALID_RESOURCE');

    // Unjoined private space, foreign DM, own DM, and agent_conversation are all indistinguishable from missing
    for (const forbiddenSpaceId of [ownerPrivateSpaceId, ownerDmId, leadDmId, ownerAgentConvId]) {
      const res = await linkSpace(forbiddenSpaceId);
      assert.equal(res.status, 400, `space ${forbiddenSpaceId}: ${res.text}`);
      assert.deepEqual(res.json, missingSpaceRes.json);
    }

    // PATCH default_space_id also rejects unjoined private space and DM
    for (const forbiddenSpaceId of [ownerPrivateSpaceId, ownerDmId, leadDmId]) {
      const patchRes = await req(leadId, 'PATCH', `/api/teams/${teamId}`, { default_space_id: forbiddenSpaceId });
      assert.equal(patchRes.status, 400, patchRes.text);
      assert.equal(patchRes.json.code, 'INVALID_RESOURCE');
    }

    // Foreign calendar_feed is indistinguishable from missing
    const missingFeedRes = await req(leadId, 'POST', `/api/teams/${teamId}/resources`, {
      resource_type: 'calendar_feed',
      resource_id: missingId,
    });
    const foreignFeedRes = await req(leadId, 'POST', `/api/teams/${teamId}/resources`, {
      resource_type: 'calendar_feed',
      resource_id: ownerFeedId,
    });
    assert.equal(foreignFeedRes.status, 400);
    assert.deepEqual(foreignFeedRes.json, missingFeedRes.json);

    // Legitimate links still succeed: public space, joined private space, own feed
    assert.equal((await linkSpace(publicSpaceId)).status, 201);
    assert.equal((await linkSpace(leadPrivateSpaceId)).status, 201);
    assert.equal(
      (
        await req(leadId, 'POST', `/api/teams/${teamId}/resources`, {
          resource_type: 'calendar_feed',
          resource_id: leadFeedId,
          label: 'Lead Feed Link',
        })
      ).status,
      201,
    );

    // Owner links their own private calendar feed to the team
    const ownerLink = await req(ownerId, 'POST', `/api/teams/${teamId}/resources`, {
      resource_type: 'calendar_feed',
      resource_id: ownerFeedId,
      label: 'H3-SECRET-LINK-LABEL',
    });
    assert.equal(ownerLink.status, 201, ownerLink.text);

    // GET /api/teams/:id as leadId redacts ownerFeedId
    const detail = await req(leadId, 'GET', `/api/teams/${teamId}`);
    assert.equal(detail.status, 200, detail.text);
    const ownerFeedRow = detail.json.resources.find((r: any) => r.resource_id === ownerFeedId);
    assert.ok(ownerFeedRow, 'owner feed link row exists as restricted');
    assert.equal(ownerFeedRow.access, 'restricted');
    assert.equal(ownerFeedRow.restricted_reason, 'calendar_feed_not_visible');
    assert.equal(ownerFeedRow.label, null);
    assert.equal(detail.text.includes('H3-SECRET-LINK-LABEL'), false);

    const leadFeedRow = detail.json.resources.find((r: any) => r.resource_id === leadFeedId);
    assert.equal(leadFeedRow?.access, 'visible');
    assert.equal(leadFeedRow?.label, 'Lead Feed Link');

    // MCP team_context and team_get as leadId redact ownerFeedId metadata completely
    const mcpContext = await callMcpTool(leadMcpToken, 'team_context', { handle: `h3-team-${run}`, limit: 10 });
    const mcpText = JSON.stringify(mcpContext);
    assert.equal(mcpText.includes('H3-SECRET-BOARD-CAL'), false);
    assert.equal(mcpText.includes('h3-secret-sync-detail'), false);
    assert.equal(mcpText.includes('H3-SECRET-LINK-LABEL'), false);
    const mcpOwnerFeed = mcpContext.resources.find((r: any) => r.resource_id === ownerFeedId);
    assert.equal(mcpOwnerFeed?.access, 'restricted');
    assert.equal(mcpOwnerFeed?.restricted_reason, 'calendar_feed_not_visible');
    assert.equal(mcpOwnerFeed?.label, null);
    assert.equal(mcpOwnerFeed?.metadata, null);
    const mcpLeadFeed = mcpContext.resources.find((r: any) => r.resource_id === leadFeedId);
    assert.equal(mcpLeadFeed?.access, 'visible');
    assert.equal(mcpLeadFeed?.metadata?.label, 'H3-LEAD-CAL');

    // Owner still sees their own calendar_feed metadata via MCP team_context
    const ownerMcpContext = await callMcpTool(ownerMcpToken, 'team_context', { handle: `h3-team-${run}`, limit: 10 });
    const ownerOwnFeed = ownerMcpContext.resources.find((r: any) => r.resource_id === ownerFeedId);
    assert.equal(ownerOwnFeed?.access, 'visible');
    assert.equal(ownerOwnFeed?.metadata?.label, 'H3-SECRET-BOARD-CAL');
  });

  test('H-11: GET /api/members/:id/offboarding-preview enforces self-removal, protected-member/admin, and personal-agent guards', async () => {
    // Admin targeting self -> 403
    const selfRes = await req(adminAId, 'GET', `/api/members/${adminAId}/offboarding-preview`);
    assert.equal(selfRes.status, 403, selfRes.text);
    assert.equal(selfRes.json.code, 'FORBIDDEN');

    // Admin targeting peer admin -> 403
    const peerAdminRes = await req(adminAId, 'GET', `/api/members/${adminBId}/offboarding-preview`);
    assert.equal(peerAdminRes.status, 403, peerAdminRes.text);
    assert.equal(peerAdminRes.json.code, 'FORBIDDEN');

    // Admin targeting formerly-privileged member -> 403 (owner still allowed -> 200)
    const formerAdminByAdmin = await req(adminAId, 'GET', `/api/members/${formerAdminId}/offboarding-preview`);
    assert.equal(formerAdminByAdmin.status, 403, formerAdminByAdmin.text);
    assert.equal(formerAdminByAdmin.json.code, 'FORBIDDEN');

    const formerAdminByOwner = await req(ownerId, 'GET', `/api/members/${formerAdminId}/offboarding-preview`);
    assert.equal(formerAdminByOwner.status, 200, formerAdminByOwner.text);

    // Admin AND owner targeting another member's fixed personal agent -> 403
    for (const actor of [adminAId, ownerId]) {
      const paRes = await req(actor, 'GET', `/api/members/${personalAgentUserId}/offboarding-preview`);
      assert.equal(paRes.status, 403, `${actor}: ${paRes.text}`);
      assert.equal(paRes.json.code, 'FORBIDDEN');
    }

    // Admin targeting a regular never-privileged member still works -> 200
    const regularRes = await req(adminAId, 'GET', `/api/members/${memberId}/offboarding-preview`);
    assert.equal(regularRes.status, 200, regularRes.text);
  });

  test('M-11: team workload, manager pulse, and personListRefusal exclude unaccepted pending invitees until accepted', async () => {
    const projectId = randomUUID();
    const taskId = randomUUID();
    await client!.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)`,
      [projectId, orgA, `M11 Proj ${run}`, `M${run.slice(0, 3).toUpperCase()}`, ownerId],
    );
    await client!.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, assignee_id, created_by, due_date)
       VALUES ($1, $2, $3, 1, 'Pre-assigned task', 'todo', $4, $5, now() - interval '2 days')`,
      [taskId, orgA, projectId, pendingId, ownerId],
    );

    const beforeCard = await req(ownerId, 'GET', '/api/manager/team-workload');
    assert.equal(beforeCard.status, 200, beforeCard.text);
    const beforeIds = (beforeCard.json.people as Array<{ user_id: string }>).map((p) => p.user_id);
    assert.equal(beforeIds.includes(pendingId), false, 'pending invitee must not appear in team workload');
    assert.equal(beforeIds.includes(memberId), true, 'joined member must appear in team workload');

    const origKey = env.ANTHROPIC_API_KEY;
    env.ANTHROPIC_API_KEY = '';
    try {
      const pulse = await generateManagerPulse(ownerId, orgA);
      assert.equal(
        pulse.healthCards.some((card) => card.userId === pendingId),
        false,
        'pending invitee must not appear in manager pulse',
      );
    } finally {
      env.ANTHROPIC_API_KEY = origKey;
    }

    const refusal = await personListRefusal({ id: ownerId, org_id: orgA }, pendingId);
    assert.equal(refusal?.status, 404);

    // Once the invitee accepts (password_hash + email_verified set), they appear with their task
    await client!.query(
      `UPDATE users SET password_hash = 'accepted-hash', email_verified = true WHERE id = $1`,
      [pendingId],
    );
    try {
      const afterCard = await req(ownerId, 'GET', '/api/manager/team-workload');
      assert.equal(afterCard.status, 200, afterCard.text);
      const acceptedPerson = (afterCard.json.people as Array<{ user_id: string; active: number; overdue: number }>)
        .find((p) => p.user_id === pendingId);
      assert.ok(acceptedPerson, 'accepted user must now appear in team workload');
      assert.equal(acceptedPerson.active, 1);
      assert.equal(acceptedPerson.overdue, 1);
    } finally {
      await client!.query(
        `UPDATE users SET password_hash = NULL, email_verified = false WHERE id = $1`,
        [pendingId],
      );
    }
  });

  test('M-20: manager routes enforce isManager, validate PATCH /oneone-preps/:id, and handle concurrent PATCH /settings upserts', async () => {
    const prepId = randomUUID();
    const ownerPrepId = randomUUID();
    const snapId = randomUUID();

    // Seed a prep and health snapshot created by formerAdminId before demotion, plus one owned by ownerId
    await client!.query(
      `INSERT INTO oneone_preps (id, org_id, manager_id, report_id, prep_content, status) VALUES
        ($1, $3, $4, $6, '{"summary":"historical"}'::jsonb, 'generated'),
        ($2, $3, $5, $6, '{"summary":"owner prep"}'::jsonb, 'generated')`,
      [prepId, ownerPrepId, orgA, formerAdminId, ownerId, memberId],
    );
    await client!.query(
      `INSERT INTO team_health_snapshots (id, org_id, snapshot_date, generated_by, team_data)
       VALUES ($1, $2, NOW(), $3, $4::jsonb)`,
      [
        snapId,
        orgA,
        formerAdminId,
        JSON.stringify({
          healthCards: [{ userId: memberId, name: `Member ${run}`, status: 'red', activeTasks: 9 }],
          actionItems: [{ userId: memberId, name: `Member ${run}`, action: 'Rebalance', urgency: 'high' }],
          wins: [],
        }),
      ],
    );

    // Demoted former admin (now member) and guest are refused 403 across ALL /api/manager/* endpoints
    for (const nonManager of [formerAdminId, memberId, guestId]) {
      for (const [method, path, body] of [
        ['GET', '/api/manager/oneone-preps', undefined],
        ['PATCH', `/api/manager/oneone-preps/${prepId}`, { status: 'reviewed' }],
        ['GET', '/api/manager/team-health', undefined],
        ['GET', '/api/manager/settings', undefined],
        ['PATCH', '/api/manager/settings', { overload_threshold: 99 }],
      ] as const) {
        const res = await req(nonManager, method, path, body);
        assert.equal(res.status, 403, `${nonManager} ${method} ${path}: ${res.status} ${res.text}`);
        assert.equal(res.json.code, 'FORBIDDEN');
      }
    }

    // Owner PATCH /oneone-preps/:id rejects null/malformed/invalid payloads with 400 (never 500)
    const badPayloads: Array<[string, unknown, string?]> = [
      ['null JSON', undefined, 'null'],
      ['invalid JSON', undefined, '{not-json'],
      ['invalid status enum', { status: 'TOTALLY_INVALID_STATUS_ENUM' }],
      ['non-string notes', { notes: { injected: [1, 2, 3] } }],
      ['NUL byte in notes', { notes: 'bad\u0000note' }],
      ['empty object', {}],
    ];
    for (const [label, body, raw] of badPayloads) {
      const res = await req(ownerId, 'PATCH', `/api/manager/oneone-preps/${ownerPrepId}`, body, raw);
      assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`);
      assert.equal(res.json.code, 'VALIDATION_ERROR');
    }

    // Valid PATCH /oneone-preps/:id succeeds
    const validPatch = await req(ownerId, 'PATCH', `/api/manager/oneone-preps/${ownerPrepId}`, {
      status: 'reviewed',
      notes: 'Discussed Q1 priorities',
    });
    assert.equal(validPatch.status, 200, validPatch.text);
    assert.equal(validPatch.json.prep.status, 'reviewed');
    assert.equal(validPatch.json.prep.prep_content.manager_notes, 'Discussed Q1 priorities');

    // 12 concurrent PATCH /api/manager/settings upserts all return 200 without 500 unique-violation crashes
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        req(adminBId, 'PATCH', '/api/manager/settings', { overload_threshold: 5 + (i % 4) }),
      ),
    );
    for (const res of burst) {
      assert.equal(res.status, 200, res.text);
      assert.ok(res.json.settings?.id);
    }
    const { rows: countRows } = await client!.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM manager_settings WHERE org_id = $1 AND user_id = $2`,
      [orgA, adminBId],
    );
    assert.equal(countRows[0]?.n, 1);
  });

  test('L-2.1: PATCH and DELETE /api/skills/:id return 404 for foreign-org skills and 403 for bundled skills', async () => {
    const ownSkillId = randomUUID();
    const foreignSkillId = randomUUID();
    const bundledSkillId = randomUUID();
    const missingSkillId = randomUUID();

    await client!.query(
      `INSERT INTO skills (id, org_id, slug, name, source, is_deleted) VALUES
        ($1, $4, $5, 'Own Skill', 'org', false),
        ($2, $6, $7, 'Foreign Skill', 'org', false),
        ($3, NULL, $8, 'Bundled Skill', 'bundled', false)`,
      [
        ownSkillId,
        foreignSkillId,
        bundledSkillId,
        orgA,
        `own-skill-${run}`,
        orgB,
        `foreign-skill-${run}`,
        `bundled-skill-${run}`,
      ],
    );

    try {
      const missingPatch = await req(memberId, 'PATCH', `/api/skills/${missingSkillId}`, { name: 'X' });
      const foreignPatch = await req(memberId, 'PATCH', `/api/skills/${foreignSkillId}`, { name: 'X' });
      assert.equal(missingPatch.status, 404);
      assert.equal(foreignPatch.status, 404);
      assert.deepEqual(foreignPatch.json, missingPatch.json);

      const missingDel = await req(memberId, 'DELETE', `/api/skills/${missingSkillId}`);
      const foreignDel = await req(memberId, 'DELETE', `/api/skills/${foreignSkillId}`);
      assert.equal(missingDel.status, 404);
      assert.equal(foreignDel.status, 404);
      assert.deepEqual(foreignDel.json, missingDel.json);

      const bundledPatch = await req(memberId, 'PATCH', `/api/skills/${bundledSkillId}`, { name: 'X' });
      assert.equal(bundledPatch.status, 403);
      assert.equal(bundledPatch.json.code, 'FORBIDDEN');

      const bundledDel = await req(memberId, 'DELETE', `/api/skills/${bundledSkillId}`);
      assert.equal(bundledDel.status, 403);
      assert.equal(bundledDel.json.code, 'FORBIDDEN');

      // Own org skill remains editable and deletable
      const ownPatch = await req(memberId, 'PATCH', `/api/skills/${ownSkillId}`, { name: 'Updated Own Skill' });
      assert.equal(ownPatch.status, 200, ownPatch.text);
      const ownDel = await req(memberId, 'DELETE', `/api/skills/${ownSkillId}`);
      assert.equal(ownDel.status, 200, ownDel.text);
    } finally {
      await client!.query(`DELETE FROM skills WHERE id = $1`, [bundledSkillId]);
    }
  });
});

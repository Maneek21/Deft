/**
 * Release 164, Package P8 (018, 020, 036 counts, N2):
 * - 018: team wiki_page attach + projection use visibleWikiPageCondition (REST + MCP).
 * - 020: agent-employee sub-routes (/:id/turns, /:id/heartbeats,
 *   /:id/turns/:turn_id/receipt, /:id/activity) enforce personVisibleSql and
 *   return 404 when hidden; cost_cents and cost_summary_24h are null for guests only.
 * - 036 counts: group and team member counts (and team agent counts) follow
 *   person visibility (REST + MCP).
 * - N2: agent:heartbeat:turn and agent:presence realtime events route by people
 *   visibility (never raw org: broadcast to unshared guests).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { teamRoutes } from '../src/routes/teams.js';
import { groupRoutes } from '../src/routes/groups.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { memberRoutes } from '../src/routes/members.js';
import { getTeamProfile, getTeamContext, listTeamSummaries } from '../src/lib/mcp-tools/team-context.js';
import { getAgentChannelPrincipal, touchAgentChannelConnection } from '../src/lib/agent-channel.js';
import { handleAgentEmployeeHeartbeat } from '../src/workers/handlers/agent-employee-heartbeat.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) {
  throw new Error('P8 teams/agents DB test requires a disposable DEFT_TEST_DATABASE_URL');
}

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client') as {
  io(url: string, options: { auth: { token: string }; transports: string[]; reconnection: boolean }): {
    id?: string;
    connected: boolean;
    onAny(listener: (event: string, data: Record<string, unknown>) => void): void;
    once(event: string, listener: (...args: unknown[]) => void): void;
    close(): void;
  };
};

const ORG_ID = randomUUID();
const OWNER_ID = randomUUID();
const ADMIN_ID = randomUUID();
const MEMBER_VISIBLE_ID = randomUUID();
const MEMBER_HIDDEN_ID = randomUUID();
const GUEST_SHARED_ID = randomUUID();
const GUEST_UNSHARED_ID = randomUUID();
const VISIBLE_AGENT_USER_ID = randomUUID();
const HIDDEN_AGENT_USER_ID = randomUUID();

const VISIBLE_EMPLOYEE_ID = randomUUID();
const HIDDEN_EMPLOYEE_ID = randomUUID();

const SHARED_SPACE_ID = randomUUID();
const PRIVATE_SPACE_ID = randomUUID();

const TEAM_ID = randomUUID();
const GROUP_MIXED_ID = randomUUID();
const GROUP_HIDDEN_ONLY_ID = randomUUID();

const ORG_WIKI_ID = randomUUID();
const PRIVATE_SPACE_WIKI_ID = randomUUID();
const PERSONAL_WIKI_ID = randomUUID();
const ROUTED_EMAIL_WIKI_ID = randomUUID();
const DELETED_PRIVATE_WIKI_ID = randomUUID();
const UNATTACHED_PRIVATE_WIKI_ID = randomUUID();
const UNATTACHED_PERSONAL_WIKI_ID = randomUUID();
const UNATTACHED_EMAIL_WIKI_ID = randomUUID();

const VISIBLE_TURN_ID = randomUUID();
const HIDDEN_TURN_ID = randomUUID();
const HIDDEN_ACTION_ID = randomUUID();
const HIDDEN_RECEIPT_ID = randomUUID();

const ROLES: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [OWNER_ID]: 'owner',
  [ADMIN_ID]: 'admin',
  [MEMBER_VISIBLE_ID]: 'member',
  [MEMBER_HIDDEN_ID]: 'member',
  [GUEST_SHARED_ID]: 'guest',
  [GUEST_UNSHARED_ID]: 'guest',
  [VISIBLE_AGENT_USER_ID]: 'member',
  [HIDDEN_AGENT_USER_ID]: 'member',
};

const tag = ORG_ID.slice(0, 8);
let client: pg.Client;

function makeApp(userId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      org_id: ORG_ID,
      email: `${userId}@test.local`,
      sid: `p8-${userId}`,
      role: ROLES[userId],
    } as any);
    await next();
  });
  app.route('/api/members', memberRoutes);
  app.route('/api/teams', teamRoutes);
  app.route('/api/groups', groupRoutes);
  app.route('/api/agent-employees', agentEmployeeRoutes);
  app.route('/api/agent', agentRoutes);
  return app;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

before(async () => {
  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();

  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [
    ORG_ID,
    'P8 Teams Agents Org',
    `p8-ta-${tag}`,
  ]);

  for (const [id, role] of Object.entries(ROLES)) {
    const isAgent = id === VISIBLE_AGENT_USER_ID || id === HIDDEN_AGENT_USER_ID;
    await client.query(
      `INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`,
      [id, `p8-${id}@test.local`, `P8 ${role} ${id.slice(0, 6)}`, isAgent ? 'agent' : 'human', isAgent],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), ORG_ID, id, role],
    );
  }

  // Two agent employees: one shares SHARED_SPACE_ID with GUEST_SHARED_ID, one is only in PRIVATE_SPACE_ID.
  for (const [empId, userId, slug] of [
    [VISIBLE_EMPLOYEE_ID, VISIBLE_AGENT_USER_ID, `p8-vis-agent-${tag}`],
    [HIDDEN_EMPLOYEE_ID, HIDDEN_AGENT_USER_ID, `p8-hid-agent-${tag}`],
  ] as const) {
    await client.query(
      `INSERT INTO agent_employees (
         id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_active, heartbeat_enabled, heartbeat_interval_min, last_heartbeat_at,
         unhealthy, unhealthy_reason, runtime_kind, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'custom', 'test', 'standard', true, true, 5, NULL, true, 'p8-test', 'hermes', $6)`,
      [empId, ORG_ID, userId, slug, slug, OWNER_ID],
    );
    await client.query(`UPDATE users SET agent_employee_id = $1 WHERE id = $2`, [empId, userId]);
  }

  // Spaces
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [SHARED_SPACE_ID, ORG_ID, `p8-shared-${tag}`, OWNER_ID],
  );
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [PRIVATE_SPACE_ID, ORG_ID, `p8-private-${tag}`, MEMBER_HIDDEN_ID],
  );

  // SHARED_SPACE_ID has MEMBER_VISIBLE_ID, GUEST_SHARED_ID, VISIBLE_AGENT_USER_ID
  for (const uid of [MEMBER_VISIBLE_ID, GUEST_SHARED_ID, VISIBLE_AGENT_USER_ID]) {
    await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      SHARED_SPACE_ID,
      uid,
    ]);
  }
  // PRIVATE_SPACE_ID has MEMBER_HIDDEN_ID and HIDDEN_AGENT_USER_ID only (not owner, not guests)
  for (const uid of [MEMBER_HIDDEN_ID, HIDDEN_AGENT_USER_ID]) {
    await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      PRIVATE_SPACE_ID,
      uid,
    ]);
  }

  // Wiki pages (018)
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'org', 'concept', 'CANARY-ORG-WIKI', $3, 'public org body', false)`,
    [ORG_WIKI_ID, ORG_ID, `p8-org-wiki-${tag}`],
  );
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'space', $3, 'concept', 'CANARY-PRIVATE-SPACE-WIKI', $4, 'secret room body', false)`,
    [PRIVATE_SPACE_WIKI_ID, ORG_ID, PRIVATE_SPACE_ID, `p8-priv-wiki-${tag}`],
  );
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'user', $3, 'preference', 'CANARY-PERSONAL-WIKI', $4, 'secret personal body', false)`,
    [PERSONAL_WIKI_ID, ORG_ID, MEMBER_HIDDEN_ID, `p8-personal-wiki-${tag}`],
  );
  // Routed email page captured by OWNER_ID into PRIVATE_SPACE_ID (which OWNER_ID is not a member of)
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, created_via, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'space', $3, $4, 'email_knowledge_auto', 'fact', 'CANARY-ROUTED-EMAIL-WIKI', $5, 'email body', false)`,
    [ROUTED_EMAIL_WIKI_ID, ORG_ID, PRIVATE_SPACE_ID, OWNER_ID, `p8-email-wiki-${tag}`],
  );
  // Soft-deleted private-space page with NULL user_id (exercises SQL 3-valued NULL negation too)
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'space', $3, 'concept', 'CANARY-DELETED-PRIVATE-WIKI', $4, 'deleted secret', true)`,
    [DELETED_PRIVATE_WIKI_ID, ORG_ID, PRIVATE_SPACE_ID, `p8-del-priv-wiki-${tag}`],
  );
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'space', $3, 'concept', 'CANARY-UNATTACHED-PRIVATE', $4, 'secret', false)`,
    [UNATTACHED_PRIVATE_WIKI_ID, ORG_ID, PRIVATE_SPACE_ID, `p8-unatt-priv-${tag}`],
  );
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'user', $3, 'preference', 'CANARY-UNATTACHED-PERSONAL', $4, 'secret', false)`,
    [UNATTACHED_PERSONAL_WIKI_ID, ORG_ID, MEMBER_HIDDEN_ID, `p8-unatt-pers-${tag}`],
  );
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, created_via, type, title, slug, content, is_deleted)
     VALUES ($1, $2, 'space', $3, $4, 'email_knowledge_auto', 'fact', 'CANARY-UNATTACHED-EMAIL', $5, 'secret', false)`,
    [UNATTACHED_EMAIL_WIKI_ID, ORG_ID, PRIVATE_SPACE_ID, OWNER_ID, `p8-unatt-email-${tag}`],
  );

  // Team (org-visible) with 4 members: 2 visible to GUEST_SHARED_ID (MEMBER_VISIBLE_ID + VISIBLE_AGENT_USER_ID)
  // and 2 hidden from GUEST_SHARED_ID (MEMBER_HIDDEN_ID + HIDDEN_AGENT_USER_ID)
  await client.query(
    `INSERT INTO teams (id, org_id, name, handle, type, visibility, lead_user_id, created_by)
     VALUES ($1, $2, 'P8 Team', $3, 'functional', 'org', $4, $4)`,
    [TEAM_ID, ORG_ID, `p8-team-${tag}`, OWNER_ID],
  );
  for (const [uid, role] of [
    [MEMBER_VISIBLE_ID, 'member'],
    [MEMBER_HIDDEN_ID, 'member'],
    [VISIBLE_AGENT_USER_ID, 'member'],
    [HIDDEN_AGENT_USER_ID, 'member'],
  ] as const) {
    await client.query(
      `INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), ORG_ID, TEAM_ID, uid, role],
    );
  }
  // Pre-attach org wiki, private-space wiki, personal wiki, routed email wiki, and deleted private wiki
  for (const [pageId, label] of [
    [ORG_WIKI_ID, 'CANARY-ORG-LABEL'],
    [PRIVATE_SPACE_WIKI_ID, 'CANARY-PRIVATE-LABEL'],
    [PERSONAL_WIKI_ID, 'CANARY-PERSONAL-LABEL'],
    [ROUTED_EMAIL_WIKI_ID, 'CANARY-ROUTED-EMAIL-LABEL'],
    [DELETED_PRIVATE_WIKI_ID, 'CANARY-DELETED-PRIVATE-LABEL'],
  ] as const) {
    await client.query(
      `INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label, created_by)
       VALUES ($1, $2, $3, 'wiki_page', $4, $5, $6)`,
      [randomUUID(), ORG_ID, TEAM_ID, pageId, label, MEMBER_HIDDEN_ID],
    );
  }

  // Groups (036 counts)
  await client.query(
    `INSERT INTO user_groups (id, org_id, name, handle, created_by) VALUES ($1, $2, 'P8 Mixed Group', $3, $4)`,
    [GROUP_MIXED_ID, ORG_ID, `p8-mixed-${tag}`, OWNER_ID],
  );
  for (const uid of [MEMBER_VISIBLE_ID, MEMBER_HIDDEN_ID, OWNER_ID]) {
    await client.query(`INSERT INTO user_group_members (id, group_id, user_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      GROUP_MIXED_ID,
      uid,
    ]);
  }
  await client.query(
    `INSERT INTO user_groups (id, org_id, name, handle, created_by) VALUES ($1, $2, 'P8 Hidden Group', $3, $4)`,
    [GROUP_HIDDEN_ONLY_ID, ORG_ID, `p8-hidden-${tag}`, OWNER_ID],
  );
  for (const uid of [MEMBER_HIDDEN_ID, OWNER_ID]) {
    await client.query(`INSERT INTO user_group_members (id, group_id, user_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      GROUP_HIDDEN_ONLY_ID,
      uid,
    ]);
  }

  // Employee turns, heartbeats (with non-zero cost_cents), and receipt (020)
  const now = new Date();
  await client.query(
    `INSERT INTO agent_session_turns (id, org_id, employee_id, trigger_kind, space_id, input_messages_json, latency_ms, result, created_at)
     VALUES ($1, $2, $3, 'mention', $4, '[]', 10, 'success', $5)`,
    [VISIBLE_TURN_ID, ORG_ID, VISIBLE_EMPLOYEE_ID, SHARED_SPACE_ID, now],
  );
  await client.query(
    `INSERT INTO agent_session_turns (id, org_id, employee_id, trigger_kind, space_id, input_messages_json, latency_ms, result, created_at)
     VALUES ($1, $2, $3, 'mention', $4, '[]', 12, 'success', $5)`,
    [HIDDEN_TURN_ID, ORG_ID, HIDDEN_EMPLOYEE_ID, PRIVATE_SPACE_ID, now],
  );
  await client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source, created_at)
     VALUES ($1, $2, $3, $4, 'create_task', '{}', 'quick', 'approved', 'mention', $5)`,
    [HIDDEN_ACTION_ID, ORG_ID, MEMBER_HIDDEN_ID, HIDDEN_EMPLOYEE_ID, now],
  );
  await client.query(
    `INSERT INTO action_receipts (
       id, org_id, action_id, employee_id, proposer, proposer_id, decision,
       action_name, action_params_json, signature_hmac, created_at
     ) VALUES ($1, $2, $3, $4, 'employee', $4, 'approved', 'create_task', '{}'::jsonb, 'sig123', $5)`,
    [HIDDEN_RECEIPT_ID, ORG_ID, HIDDEN_ACTION_ID, HIDDEN_EMPLOYEE_ID, now],
  );
  for (const empId of [VISIBLE_EMPLOYEE_ID, HIDDEN_EMPLOYEE_ID]) {
    await client.query(
      `INSERT INTO agent_heartbeat_turns (id, org_id, agent_employee_id, cadence_minutes, prompt_sha, action_count, tokens_in, tokens_out, cost_cents, outcome, fired_at)
       VALUES ($1, $2, $3, 15, 'sha-p8', 2, 100, 50, 42, 'queued', NOW())`,
      [randomUUID(), ORG_ID, empId],
    );
  }
});

after(async () => {
  try {
    await client.query(`DELETE FROM action_receipts WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM agent_actions WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM agent_channel_connections WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM agent_session_turns WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM agent_heartbeat_turns WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM team_resources WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM team_members WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM teams WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM user_group_members WHERE group_id = ANY($1::text[])`, [
      [GROUP_MIXED_ID, GROUP_HIDDEN_ONLY_ID],
    ]);
    await client.query(`DELETE FROM user_groups WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [ORG_ID]);
    await client.query(`UPDATE users SET agent_employee_id = NULL WHERE id = ANY($1::text[])`, [
      [VISIBLE_AGENT_USER_ID, HIDDEN_AGENT_USER_ID],
    ]);
    await client.query(`DELETE FROM agent_employees WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [[SHARED_SPACE_ID, PRIVATE_SPACE_ID]]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.keys(ROLES)]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]);
  } finally {
    await client.end();
    await closeDb();
  }
});

test('018 Team wiki_page: attach rejects hidden private-space, personal, and routed-email pages; projection redacts hidden and deleted pages in REST and MCP', async () => {
  // Owner is NOT in PRIVATE_SPACE_ID and does NOT own UNATTACHED_PERSONAL_WIKI_ID -> attach refused (400)
  for (const pageId of [UNATTACHED_PRIVATE_WIKI_ID, UNATTACHED_PERSONAL_WIKI_ID, UNATTACHED_EMAIL_WIKI_ID]) {
    const res = await makeApp(OWNER_ID).request(`/api/teams/${TEAM_ID}/resources`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resource_type: 'wiki_page', resource_id: pageId, label: 'Should fail' }),
    });
    assert.equal(res.status, 400, `owner must not attach hidden wiki page ${pageId}`);
  }

  // Owner CAN attach an org-scoped wiki page
  const attachOrg = await makeApp(OWNER_ID).request(`/api/teams/${TEAM_ID}/resources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resource_type: 'wiki_page', resource_id: ORG_WIKI_ID, label: 'CANARY-ORG-LABEL' }),
  });
  assert.ok(attachOrg.status === 200 || attachOrg.status === 201);

  // REST GET /api/teams/:id projection for OWNER_ID (cannot see private-space, personal, routed-email, or deleted private pages)
  const ownerDetail = await makeApp(OWNER_ID).request(`/api/teams/${TEAM_ID}`);
  assert.equal(ownerDetail.status, 200);
  const ownerBody = (await ownerDetail.json()) as {
    resources: Array<{ resource_type: string; resource_id: string; label: string | null; access: string }>;
  };
  const ownerById = new Map(ownerBody.resources.map((r) => [r.resource_id, r]));
  assert.equal(ownerById.get(ORG_WIKI_ID)?.access, 'visible');
  assert.equal(ownerById.get(ORG_WIKI_ID)?.label, 'CANARY-ORG-LABEL');
  for (const [label, pageId] of [
    ['private-space', PRIVATE_SPACE_WIKI_ID],
    ['personal', PERSONAL_WIKI_ID],
    ['routed-email', ROUTED_EMAIL_WIKI_ID],
    ['deleted-private', DELETED_PRIVATE_WIKI_ID],
  ] as const) {
    assert.equal(ownerById.get(pageId)?.access, 'restricted', `hidden ${label} wiki page must be restricted`);
    assert.equal(ownerById.get(pageId)?.label, null, `hidden ${label} wiki label must be redacted`);
  }

  // REST GET /api/teams/:id projection for MEMBER_HIDDEN_ID (owns PERSONAL_WIKI_ID and is in PRIVATE_SPACE_ID)
  const hiddenMemberDetail = await makeApp(MEMBER_HIDDEN_ID).request(`/api/teams/${TEAM_ID}`);
  assert.equal(hiddenMemberDetail.status, 200);
  const memberBody = (await hiddenMemberDetail.json()) as {
    resources: Array<{ resource_type: string; resource_id: string; label: string | null; access: string }>;
  };
  const memberById = new Map(memberBody.resources.map((r) => [r.resource_id, r]));
  assert.equal(memberById.get(PRIVATE_SPACE_WIKI_ID)?.access, 'visible');
  assert.equal(memberById.get(PRIVATE_SPACE_WIKI_ID)?.label, 'CANARY-PRIVATE-LABEL');
  assert.equal(memberById.get(PERSONAL_WIKI_ID)?.access, 'visible');
  assert.equal(memberById.get(PERSONAL_WIKI_ID)?.label, 'CANARY-PERSONAL-LABEL');
  assert.equal(memberById.get(ROUTED_EMAIL_WIKI_ID)?.access, 'visible');
  assert.equal(memberById.get(ROUTED_EMAIL_WIKI_ID)?.label, 'CANARY-ROUTED-EMAIL-LABEL');

  // MCP getTeamProfile & getTeamContext also redact hidden/routed/deleted wiki_page labels
  const mcpAccess = { org_id: ORG_ID, user_id: OWNER_ID, role: 'owner' as const };
  const mcpProfile = await getTeamProfile(mcpAccess, { team_id: TEAM_ID });
  assert.equal(mcpProfile.status, 'resolved');
  const mcpById = new Map(mcpProfile.resources.map((r) => [r.resource_id, r]));
  for (const [label, pageId] of [
    ['private-space', PRIVATE_SPACE_WIKI_ID],
    ['personal', PERSONAL_WIKI_ID],
    ['routed-email', ROUTED_EMAIL_WIKI_ID],
    ['deleted-private', DELETED_PRIVATE_WIKI_ID],
  ] as const) {
    assert.equal(mcpById.get(pageId)?.access, 'restricted', `MCP profile ${label} wiki page must be restricted`);
    assert.equal(mcpById.get(pageId)?.label, null, `MCP profile ${label} wiki label must be redacted`);
  }
  assert.equal(mcpById.get(ORG_WIKI_ID)?.access, 'visible');

  const mcpContext = await getTeamContext(mcpAccess, { team_id: TEAM_ID });
  assert.equal(mcpContext.status, 'resolved');
  const ctxById = new Map(mcpContext.resources.map((r) => [r.resource_id, r]));
  for (const pageId of [PRIVATE_SPACE_WIKI_ID, PERSONAL_WIKI_ID, ROUTED_EMAIL_WIKI_ID, DELETED_PRIVATE_WIKI_ID]) {
    assert.equal(ctxById.get(pageId)?.label, null);
  }
});

test('member picker gives only viewer-specific invocation permission for visible agents', async () => {
  const policy = { preset: 'private', allowed_user_ids: [MEMBER_VISIBLE_ID], allowed_team_ids: [] };
  await client.query('UPDATE agent_employees SET heartbeat_overrides=$1 WHERE id=$2',
    [JSON.stringify({ access_policy: policy }), VISIBLE_EMPLOYEE_ID]);
  try {
    for (const [viewer, allowed] of [[GUEST_SHARED_ID, false], [MEMBER_VISIBLE_ID, true], [ADMIN_ID, false], [OWNER_ID, true]] as const) {
      const res = await makeApp(viewer).request('/api/members');
      assert.equal(res.status, 200);
      const rows = await res.json() as Array<Record<string, unknown>>;
      if (viewer === GUEST_SHARED_ID) assert.ok(!rows.some(row => row.id === HIDDEN_AGENT_USER_ID));
      const visible = rows.find(row => row.id === VISIBLE_AGENT_USER_ID);
      assert.equal(visible?.agent_can_invoke, allowed);
      assert.doesNotMatch(JSON.stringify(visible), /allowed_user_ids|allowed_team_ids|agent_creator|heartbeat_overrides/);
    }
  } finally {
    await client.query('UPDATE agent_employees SET heartbeat_overrides=null WHERE id=$1', [VISIBLE_EMPLOYEE_ID]);
  }
});

test('managers keep the receipt of a stopped agent without becoming its reviewer', async () => {
  // Another member requested this action. The receipt records a decision,
  // while the action itself remains outside the manager's review queue.
  const action = `/api/agent/actions/${HIDDEN_ACTION_ID}`;
  const turn = `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/turns/${HIDDEN_TURN_ID}`;
  for (const uid of [ADMIN_ID, OWNER_ID, MEMBER_HIDDEN_ID, MEMBER_VISIBLE_ID, GUEST_SHARED_ID]) {
    const app = makeApp(uid);
    const manager = uid === ADMIN_ID || uid === OWNER_ID;
    if (manager) assert.equal((await app.request(action)).status, 404, 'receipt access does not grant proposal access');
    const allowed = manager || uid === MEMBER_HIDDEN_ID;
    for (const path of [`${turn}/receipt`, `${action}/receipt`]) {
      const res = await app.request(path);
      assert.equal(res.status, allowed ? 200 : 404, `${ROLES[uid]} reading ${path}`);
      if (allowed) {
        const body = await res.json() as { receipt: { id: string } };
        assert.equal(body.receipt.id, HIDDEN_RECEIPT_ID);
      }
    }
  }
});

test('020 Employee sub-routes & costs: hidden employee returns 404 on all 4 sub-routes for guests; only managers can read usage', async () => {
  const hiddenSubRoutes = [
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/turns`,
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/heartbeats`,
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/turns/${HIDDEN_TURN_ID}/receipt`,
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/activity`,
  ];

  // Guest who does NOT share a space with HIDDEN_EMPLOYEE_ID gets 404 on all 4 sub-routes
  for (const path of hiddenSubRoutes) {
    const res = await makeApp(GUEST_SHARED_ID).request(path);
    assert.equal(res.status, 404, `hidden employee ${path} must return 404 for guest, got ${res.status}`);
    const body = (await res.json()) as { error?: string };
    assert.equal(body.error, 'Agent employee not found', `${path} must answer like a missing employee`);
  }

  // Owners can read all four. Members can read turns and activity.
  for (const path of hiddenSubRoutes) {
    const res = await makeApp(OWNER_ID).request(path);
    assert.equal(res.status, 200, `owner must still read ${path}, got ${res.status}`);
  }
  for (const path of [
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/turns`,
    `/api/agent-employees/${HIDDEN_EMPLOYEE_ID}/activity`,
  ]) {
    const res = await makeApp(MEMBER_VISIBLE_ID).request(path);
    assert.equal(res.status, 200, `member must still read ${path}, got ${res.status}`);
  }

  // Guest who DOES share a space with VISIBLE_EMPLOYEE_ID can read turns and activity
  for (const path of [
    `/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/turns`,
    `/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/activity`,
  ]) {
    const res = await makeApp(GUEST_SHARED_ID).request(path);
    assert.equal(res.status, 200, `shared guest should read visible employee ${path}`);
  }
  // What the agent does is mostly for others: a guest gets none of it, a member does.
  const calledAt = randomUUID();
  await client.query("INSERT INTO agent_mcp_call_audit (id, org_id, employee_id, tool_name, success) SELECT $1, org_id, id, 'task_query', true FROM agent_employees WHERE id = $2", [calledAt, VISIBLE_EMPLOYEE_ID]);
  const activityOf = async (uid: string) => (await (await makeApp(uid).request(`/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/activity`)).json()) as unknown[];
  assert.deepEqual(await activityOf(GUEST_SHARED_ID), []);
  for (const uid of [MEMBER_VISIBLE_ID, OWNER_ID]) assert.ok((await activityOf(uid)).length > 0, uid);
  const elsewhere = randomUUID();
  await client.query(`INSERT INTO agent_session_turns (id, org_id, employee_id, trigger_kind, space_id, input_messages_json, latency_ms, result, created_at)
    VALUES ($1, $2, $3, 'mention', $4, '[]', 10, 'success', now())`, [elsewhere, ORG_ID, VISIBLE_EMPLOYEE_ID, PRIVATE_SPACE_ID]);
  const turnsOf = async (uid: string) => ((await (await makeApp(uid).request(`/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/turns`)).json()) as { turns: Array<{ id: string }> }).turns.map((turn) => turn.id).sort();
  assert.ok(!(await turnsOf(GUEST_SHARED_ID)).includes(elsewhere), 'a turn in a room the guest is not in');
  assert.deepEqual(await turnsOf(MEMBER_VISIBLE_ID), [VISIBLE_TURN_ID, elsewhere].sort());

  for (const uid of [GUEST_SHARED_ID, MEMBER_VISIBLE_ID]) {
    const res = await makeApp(uid).request(`/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/heartbeats`);
    assert.equal(res.status, 403);
  }

  for (const uid of [ADMIN_ID, OWNER_ID]) {
    const res = await makeApp(uid).request(`/api/agent-employees/${VISIBLE_EMPLOYEE_ID}/heartbeats`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      turns: Array<{ cost_cents: number | null }>;
      cost_summary_24h: { total_cents: number; total_actions: number; turn_count: number } | null;
    };
    assert.equal(body.turns[0]?.cost_cents, 42, `non-guest ${uid} keeps numeric cost_cents`);
    assert.ok(body.cost_summary_24h !== null, `non-guest ${uid} keeps cost_summary_24h`);
    assert.equal(body.cost_summary_24h!.total_cents, 42);
  }
});

test('036 Counts: group and team member counts (and agent counts) follow person visibility in REST and MCP', async () => {
  // Groups REST list: GUEST_SHARED_ID sees 1 in GROUP_MIXED_ID and 0 in GROUP_HIDDEN_ONLY_ID
  const guestGroupsRes = await makeApp(GUEST_SHARED_ID).request('/api/groups');
  assert.equal(guestGroupsRes.status, 200);
  const guestGroups = (await guestGroupsRes.json()) as Array<{ id: string; member_count: number }>;
  const guestGroupMap = new Map(guestGroups.map((g) => [g.id, Number(g.member_count)]));
  assert.equal(guestGroupMap.get(GROUP_MIXED_ID), 1, 'guest group list member_count counts only visible people');
  assert.equal(guestGroupMap.get(GROUP_HIDDEN_ONLY_ID), 0, 'group with no visible members stays listed with count 0');

  // Non-guest sees full counts
  const memberGroupsRes = await makeApp(MEMBER_VISIBLE_ID).request('/api/groups');
  assert.equal(memberGroupsRes.status, 200);
  const memberGroups = (await memberGroupsRes.json()) as Array<{ id: string; member_count: number }>;
  const memberGroupMap = new Map(memberGroups.map((g) => [g.id, Number(g.member_count)]));
  assert.equal(memberGroupMap.get(GROUP_MIXED_ID), 3);
  assert.equal(memberGroupMap.get(GROUP_HIDDEN_ONLY_ID), 2);

  // Teams REST list: GUEST_SHARED_ID sees 2 visible members; member sees 4
  const guestTeamsRes = await makeApp(GUEST_SHARED_ID).request('/api/teams');
  assert.equal(guestTeamsRes.status, 200);
  const guestTeams = (await guestTeamsRes.json()) as Array<{ id: string; member_count: number }>;
  assert.equal(guestTeams.find((t) => t.id === TEAM_ID)?.member_count, 2);

  const memberTeamsRes = await makeApp(MEMBER_VISIBLE_ID).request('/api/teams');
  assert.equal(memberTeamsRes.status, 200);
  const memberTeams = (await memberTeamsRes.json()) as Array<{ id: string; member_count: number }>;
  assert.equal(memberTeams.find((t) => t.id === TEAM_ID)?.member_count, 4);

  // Team detail summary, /summary, and /dashboard
  const guestSummaryRes = await makeApp(GUEST_SHARED_ID).request(`/api/teams/${TEAM_ID}/summary`);
  assert.equal(guestSummaryRes.status, 200);
  const guestSummary = (await guestSummaryRes.json()) as { member_count: number; agent_count: number };
  assert.equal(guestSummary.member_count, 2);
  assert.equal(guestSummary.agent_count, 1);

  const guestDashRes = await makeApp(GUEST_SHARED_ID).request(`/api/teams/${TEAM_ID}/dashboard`);
  assert.equal(guestDashRes.status, 200);
  const guestDash = (await guestDashRes.json()) as {
    summary: { member_count: number; agent_count: number };
    context: { human_members: number; agent_members: number };
  };
  assert.equal(guestDash.summary.member_count, 2);
  assert.equal(guestDash.summary.agent_count, 1);
  assert.equal(guestDash.context.human_members, 1);
  assert.equal(guestDash.context.agent_members, 1);

  const memberDashRes = await makeApp(MEMBER_VISIBLE_ID).request(`/api/teams/${TEAM_ID}/dashboard`);
  assert.equal(memberDashRes.status, 200);
  const memberDash = (await memberDashRes.json()) as {
    summary: { member_count: number; agent_count: number };
    context: { human_members: number; agent_members: number };
  };
  assert.equal(memberDash.summary.member_count, 4);
  assert.equal(memberDash.summary.agent_count, 2);
  assert.equal(memberDash.context.human_members, 2);
  assert.equal(memberDash.context.agent_members, 2);

  // MCP listTeamSummaries also respects person visibility for counts
  const mcpGuestTeams = await listTeamSummaries({ org_id: ORG_ID, user_id: GUEST_SHARED_ID, role: 'guest' }, {});
  const mcpGuestTeam = mcpGuestTeams.find((t) => t.id === TEAM_ID);
  assert.equal(mcpGuestTeam?.member_count, 2);
  assert.equal(mcpGuestTeam?.agent_count, 1);

  const mcpMemberTeams = await listTeamSummaries({ org_id: ORG_ID, user_id: MEMBER_VISIBLE_ID, role: 'member' }, {});
  const mcpMemberTeam = mcpMemberTeams.find((t) => t.id === TEAM_ID);
  assert.equal(mcpMemberTeam?.member_count, 4);
  assert.equal(mcpMemberTeam?.agent_count, 2);
});

test('a team page names to a guest only the linked agents of their own rooms, in REST and MCP', async () => {
  await client.query('DELETE FROM team_resources WHERE org_id = $1', [ORG_ID]);
  for (const [agent, label] of [[VISIBLE_EMPLOYEE_ID, 'Linked here'], [HIDDEN_EMPLOYEE_ID, 'Linked elsewhere']]) {
    await client.query(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label, created_by) VALUES ($1, $2, $3, 'agent_employee', $4, $5, $6)`,
      [randomUUID(), ORG_ID, TEAM_ID, agent, label, OWNER_ID]);
  }
  const told = async (uid: string) => {
    const read = async (path: string) => {
      const answer = await makeApp(uid).request(path);
      assert.equal(answer.status, 200, path);
      return answer.json() as Promise<any>;
    };
    const [list, page, summary, dashboard] = await Promise.all(['', `/${TEAM_ID}`, `/${TEAM_ID}/summary`, `/${TEAM_ID}/dashboard`].map((path) => read(`/api/teams${path}`)));
    const access = { org_id: ORG_ID, user_id: uid, role: ROLES[uid]! };
    const tools = [await listTeamSummaries(access, {}), await getTeamProfile(access, { team_id: TEAM_ID }), await getTeamContext(access, { team_id: TEAM_ID })];
    const everything = JSON.stringify([list, page, summary, dashboard, tools]);
    return {
      labels: ['Linked here', 'Linked elsewhere'].filter((label) => everything.includes(label)), ids: [VISIBLE_EMPLOYEE_ID, HIDDEN_EMPLOYEE_ID].filter((id) => everything.includes(id)),
      page: page.resources.length, counts: [list.find((team: any) => team.id === TEAM_ID).resource_count, page.summary.resources_by_type.agent_employee, summary.resources_by_type.agent_employee, dashboard.context.linked_agents],
    };
  };
  assert.deepEqual(await told(GUEST_SHARED_ID), { labels: ['Linked here'], ids: [VISIBLE_EMPLOYEE_ID], page: 1, counts: [1, 1, 1, 1] });
  for (const uid of [MEMBER_VISIBLE_ID, OWNER_ID]) {
    assert.deepEqual(await told(uid), { labels: ['Linked here', 'Linked elsewhere'], ids: [VISIBLE_EMPLOYEE_ID, HIDDEN_EMPLOYEE_ID], page: 2, counts: [2, 2, 2, 2] }, ROLES[uid]);
  }
});

test('N2 Realtime: agent:presence and agent:heartbeat:turn route by people visibility (hidden agent never reaches unshared guest)', async (t) => {
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => ({
      id: token,
      org_id: ORG_ID,
      email: `${token}@test.local`,
      sid: `p8-rt-${token}`,
      jti: `p8-rt-${token}`,
      purpose: 'web-access' as const,
      role: ROLES[token]!,
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    recordLastSeen: () => {},
  });
  const clients: Array<{ close(): void }> = [];
  t.after(async () => {
    for (const c of clients) c.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  type Recorded = { event: string; data: Record<string, unknown> };
  async function openClient(userId: string): Promise<Recorded[]> {
    const events: Recorded[] = [];
    const client = connectSocket(`http://127.0.0.1:${port}`, {
      auth: { token: userId },
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(client);
    client.onAny((event, data) => {
      if (event === 'agent:presence' || event === 'agent:heartbeat:turn') {
        events.push({ event, data });
      }
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timeout for ${userId}`)), 5000);
      client.once('presence:init', () => {
        clearTimeout(timer);
        resolve();
      });
      client.once('connect_error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return events;
  }

  const memberEvents = await openClient(MEMBER_VISIBLE_ID);
  const sharedGuestEvents = await openClient(GUEST_SHARED_ID);
  const unsharedGuestEvents = await openClient(GUEST_UNSHARED_ID);

  const waitUntil = async (fn: () => boolean, label: string) => {
    const deadline = Date.now() + 4000;
    while (!fn() && Date.now() < deadline) await delay(15);
    assert.ok(fn(), `timed out waiting for ${label}`);
  };

  // 1. agent:presence for HIDDEN_EMPLOYEE_ID -> member sees it; neither guest sees it
  const hiddenPrincipal = await getAgentChannelPrincipal(HIDDEN_EMPLOYEE_ID, ORG_ID);
  assert.ok(hiddenPrincipal);
  await touchAgentChannelConnection(hiddenPrincipal!, { status: 'connected' });
  await waitUntil(
    () => memberEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === HIDDEN_EMPLOYEE_ID),
    'member agent:presence for hidden employee',
  );
  await delay(250);
  assert.equal(
    sharedGuestEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === HIDDEN_EMPLOYEE_ID),
    false,
    'guest sharing no space with hidden agent must not receive agent:presence',
  );
  assert.equal(
    unsharedGuestEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === HIDDEN_EMPLOYEE_ID),
    false,
    'unshared guest must not receive agent:presence for hidden agent',
  );

  // 2. agent:presence for VISIBLE_EMPLOYEE_ID -> member + sharedGuest see it; unsharedGuest does NOT
  const visiblePrincipal = await getAgentChannelPrincipal(VISIBLE_EMPLOYEE_ID, ORG_ID);
  assert.ok(visiblePrincipal);
  await touchAgentChannelConnection(visiblePrincipal!, { status: 'connected' });
  await waitUntil(
    () =>
      memberEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === VISIBLE_EMPLOYEE_ID) &&
      sharedGuestEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === VISIBLE_EMPLOYEE_ID),
    'member + sharedGuest agent:presence for visible employee',
  );
  await delay(250);
  assert.equal(
    unsharedGuestEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === VISIBLE_EMPLOYEE_ID),
    false,
    'unshared guest must not receive agent:presence for visible employee',
  );

  // 3. agent:heartbeat:turn for BOTH employees via handleAgentEmployeeHeartbeat
  await handleAgentEmployeeHeartbeat({} as any);
  await waitUntil(
    () =>
      memberEvents.some((e) => e.event === 'agent:heartbeat:turn' && e.data.agent_employee_id === HIDDEN_EMPLOYEE_ID) &&
      memberEvents.some((e) => e.event === 'agent:heartbeat:turn' && e.data.agent_employee_id === VISIBLE_EMPLOYEE_ID) &&
      sharedGuestEvents.some((e) => e.event === 'agent:heartbeat:turn' && e.data.agent_employee_id === VISIBLE_EMPLOYEE_ID),
    'member + sharedGuest agent:heartbeat:turn events',
  );
  await delay(250);
  assert.equal(
    sharedGuestEvents.some((e) => e.event === 'agent:heartbeat:turn' && e.data.agent_employee_id === HIDDEN_EMPLOYEE_ID),
    false,
    'guest sharing no space with hidden agent must not receive agent:heartbeat:turn',
  );
  assert.equal(
    unsharedGuestEvents.some((e) => e.event === 'agent:heartbeat:turn'),
    false,
    'unshared guest must not receive any agent:heartbeat:turn',
  );

  // 4. Defense-in-depth raw org: emit uses ONE batched SQL query (SPEED1) and never leaks to unshared guests
  memberEvents.length = 0;
  sharedGuestEvents.length = 0;
  unsharedGuestEvents.length = 0;
  const spy = t.mock.method(db, 'execute');
  const beforePresence = spy.mock.callCount();
  sockets.to(`org:${ORG_ID}`).emit('agent:presence', { employee_id: HIDDEN_EMPLOYEE_ID, status: 'degraded' });
  await waitUntil(
    () => memberEvents.some((e) => e.event === 'agent:presence' && e.data.employee_id === HIDDEN_EMPLOYEE_ID),
    'raw org: agent:presence reaches member',
  );
  await delay(200);
  assert.equal(spy.mock.callCount() - beforePresence, 1, 'raw org: agent:presence uses single batched SQL query');
  assert.equal(sharedGuestEvents.length, 0);
  assert.equal(unsharedGuestEvents.length, 0);
});

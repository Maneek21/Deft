// Linked calendar feeds in MCP team_get and team_context enrich optional
// subscription details only for the feed's owner in the same workspace.
// Non-owners and callers without a user keep the team-provided link label with
// restricted access and null metadata; guests keep seeing only their own feeds.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { humanTeamContext, humanTeamGet, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { getTeamContext, getTeamProfile, teamContext, teamGet } from '../src/lib/mcp-tools/team-context.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { teamRoutes } from '../src/routes/teams.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const agentEmployeeId = randomUUID();
const agentSlug = `cal-team-agent-${run}`;

const P = {
  owner: randomUUID(),
  admin: randomUUID(),
  member: randomUUID(),
  guest: randomUUID(),
  agent: randomUUID(),
};
type Person = keyof typeof P;
const roles: Record<Person, 'owner' | 'admin' | 'member' | 'guest'> = {
  owner: 'owner',
  admin: 'admin',
  member: 'member',
  guest: 'guest',
  agent: 'member',
};

const F = {
  owner: randomUUID(),
  member: randomUUID(),
  guest: randomUUID(),
  otherOrg: randomUUID(),
  adminLink: randomUUID(),
};

const PRIVATE_FEEDS = {
  owner: {
    linkLabel: 'Team Release Calendar',
    subLabel: 'Private Owner Dentist Schedule',
    lastError: 'Upstream token expired for owner-cal',
    syncInterval: 35,
    eventCount: 17,
    isActive: false,
  },
  member: {
    linkLabel: 'Team Shift Calendar',
    subLabel: 'Private Member PTO Calendar',
    lastError: 'Rate limit hit on member-cal',
    syncInterval: 25,
    eventCount: 9,
    isActive: true,
  },
  guest: {
    linkLabel: 'Partner Window Calendar',
    subLabel: 'Private Guest Travel Calendar',
    lastError: 'Timeout on guest-cal',
    syncInterval: 45,
    eventCount: 4,
    isActive: true,
  },
  otherOrg: {
    linkLabel: 'Cross-Workspace Calendar Link',
    subLabel: 'Other Workspace Private Calendar',
    lastError: 'Other workspace sync warning',
    syncInterval: 55,
    eventCount: 11,
    isActive: true,
  },
  adminLink: {
    linkLabel: 'Admin Linked Schedule',
    subLabel: 'Private Owner Advisory Calendar',
    lastError: 'Advisory sync failed on owner-extra',
    syncInterval: 40,
    eventCount: 6,
    isActive: true,
  },
} as const;

type TeamResourceItem = {
  id: string;
  type: string;
  resource_id: string;
  label: string | null;
  access: string;
  restricted_reason: string | null;
  metadata: Record<string, unknown> | null;
};

type ResolvedTeamPayload = {
  status: string;
  resources: TeamResourceItem[];
};

const q = (text: string, values: unknown[]) => c.query(text, values);

function parseTool(result: ToolResult): ResolvedTeamPayload {
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0]?.text ?? '{}') as ResolvedTeamPayload;
}

function humanCtx(person: Person): HumanToolContext {
  return {
    org_id: org,
    user_id: P[person],
    role: roles[person],
    scopes: ['read:workspace', 'read:tasks', 'read:messages', 'read:wiki'],
  };
}

function agentCtx(): ToolContext {
  return {
    org_id: org,
    employee_id: agentEmployeeId,
    employee_slug: agentSlug,
    trust_level: 'standard',
    scopes: ['read:workspace'],
  };
}

function feedById(payload: ResolvedTeamPayload, id: string): TeamResourceItem | undefined {
  return payload.resources.find((row) => row.type === 'calendar_feed' && row.resource_id === id);
}

function assertRestrictedFeeds(payload: ResolvedTeamPayload, tool: string, keys: Array<keyof typeof F>) {
  const text = JSON.stringify(payload);
  for (const key of keys) {
    const feed = feedById(payload, F[key]);
    const spec = PRIVATE_FEEDS[key];
    assert.ok(feed, `${tool} includes the team link for ${key}`);
    assert.equal(feed.label, spec.linkLabel);
    assert.equal(feed.access, 'restricted');
    assert.equal(feed.restricted_reason, 'calendar_feed_not_visible');
    assert.equal(feed.metadata, null);
    assert.equal(text.includes(spec.subLabel), false, `${tool} hides the private label for ${key}`);
    assert.equal(text.includes(spec.lastError), false, `${tool} hides the sync error for ${key}`);
  }
}

async function linkFeedAsAdmin() {
  const person = 'admin';
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', {
      id: P[person],
      org_id: org,
      email: `cal-${run}-${person}@test.local`,
      sid: 's',
      role: roles[person],
    } as never);
    await next();
  });
  app.route('/api/teams', teamRoutes);
  return app.request(`/api/teams/${team}/resources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resource_type: 'calendar_feed',
      resource_id: F.adminLink,
      label: PRIVATE_FEEDS.adminLink.linkLabel,
    }),
  });
}

before(async () => {
  if (skip) return;
  await c.connect();
  await q(
    `INSERT INTO orgs (id, name, slug) VALUES ($1, 'Calendar Team Org', $2), ($3, 'Other Calendar Org', $4)`,
    [org, `cal-team-${run}`, otherOrg, `cal-other-${run}`],
  );
  for (const person of Object.keys(P) as Person[]) {
    const isAgent = person === 'agent';
    await q(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
       VALUES ($1, $2, $3, $4, $5, 'hash', true)`,
      [P[person], `cal-${run}-${person}@test.local`, `Cal ${person}`, isAgent ? 'agent' : 'human', isAgent],
    );
    await q(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, $3, true)`,
      [org, P[person], roles[person]],
    );
  }
  await q(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active)
     VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`,
    [otherOrg, P.member],
  );
  await q(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, runtime_kind, created_by)
     VALUES ($1, $2, $3, 'Cal Team Agent', $4, 'custom', 'Review team context.', 'standard', 'custom_mcp', $5)`,
    [agentEmployeeId, org, P.agent, agentSlug, P.owner],
  );

  const syncedAt = new Date('2026-04-01T12:00:00.000Z');
  const feedRows: Array<[string, string, string, keyof typeof PRIVATE_FEEDS]> = [
    [F.owner, org, P.owner, 'owner'],
    [F.member, org, P.member, 'member'],
    [F.guest, org, P.guest, 'guest'],
    [F.otherOrg, otherOrg, P.member, 'otherOrg'],
    [F.adminLink, org, P.owner, 'adminLink'],
  ];
  for (const [id, feedOrg, userId, key] of feedRows) {
    const spec = PRIVATE_FEEDS[key];
    await q(
      `INSERT INTO ics_subscriptions
         (id, org_id, user_id, ics_url, label, sync_interval_min, is_active, last_synced_at, last_error, last_event_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, feedOrg, userId, `https://calendar.example.test/${key}-${run}.ics`, spec.subLabel, spec.syncInterval, spec.isActive, syncedAt, spec.lastError, spec.eventCount],
    );
  }

  await q(
    `INSERT INTO teams (id, org_id, name, handle, visibility, lead_user_id, created_by)
     VALUES ($1, $2, 'Calendar Context Team', $3, 'org', $4, $4)`,
    [team, org, `cal-team-${run}`, P.owner],
  );
  for (const [person, teamRole] of [['owner', 'lead'], ['member', 'member'], ['guest', 'viewer'], ['agent', 'viewer']] as const) {
    await q(
      `INSERT INTO team_members (id, org_id, team_id, user_id, role)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
      [org, team, P[person], teamRole],
    );
  }
  for (const [feedId, key] of [[F.owner, 'owner'], [F.member, 'member'], [F.guest, 'guest'], [F.otherOrg, 'otherOrg']] as const) {
    await q(
      `INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label, created_by)
       VALUES (gen_random_uuid()::text, $1, $2, 'calendar_feed', $3, $4, $5)`,
      [org, team, feedId, PRIVATE_FEEDS[key].linkLabel, P.owner],
    );
  }
});

after(async () => {
  if (skip) return;
  try {
    for (const table of ['team_resources', 'team_members', 'teams', 'ics_subscriptions', 'agent_employees', 'audit_log', 'org_members']) {
      await c.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
    }
    await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(P)]);
    await c.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, otherOrg]]);
  } finally {
    await Promise.all([c.end(), closeDb()]);
  }
});

test('team_get and team_context enrich only the caller’s own workspace feed and preserve link labels', { skip }, async () => {
  const tools = [
    ['team_get', (person: Person) => humanTeamGet({ team_id: team }, humanCtx(person))],
    ['team_context', (person: Person) => humanTeamContext({ team_id: team }, humanCtx(person))],
  ] as const;

  for (const [toolName, runTool] of tools) {
    const ownerPayload = parseTool(await runTool('owner'));
    assert.equal(ownerPayload.status, 'resolved', toolName);
    const ownAsOwner = feedById(ownerPayload, F.owner);
    assert.ok(ownAsOwner, `${toolName}: owner feed present`);
    assert.equal(ownAsOwner.access, 'visible');
    assert.equal(ownAsOwner.restricted_reason, null);
    assert.equal(ownAsOwner.label, PRIVATE_FEEDS.owner.linkLabel);
    assert.equal(ownAsOwner.metadata?.label, PRIVATE_FEEDS.owner.subLabel);
    assert.equal(ownAsOwner.metadata?.last_error, PRIVATE_FEEDS.owner.lastError);
    assert.equal(ownAsOwner.metadata?.last_event_count, PRIVATE_FEEDS.owner.eventCount);
    assert.equal(ownAsOwner.metadata?.sync_interval_min, PRIVATE_FEEDS.owner.syncInterval);
    assert.equal(ownAsOwner.metadata?.is_active, PRIVATE_FEEDS.owner.isActive);
    assert.ok(ownAsOwner.metadata?.last_synced_at, `${toolName}: owner last_synced_at included`);

    assertRestrictedFeeds(ownerPayload, toolName, ['member', 'guest', 'otherOrg']);

    // Team membership does not grant access to another member's or another workspace's feed.
    const memberPayload = parseTool(await runTool('member'));
    assert.equal(memberPayload.status, 'resolved', toolName);
    const ownAsMember = feedById(memberPayload, F.member);
    assert.ok(ownAsMember, `${toolName}: member own feed present`);
    assert.equal(ownAsMember.access, 'visible');
    assert.equal(ownAsMember.restricted_reason, null);
    assert.equal(ownAsMember.label, PRIVATE_FEEDS.member.linkLabel);
    assert.equal(ownAsMember.metadata?.label, PRIVATE_FEEDS.member.subLabel);
    assert.equal(ownAsMember.metadata?.last_error, PRIVATE_FEEDS.member.lastError);
    assert.equal(ownAsMember.metadata?.last_event_count, PRIVATE_FEEDS.member.eventCount);

    assertRestrictedFeeds(memberPayload, toolName, ['owner', 'guest', 'otherOrg']);
  }
});

test('agent team_get and team_context mark another user’s feeds restricted while keeping link labels', { skip }, async () => {
  for (const [toolName, runTool] of [
    ['team_get', () => teamGet({ team_id: team }, agentCtx())],
    ['team_context', () => teamContext({ team_id: team }, agentCtx())],
  ] as const) {
    const payload = parseTool(await runTool());
    assert.equal(payload.status, 'resolved', toolName);
    assertRestrictedFeeds(payload, toolName, ['owner', 'member', 'guest', 'otherOrg']);
  }
});

test('guests still see only their own linked calendar feed across both team tools', { skip }, async () => {
  for (const [toolName, runTool] of [
    ['team_get', () => humanTeamGet({ team_id: team }, humanCtx('guest'))],
    ['team_context', () => humanTeamContext({ team_id: team }, humanCtx('guest'))],
  ] as const) {
    const payload = parseTool(await runTool());
    assert.equal(payload.status, 'resolved', toolName);
    const feeds = payload.resources.filter((row) => row.type === 'calendar_feed');
    assert.deepEqual(feeds.map((row) => row.resource_id), [F.guest], toolName);
    assert.equal(feeds[0]?.access, 'visible');
    assert.equal(feeds[0]?.restricted_reason, null);
    assert.equal(feeds[0]?.label, PRIVATE_FEEDS.guest.linkLabel);
    assert.equal(feeds[0]?.metadata?.label, PRIVATE_FEEDS.guest.subLabel);
    assert.equal(feeds[0]?.metadata?.last_event_count, PRIVATE_FEEDS.guest.eventCount);

    const text = JSON.stringify(payload);
    for (const [id, key] of [[F.owner, 'owner'], [F.member, 'member'], [F.otherOrg, 'otherOrg']] as const) {
      assert.equal(text.includes(id), false, `${toolName}: omits ${key} feed id from guest`);
      assert.equal(text.includes(PRIVATE_FEEDS[key].linkLabel), false, `${toolName}: omits ${key} link label from guest`);
      assert.equal(text.includes(PRIVATE_FEEDS[key].subLabel), false, `${toolName}: omits ${key} subscription label from guest`);
      assert.equal(text.includes(PRIVATE_FEEDS[key].lastError), false, `${toolName}: omits ${key} error from guest`);
    }
  }
});

test('absent user contexts omit private calendar subscription details in both team helpers', { skip }, async () => {
  for (const access of [
    { org_id: org, user_id: null, role: 'member' as const },
    { org_id: org, role: 'member' as const },
  ]) {
    for (const [fnName, result] of [
      ['getTeamProfile', await getTeamProfile(access, { team_id: team })],
      ['getTeamContext', await getTeamContext(access, { team_id: team })],
    ] as const) {
      if (result.status !== 'resolved') assert.fail(`${fnName} returned ${result.status}`);
      assertRestrictedFeeds(result, fnName, ['owner', 'member', 'guest', 'otherOrg']);
    }
  }
});

test('admins keep team link rights for another user’s feed while MCP hides private subscription metadata', { skip }, async () => {
  const linked = await linkFeedAsAdmin();
  assert.equal(linked.status, 201);

  for (const [toolName, runTool] of [
    ['team_get', () => humanTeamGet({ team_id: team }, humanCtx('admin'))],
    ['team_context', () => humanTeamContext({ team_id: team }, humanCtx('admin'))],
  ] as const) {
    const payload = parseTool(await runTool());
    assert.equal(payload.status, 'resolved', toolName);
    assertRestrictedFeeds(payload, toolName, ['adminLink']);
  }
});

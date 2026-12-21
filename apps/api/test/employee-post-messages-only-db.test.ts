/**
 * 167 HOOKS H2: "Post messages only" for an AI employee.
 *
 * The setting is the marker 'deft:post-messages-only' in the employee's
 * disabled_tools, with its channels in space_ids. With it the employee lists
 * two tools (send_message, ping_alive), may post only into the listed public
 * or private channels, and gets no reads, events or wake-ups.
 *
 * Workspace "Larkspur Freight" (made-up): owner Nadia Brook, member Omar
 * Fenwick, employees Build Bot (the posting-only one) and Docs Bot (the
 * control, with today's tools). Every refusal has a positive control in the
 * same test and checks the answer's text or code, not only the status.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import bcrypt from 'bcryptjs';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  actionReceipts,
  agentActions,
  agentChannelConnections,
  agentChannelCursors,
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentChannelTokens,
  agentEmployees,
  apiKeys,
  messages,
  notifications,
  orgMembers,
  orgs,
  projects,
  spaceMembers,
  spaces,
  tasks,
  users,
} from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { issueEmployeeToken } from '../src/lib/mcp-token.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { handleAgentEmployeeTask } from '../src/workers/handlers/agent-employee-task.js';
import { handleEmployeeTrigger } from '../src/workers/handlers/employee-trigger.js';
import { handleAgentEmployeeHeartbeat } from '../src/workers/handlers/agent-employee-heartbeat.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { resolveAgentEmployeeMessageTargets } from '../src/lib/dispatch-agent-message.js';
import { dispatchAgentEmployeeTask } from '../src/lib/dispatch-agent-task.js';
import { emitMemberJoinedTrigger } from '../src/lib/member-joined-trigger.js';
import { handleTriggerDispatch } from '../src/workers/handlers/trigger-dispatch.js';
import { findNudgeEmployee } from '../src/workers/handlers/nudge-check.js';
import { findTaskExtractEmployee } from '../src/workers/handlers/task-extract.js';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { createHmac } from 'node:crypto';

const MARKER = 'deft:post-messages-only';
const run = randomUUID().slice(0, 8);
const orgId = `h2-org-${run}`;
const otherOrgId = `h2-org2-${run}`;
const nadia = `h2-nadia-${run}`; // owner
const omar = `h2-omar-${run}`; // member
const priya = `h2-priya-${run}`; // admin, in no private channel
const otherAdmin = `h2-admin2-${run}`; // owner of another workspace
const deploys = `h2-deploys-${run}`; // public, listed
const general = `h2-general-${run}`; // public, not listed
const payroll = `h2-payroll-${run}`; // private; Nadia and Build Bot are members
const opsPrivate = `h2-ops-${run}`; // private; Omar only (Nadia is NOT a member)
const oldReleases = `h2-old-${run}`; // public, archived in one test
const dmSpace = `h2-dm-${run}`; // DM between Omar and Build Bot
const otherOrgSpace = `h2-elsewhere-${run}`;
const projectId = `h2-project-${run}`;

type Employee = { id: string; userId: string; slug: string; mcpToken: string; channelBearer: string; legacyKey: string };
const make = (key: string): Employee => ({
  id: `h2-emp-${key}-${run}`,
  userId: `h2-u-${key}-${run}`,
  slug: `h2-${key}-${run}`,
  mcpToken: '',
  channelBearer: `deft_ch_h2-${key}-${randomUUID()}`,
  legacyKey: `deft_${randomUUID().replace(/-/g, '')}`,
});
const build = make('build'); // posting-only once the marker is set
const docs = make('docs'); // control
const all = [build, docs];
const createdEmployeeIds: string[] = [];
const createdUserIds: string[] = [];

const app = new Hono();
app.route('/api/mcp/v1', mcpServerV1Routes);
app.route('/api/agent-channel/v1', agentChannelRoutes);
app.route('/mcp', mcpServerRoutes);

function adminApp(userId: string, org = orgId) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: org, email: `${userId}@example.test` } as any);
    await next();
  });
  hono.route('/api/agent-employees', agentEmployeeRoutes);
  return hono;
}

before(async () => {
  await db.insert(orgs).values([
    { id: orgId, name: 'Larkspur Freight', slug: `h2-${run}` },
    { id: otherOrgId, name: 'Elsewhere Ltd', slug: `h2-else-${run}` },
  ]);
  await db.insert(users).values([
    { id: nadia, email: `${nadia}@example.test`, name: 'Nadia Brook', kind: 'human', email_verified: true },
    { id: omar, email: `${omar}@example.test`, name: 'Omar Fenwick', kind: 'human', email_verified: true },
    { id: priya, email: `${priya}@example.test`, name: 'Priya Holt', kind: 'human', email_verified: true },
    { id: otherAdmin, email: `${otherAdmin}@example.test`, name: 'Elsewhere Owner', kind: 'human', email_verified: true },
    ...all.map((e) => ({ id: e.userId, name: e === build ? 'Build Bot' : 'Docs Bot', kind: 'agent' as const, is_agent: true, agent_employee_id: e.id, email_verified: true })),
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: nadia, role: 'owner' },
    { org_id: orgId, user_id: omar, role: 'member' },
    { org_id: orgId, user_id: priya, role: 'admin' },
    { org_id: otherOrgId, user_id: otherAdmin, role: 'owner' },
    ...all.map((e) => ({ org_id: orgId, user_id: e.userId, role: 'member' as const })),
  ]);
  for (const e of all) {
    await db.insert(agentEmployees).values({
      id: e.id, org_id: orgId, user_id: e.userId, name: e === build ? 'Build Bot' : 'Docs Bot', slug: e.slug,
      role: 'custom', system_prompt: 'H2 test employee', trust_level: 'conservative', is_byoa: true,
      runtime_kind: 'hermes', wake_mode: 'external_chat', is_active: true, max_daily_actions: 500, created_by: nadia,
    });
    e.mcpToken = await issueEmployeeToken(orgId, e.id);
    await db.insert(agentChannelTokens).values({
      org_id: orgId, agent_employee_id: e.id, name: 'H2 channel token',
      token_hash: await bcrypt.hash(e.channelBearer, 4), token_prefix: e.channelBearer.slice(0, 18), created_by: nadia,
    });
    await db.insert(apiKeys).values({
      org_id: orgId, agent_employee_id: e.id, name: 'H2 legacy key',
      key_hash: await bcrypt.hash(e.legacyKey, 4), key_prefix: e.legacyKey.slice(0, 12),
      permissions: ['read', 'write'], rate_limit_per_minute: 1000, rate_limit_per_day: 100000, created_by: nadia,
    });
  }
  await db.insert(spaces).values([
    { id: deploys, org_id: orgId, name: `deploys-${run}`, type: 'public', created_by: nadia },
    { id: general, org_id: orgId, name: `general-${run}`, type: 'public', created_by: nadia },
    { id: payroll, org_id: orgId, name: `payroll-review-${run}`, type: 'private', created_by: nadia },
    { id: opsPrivate, org_id: orgId, name: `ops-private-${run}`, type: 'private', created_by: omar },
    { id: oldReleases, org_id: orgId, name: `old-releases-${run}`, type: 'public', created_by: nadia },
    { id: dmSpace, org_id: orgId, name: `dm-${run}`, type: 'dm', created_by: omar },
    { id: otherOrgSpace, org_id: otherOrgId, name: `elsewhere-${run}`, type: 'public', created_by: otherAdmin },
  ]);
  await db.insert(spaceMembers).values([
    { space_id: deploys, user_id: nadia },
    { space_id: general, user_id: nadia },
    { space_id: payroll, user_id: nadia },
    { space_id: payroll, user_id: build.userId },
    { space_id: opsPrivate, user_id: omar },
    { space_id: opsPrivate, user_id: build.userId },
    { space_id: oldReleases, user_id: nadia },
    { space_id: dmSpace, user_id: omar },
    { space_id: dmSpace, user_id: build.userId },
    ...all.flatMap((e) => [{ space_id: deploys, user_id: e.userId }, { space_id: general, user_id: e.userId }]),
  ]);
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'H2 project', prefix: `H2${run.slice(0, 3).toUpperCase()}`, lead_id: nadia });
});

after(async () => {
  try {
    const ids = [...all.map((e) => e.id), ...createdEmployeeIds];
    await db.execute(sql`DELETE FROM agent_webhooks WHERE org_id = ${orgId}`);
    await db.delete(agentChannelDeliveryAttempts).where(inArray(agentChannelDeliveryAttempts.agent_employee_id, ids));
    await db.delete(agentChannelTokens).where(inArray(agentChannelTokens.agent_employee_id, ids));
    await db.delete(agentChannelCursors).where(inArray(agentChannelCursors.agent_employee_id, ids));
    await db.delete(agentChannelConnections).where(inArray(agentChannelConnections.agent_employee_id, ids));
    await db.delete(agentChannelEvents).where(inArray(agentChannelEvents.agent_employee_id, ids));
    await db.delete(actionReceipts).where(inArray(actionReceipts.employee_id, ids));
    await db.delete(agentActions).where(eq(agentActions.org_id, orgId));
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.execute(sql`DELETE FROM job_queue WHERE data->>'orgId' = ${orgId} OR data->>'org_id' = ${orgId}`);
    await db.execute(sql`DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${orgId})`);
    await db.delete(tasks).where(eq(tasks.org_id, orgId));
    await db.delete(projects).where(eq(projects.org_id, orgId));
    await db.delete(messages).where(eq(messages.org_id, orgId));
    for (const org of [orgId, otherOrgId]) {
      const orgSpaces = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.org_id, org));
      if (orgSpaces.length > 0) await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, orgSpaces.map((s) => s.id)));
      await db.delete(spaces).where(eq(spaces.org_id, org));
    }
    await db.delete(apiKeys).where(eq(apiKeys.org_id, orgId));
    await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN ${ids}`);
    await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${orgId}`);
    await db.delete(orgMembers).where(inArray(orgMembers.org_id, [orgId, otherOrgId]));
    await db.execute(sql`DELETE FROM users WHERE id IN ${[nadia, omar, priya, otherAdmin, ...all.map((e) => e.userId), ...createdUserIds]}`);
    await db.delete(orgs).where(inArray(orgs.id, [orgId, otherOrgId]));
  } catch (err) {
    console.error('[H2] cleanup error', err);
  }
});

// ─── helpers ──────────────────────────────────────────────────────────────

async function setEmployee(e: Employee, patch: Partial<typeof agentEmployees.$inferInsert>) {
  await db.update(agentEmployees).set(patch).where(eq(agentEmployees.id, e.id));
}

/** Posting-only with the given channels, for the length of fn. */
async function postingOnly<T>(e: Employee, spaceIds: string[], fn: () => Promise<T>) {
  await setEmployee(e, { disabled_tools: [MARKER], space_ids: spaceIds });
  try {
    return await fn();
  } finally {
    await setEmployee(e, { disabled_tools: null, space_ids: null, unhealthy: false, unhealthy_reason: null });
  }
}

async function listTools(e: Employee): Promise<string[]> {
  const res = await app.request('/api/mcp/v1/tools/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.mcpToken}` },
    body: JSON.stringify({}),
  });
  const body = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(body));
  return (body.tools as Array<{ name: string }>).map((t) => t.name).sort();
}

async function listToolsJsonRpc(e: Employee): Promise<string[]> {
  const res = await app.request('/api/mcp/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${e.mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const body = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(body));
  return (body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
}

async function call(e: Employee, tool: string, args: Record<string, unknown>) {
  const res = await app.request('/api/mcp/v1/tools/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.mcpToken}` },
    body: JSON.stringify({ name: tool, arguments: { caller_employee_slug: e.slug, ...args } }),
  });
  const body = await res.json() as any;
  const text = typeof body?.content?.[0]?.text === 'string' ? body.content[0].text as string : JSON.stringify(body);
  return { status: res.status, body, text, isError: body?.isError === true };
}

async function callJsonRpc(e: Employee, tool: string, args: Record<string, unknown>) {
  const res = await app.request('/api/mcp/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${e.mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: { caller_employee_slug: e.slug, ...args } } }),
  });
  return { status: res.status, body: await res.json() as any };
}

async function dailyCount(e: Employee) {
  const [row] = await db.select({ count: agentEmployees.daily_action_count }).from(agentEmployees).where(eq(agentEmployees.id, e.id));
  return row!.count;
}

async function postedIn(spaceId: string, content: string) {
  return db.select().from(messages).where(and(eq(messages.space_id, spaceId), eq(messages.content, content)));
}

const tag = (label: string) => `h2 ${label} ${randomUUID()}`;

function compatibilityQuery(workerId: string) {
  return new URLSearchParams({
    protocol_version: 'deft.agent_channel.v2',
    adapter_version: '0.2.0-test',
    capabilities: 'single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1',
    worker_id: workerId,
  }).toString();
}

async function publishMessageEvent(e: Employee, spaceId = deploys) {
  const [source] = await db.insert(messages).values({ org_id: orgId, space_id: spaceId, user_id: nadia, content: tag('source') }).returning();
  const { event } = await publishAgentChannelEvent({
    orgId, employeeId: e.id, kind: 'message.created', sourceKind: 'message', sourceId: source!.id,
    spaceId, threadId: source!.id, actorUserId: nadia, idempotencyKey: `h2-event-${randomUUID()}`,
    payload: { message_id: source!.id, content: source!.content, reply_thread_id: source!.id },
  });
  return { event, sourceId: source!.id };
}

async function pollEvents(e: Employee) {
  const res = await app.request(`/api/agent-channel/v1/events?limit=100&lease_ms=120000&${compatibilityQuery(`h2-worker-${randomUUID()}`)}`, {
    headers: { authorization: `Bearer ${e.channelBearer}` },
  });
  const body = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.events as any[];
}

async function actionsFor(e: Employee, action: string) {
  return db.select().from(agentActions).where(and(eq(agentActions.agent_employee_id, e.id), eq(agentActions.action, action)));
}

// ─── tools: list and call (B3) ────────────────────────────────────────────

test('H2-1: a posting-only employee lists send_message and ping_alive only; the control lists today\'s tools', async () => {
  const control = await listTools(docs);
  assert.ok(control.length > 10, `control lists today's catalog (${control.length})`);
  assert.ok(control.includes('member_list') && control.includes('messages_search'));
  await postingOnly(build, [deploys], async () => {
    assert.deepEqual(await listTools(build), ['ping_alive', 'send_message']);
    assert.deepEqual(await listToolsJsonRpc(build), ['ping_alive', 'send_message']);
  });
  assert.deepEqual(await listTools(build), control, 'switching back restores the full list');
});

test('H2-2: every other tool, App writes and unknown future tools are refused, and none of it uses the daily cap', async () => {
  await postingOnly(build, [deploys], async () => {
    const before = await dailyCount(build);
    for (const tool of ['member_list', 'messages_search', 'fetch_unread', 'task_create', 'module_record_create', 'future_tool', 'wiki_search']) {
      const res = await call(build, tool, { space_id: deploys, query: 'x', title: 'x', project_id: projectId });
      assert.equal(res.status, 403, `${tool}: ${res.text}`);
      assert.match(res.text, /disabled for this agent employee/, tool);
    }
    const rpc = await callJsonRpc(build, 'member_list', {});
    assert.ok(rpc.status === 403 || rpc.body?.error, `JSON-RPC member_list is refused: ${JSON.stringify(rpc.body)}`);
    assert.equal(await dailyCount(build), before, 'refused tools leave the daily count unchanged');
    // Positive control: the allowed tool works.
    const content = tag('allowed');
    const ok = await call(build, 'send_message', { target: { space_id: deploys }, content });
    assert.equal(ok.isError, false, ok.text);
    assert.equal((await postedIn(deploys, content)).length, 1);
  });
});

test('H2-3: a connector or provider-qualified name that normalises to send_message is refused', async () => {
  await postingOnly(build, [deploys], async () => {
    for (const tool of ['mcp__github__send_message', 'mcp__deft__send_message']) {
      const res = await call(build, tool, { target: { space_id: deploys }, content: tag('connector') });
      assert.equal(res.status, 403, `${tool}: ${res.text}`);
    }
    const ok = await call(build, 'send_message', { target: { space_id: deploys }, content: tag('native') });
    assert.equal(ok.isError, false, ok.text);
  });
});

test('H2-4: message_post is hidden from the list but its call works under the same channel rules', async () => {
  await postingOnly(build, [deploys], async () => {
    assert.ok(!(await listTools(build)).includes('message_post'));
    const content = tag('message_post listed');
    const ok = await call(build, 'message_post', { space_id: deploys, content });
    assert.equal(ok.isError, false, ok.text);
    assert.equal((await postedIn(deploys, content)).length, 1);
    const before = await dailyCount(build);
    const refused = await call(build, 'message_post', { space_id: general, content: tag('message_post unlisted') });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /not accessible/);
    assert.equal(await dailyCount(build), before, 'a refused target leaves the daily count unchanged');
  });
});

// ─── targets (B4, B7) ─────────────────────────────────────────────────────

test('H2-5: send_message posts only into listed public or private channels it can reach; every refusal leaves the cap alone', async () => {
  await postingOnly(build, [deploys, payroll, opsPrivate, dmSpace], async () => {
    const listedPublic = tag('listed public');
    const okPublic = await call(build, 'send_message', { target: { space_id: deploys }, content: listedPublic });
    assert.equal(okPublic.isError, false, okPublic.text);
    assert.equal((await postedIn(deploys, listedPublic)).length, 1);

    const listedPrivate = tag('listed private');
    const okPrivate = await call(build, 'send_message', { target: { space_id: payroll }, content: listedPrivate });
    assert.equal(okPrivate.isError, false, okPrivate.text);
    assert.equal((await postedIn(payroll, listedPrivate)).length, 1);

    const before = await dailyCount(build);
    const [unlistedRoot] = await db.insert(messages).values({ org_id: orgId, space_id: general, user_id: nadia, content: tag('unlisted root') }).returning();
    const [citable] = await db.insert(messages).values({ org_id: orgId, space_id: deploys, user_id: nadia, content: tag('citable') }).returning();
    const refusals: Array<[string, Record<string, unknown>, string]> = [
      ['unlisted public channel', { target: { space_id: general } }, general],
      ['a person (DM)', { target: { user_id: omar } }, dmSpace],
      ['a DM space id given as space_id, even when listed', { target: { space_id: dmSpace } }, dmSpace],
      ['a thread whose root is in an unlisted channel', { target: { thread_id: unlistedRoot!.id } }, general],
      ['a citation (source_message_id)', { target: { space_id: deploys }, source_message_id: citable!.id }, deploys],
    ];
    for (const [label, args, space] of refusals) {
      const content = tag(label);
      const res = await call(build, 'send_message', { ...args, content });
      assert.equal(res.isError, true, `${label}: ${res.text}`);
      assert.match(res.text, /not accessible|not found|not allowed|not an active member/, label);
      assert.equal((await postedIn(space, content)).length, 0, `${label}: nothing posted`);
    }
    assert.equal(await dailyCount(build), before, 'no refused target used the daily cap');
    assert.equal((await actionsFor(build, 'send_message')).filter((a) => a.approval_status === 'pending').length, 0, 'nothing was queued for approval');
  });
});

test('H2-5b: a listed private channel the employee is not a member of, and a listed channel later archived, are refused', async () => {
  await postingOnly(build, [deploys, oldReleases, opsPrivate], async () => {
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, opsPrivate), eq(spaceMembers.user_id, build.userId)));
    const notMember = await call(build, 'send_message', { target: { space_id: opsPrivate }, content: tag('not member') });
    assert.equal(notMember.isError, true, notMember.text);
    await db.insert(spaceMembers).values({ space_id: opsPrivate, user_id: build.userId });

    const beforeArchive = tag('before archive');
    assert.equal((await call(build, 'send_message', { target: { space_id: oldReleases }, content: beforeArchive })).isError, false);
    await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, oldReleases));
    try {
      const archived = await call(build, 'send_message', { target: { space_id: oldReleases }, content: tag('archived') });
      assert.equal(archived.isError, true, archived.text);
      assert.match(archived.text, /not accessible/);
    } finally {
      await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, oldReleases));
    }
  });
});

test('H2-6: the channel list is read from the live row at the final write (a held post approved after its channel left the list is refused)', async () => {
  await postingOnly(build, [deploys], async () => {
    // A post with an argument the tool does not know waits for approval.
    const content = tag('held');
    const held = await call(build, 'send_message', { target: { space_id: deploys }, content, note: 'held' });
    assert.equal(held.isError, false, held.text);
    const [pending] = (await actionsFor(build, 'send_message')).filter((a) => a.approval_status === 'pending'
      && (a.params as Record<string, unknown>)?.content === content);
    assert.ok(pending, 'the post is held for approval');
    await setEmployee(build, { space_ids: [] });
    const result = await approveAction(pending!.id, nadia);
    assert.notEqual(result.status, 'approved', JSON.stringify(result));
    assert.equal((await postedIn(deploys, content)).length, 0, 'nothing was posted');

    // Positive control: the same flow with the channel still listed posts.
    await setEmployee(build, { space_ids: [deploys] });
    const content2 = tag('held then approved');
    assert.equal((await call(build, 'send_message', { target: { space_id: deploys }, content: content2, note: 'held' })).isError, false);
    const [pending2] = (await actionsFor(build, 'send_message')).filter((a) => a.approval_status === 'pending'
      && (a.params as Record<string, unknown>)?.content === content2);
    const ok = await approveAction(pending2!.id, nadia);
    assert.equal(ok.status, 'approved', JSON.stringify(ok));
    assert.equal((await postedIn(deploys, content2)).length, 1);
  });
});

test('H2-7: a task_create held before the switch cannot be approved after it', async () => {
  const title = tag('held task');
  const held = await call(build, 'task_create', { title, project_id: projectId });
  assert.equal(held.isError, false, held.text);
  const [pending] = (await actionsFor(build, 'task_create')).filter((a) => a.approval_status === 'pending'
    && (a.params as Record<string, unknown>)?.title === title);
  assert.ok(pending, 'a Conservative task_create waits for approval');
  await postingOnly(build, [deploys], async () => {
    const result = await approveAction(pending!.id, nadia);
    assert.notEqual(result.status, 'approved', JSON.stringify(result));
    const made = await db.select().from(tasks).where(and(eq(tasks.org_id, orgId), eq(tasks.title, title)));
    assert.equal(made.length, 0);
  });
});

// ─── legacy /mcp (B3) ─────────────────────────────────────────────────────

test('H2-8: on the legacy /mcp route a posting-only key lists no tools and its calls are refused', async () => {
  const listLegacy = async (e: Employee) => {
    const res = await app.request('/mcp/tools', { headers: { Authorization: `Bearer ${e.legacyKey}` } });
    const body = await res.json() as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    return (body.tools ?? body) as Array<{ name: string }>;
  };
  const legacyPost = async (e: Employee, content: string) => app.request('/mcp/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.legacyKey}` },
    body: JSON.stringify({ tool: 'deft_post_message', params: { space_id: deploys, content } }),
  });
  assert.ok((await listLegacy(docs)).length > 0, 'control lists legacy tools');
  const controlContent = tag('legacy control');
  assert.equal((await legacyPost(docs, controlContent)).status, 200);
  await postingOnly(build, [deploys], async () => {
    assert.deepEqual(await listLegacy(build), []);
    const content = tag('legacy refused');
    const res = await legacyPost(build, content);
    assert.equal(res.status, 403, await res.text());
    assert.equal((await postedIn(deploys, content)).length, 0);
  });
});

// ─── channel events, replies and wake-ups (B6) ─────────────────────────────

test('H2-9: no channel events reach a posting-only employee, including one queued before the switch, and /reply is refused', async () => {
  const { event: controlEvent } = await publishMessageEvent(docs);
  assert.ok(controlEvent, 'control event published');
  const delivery = (await pollEvents(docs)).find((e) => e.id === controlEvent.id);
  assert.ok(delivery, 'control receives its event');
  // Finish the control request. While it is in hand, the public room's
  // readers also limit where Docs Bot can write in the later settings test.
  const done = await app.request('/api/agent-channel/v1/ack', {
    method: 'POST',
    headers: { authorization: `Bearer ${docs.channelBearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: controlEvent.id, claim_token: delivery.claim_token, state: 'completed' }),
  });
  assert.equal(done.status, 200, await done.text());

  const { event: early } = await publishMessageEvent(build);
  assert.ok(early, 'event queued before the switch');
  await postingOnly(build, [deploys], async () => {
    assert.deepEqual(await pollEvents(build), [], 'no events, not even the one queued before the switch');
    const { event: late } = await publishMessageEvent(build);
    assert.equal(late, null, 'no new event is published for a posting-only employee');
    const res = await app.request('/api/agent-channel/v1/reply', {
      method: 'POST',
      headers: { authorization: `Bearer ${build.channelBearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ event_id: early!.id, content: tag('reply'), idempotency_key: `h2-reply-${randomUUID()}`, outcome: 'completed' }),
    });
    assert.ok([403, 404].includes(res.status), `reply refused: ${res.status} ${await res.text()}`);
  });
});

test('H2-10: no mention, task or trigger work (including the agent-webhook trigger) is queued for a posting-only employee', async () => {
  const runAll = async (e: Employee) => {
    const [mention] = await db.insert(messages).values({ org_id: orgId, space_id: deploys, user_id: nadia, content: tag('mention') }).returning();
    await handleAgentEmployeeMessage({ id: randomUUID(), name: 'agent-employee-message', data: { messageId: mention!.id, spaceId: deploys, orgId, employeeId: e.id, isDM: false } } as any);
    const taskId = randomUUID();
    await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, title: tag('assigned'), assignee_id: e.userId, number: Math.floor(Math.random() * 1e6), created_by: nadia } as any);
    await handleAgentEmployeeTask({ id: randomUUID(), name: 'agent-employee-task', data: { taskId, orgId, employeeId: e.id, assignedBy: nadia } } as any);
    await handleEmployeeTrigger({ id: randomUUID(), name: 'employee-trigger', data: { org_id: orgId, employee_id: e.id, trigger_kind: 'webhook', context: { hello: 'world' }, goal: 'h2' } } as any);
  };
  await runAll(docs);
  assert.ok((await actionsFor(docs, 'chat_mention')).length > 0, 'control: mention work queued');
  assert.ok((await actionsFor(docs, 'task_assigned')).length > 0, 'control: task work queued');
  assert.ok((await actionsFor(docs, 'trigger_dispatch')).length > 0, 'control: trigger work queued');
  await postingOnly(build, [deploys], async () => {
    const eventsBefore = (await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.agent_employee_id, build.id))).length;
    await runAll(build);
    for (const action of ['chat_mention', 'task_assigned', 'trigger_dispatch']) {
      assert.equal((await actionsFor(build, action)).length, 0, `${action} not queued`);
    }
    const eventsAfter = (await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.agent_employee_id, build.id))).length;
    assert.equal(eventsAfter, eventsBefore, 'no channel event was published');
  });
});

test('H2-10b: a posting-only employee gets no heartbeat tick; the control does', async () => {
  await setEmployee(docs, { heartbeat_enabled: true, last_heartbeat_at: null, heartbeat_interval_min: 5 });
  await postingOnly(build, [deploys], async () => {
    await setEmployee(build, { heartbeat_enabled: true, last_heartbeat_at: null, heartbeat_interval_min: 5 });
    await handleAgentEmployeeHeartbeat({ id: randomUUID(), name: 'agent-employee-heartbeat', data: {} } as any);
    assert.equal((await actionsFor(build, 'heartbeat_tick')).length, 0, 'no tick for the posting-only employee');
    const [buildRow] = await db.select({ last: agentEmployees.last_heartbeat_at }).from(agentEmployees).where(eq(agentEmployees.id, build.id));
    assert.equal(buildRow!.last, null, 'its heartbeat window was not even claimed');
  });
  const [docsRow] = await db.select({ last: agentEmployees.last_heartbeat_at }).from(agentEmployees).where(eq(agentEmployees.id, docs.id));
  assert.notEqual(docsRow!.last, null, 'control: the heartbeat ran for Docs Bot');
  await setEmployee(docs, { heartbeat_enabled: false });
  await setEmployee(build, { heartbeat_enabled: false });
});

// ─── saving the setting (B5) ──────────────────────────────────────────────

test('H2-11: only owners and admins save it; the PUT joins newly listed channels the admin can see and never others', async () => {
  const member = await adminApp(omar).request(`/api/agent-employees/${build.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled_tools: [MARKER], space_ids: [deploys] }),
  });
  assert.equal(member.status, 403);

  // A private channel Nadia is not in, a DM, an archived channel and another
  // workspace's channel are refused with one answer, and nothing is saved.
  await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, oldReleases));
  try {
    for (const bad of [opsPrivate, dmSpace, oldReleases, otherOrgSpace]) {
      const res = await adminApp(nadia).request(`/api/agent-employees/${build.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled_tools: [MARKER], space_ids: [deploys, bad] }),
      });
      const body = await res.json() as any;
      assert.equal(res.status, 400, `${bad}: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'VALIDATION_ERROR');
    }
  } finally {
    await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, oldReleases));
  }
  const [unchanged] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, build.id));
  assert.ok(!(unchanged!.disabled_tools ?? []).includes(MARKER), 'nothing saved');

  // Docs Bot is not in #payroll-review; Nadia is, so listing it joins Docs Bot.
  const ok = await adminApp(nadia).request(`/api/agent-employees/${docs.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled_tools: [MARKER], space_ids: [deploys, payroll] }),
  });
  assert.equal(ok.status, 200, await ok.text());
  try {
    const [saved] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, docs.id));
    assert.deepEqual(saved!.disabled_tools, [MARKER]);
    assert.deepEqual([...(saved!.space_ids ?? [])].sort(), [deploys, payroll].sort());
    const joined = await db.select().from(spaceMembers).where(and(eq(spaceMembers.space_id, payroll), eq(spaceMembers.user_id, docs.userId)));
    assert.equal(joined.length, 1, 'joined the newly listed private channel');
    const content = tag('docs posting-only');
    const sent = await call(docs, 'send_message', { target: { space_id: payroll }, content });
    assert.equal(sent.isError, false, sent.text);
    assert.equal((await postedIn(payroll, content)).length, 1);

    // Switching back removes the marker and keeps the list and memberships.
    const back = await adminApp(nadia).request(`/api/agent-employees/${docs.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled_tools: [] }),
    });
    assert.equal(back.status, 200, await back.text());
    const [after] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, docs.id));
    assert.deepEqual(after!.disabled_tools, []);
    assert.deepEqual([...(after!.space_ids ?? [])].sort(), [deploys, payroll].sort());
  } finally {
    await setEmployee(docs, { disabled_tools: null, space_ids: null });
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, payroll), eq(spaceMembers.user_id, docs.userId)));
  }
});

test('H2-12: unknown deft: entries are refused, and the marker is refused on Defty', async () => {
  const unknown = await adminApp(nadia).request(`/api/agent-employees/${build.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled_tools: ['deft:read-everything'] }),
  });
  assert.equal(unknown.status, 400, await unknown.text());
  const defty = (await ensureDeftyEmployee(orgId)).employeeId;
  createdEmployeeIds.push(defty);
  const res = await adminApp(nadia).request(`/api/agent-employees/${defty}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled_tools: [MARKER], space_ids: [deploys] }),
  });
  assert.ok(res.status >= 400, `refused: ${res.status} ${await res.text()}`);
  const [row] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, defty));
  assert.ok(!(row!.disabled_tools ?? []).includes(MARKER), 'Defty never carries the marker');
  // Positive control: an ordinary per-tool entry still saves.
  const plain = await adminApp(nadia).request(`/api/agent-employees/${build.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled_tools: ['member_list'] }),
  });
  assert.equal(plain.status, 200, await plain.text());
  await setEmployee(build, { disabled_tools: null });
});

test('H2-13: create with the marker and an empty list stays empty; an explicit empty list joins no channel', async () => {
  const create = async (body: Record<string, unknown>) => {
    const res = await adminApp(nadia).request('/api/agent-employees', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `H2 created ${randomUUID().slice(0, 6)}`, role: 'custom', system_prompt: 'h2', ...body }),
    });
    const json = await res.json() as any;
    assert.equal(res.status, 201, JSON.stringify(json));
    createdEmployeeIds.push(json.employee.id);
    createdUserIds.push(json.user_id);
    return json;
  };
  const posting = await create({ disabled_tools: [MARKER], space_ids: [] });
  const [row] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, posting.employee.id));
  assert.deepEqual(row!.disabled_tools, [MARKER]);
  assert.equal((row!.space_ids ?? []).length, 0);
  assert.equal((await db.select().from(spaceMembers).where(eq(spaceMembers.user_id, posting.user_id))).length, 0, 'joined no channel');

  const empty = await create({ space_ids: [] });
  assert.equal((await db.select().from(spaceMembers).where(eq(spaceMembers.user_id, empty.user_id))).length, 0, 'explicit empty joins nothing');

  // Positive control: leaving space_ids out still joins the public channels.
  const defaulted = await create({});
  assert.ok((await db.select().from(spaceMembers).where(eq(spaceMembers.user_id, defaulted.user_id))).length > 0);

  // A private channel the creating admin is not in is refused on create too.
  const res = await adminApp(nadia).request('/api/agent-employees', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'H2 refused', role: 'custom', system_prompt: 'h2', disabled_tools: [MARKER], space_ids: [opsPrivate] }),
  });
  assert.equal(res.status, 400, await res.text());
});

test('H2-14: clone keeps the marker and the channel list', async () => {
  await postingOnly(build, [deploys, payroll], async () => {
    const res = await adminApp(nadia).request(`/api/agent-employees/${build.id}/clone`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    const body = await res.json() as any;
    assert.ok(res.status === 200 || res.status === 201, JSON.stringify(body));
    const cloneId = body.employee?.id ?? body.id;
    createdEmployeeIds.push(cloneId);
    const [clone] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, cloneId));
    createdUserIds.push(clone!.user_id);
    assert.deepEqual(clone!.disabled_tools, [MARKER]);
    assert.deepEqual([...(clone!.space_ids ?? [])].sort(), [deploys, payroll].sort());
    // It joins only its listed channels, not the source's other rooms
    // (#general, and #ops-private, which Nadia is not in).
    const rooms = await db.select({ id: spaceMembers.space_id }).from(spaceMembers).where(eq(spaceMembers.user_id, clone!.user_id));
    assert.deepEqual(rooms.map((r) => r.id).sort(), [deploys, payroll].sort());
  });
});

async function cloneAs(actor: string, e: Employee) {
  const res = await adminApp(actor).request(`/api/agent-employees/${e.id}/clone`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  const body = await res.json() as any;
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(body));
  const cloneId = body.employee?.id ?? body.id;
  createdEmployeeIds.push(cloneId);
  const [clone] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, cloneId));
  createdUserIds.push(clone!.user_id);
  const rooms = await db.select({ id: spaceMembers.space_id }).from(spaceMembers).where(eq(spaceMembers.user_id, clone!.user_id));
  return { clone: clone!, rooms: rooms.map((r) => r.id).sort() };
}

test('H2-15: an admin\'s clone keeps only the listed channels that admin could list (no private channel they are not in, no archived one)', async () => {
  await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, oldReleases));
  try {
    await postingOnly(build, [deploys, payroll, oldReleases], async () => {
      const { clone, rooms } = await cloneAs(priya, build);
      assert.deepEqual(clone.disabled_tools, [MARKER]);
      assert.deepEqual([...(clone.space_ids ?? [])], [deploys]);
      assert.deepEqual(rooms, [deploys]);
    });
  } finally {
    await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, oldReleases));
  }
});

test('an ordinary clone joins the source\'s public channels and only the private ones the cloning admin is in', async () => {
  // Build Bot is in #payroll (Nadia is too) and #ops-private (Omar alone).
  for (const [admin, expected] of [[nadia, [deploys, general, payroll]], [priya, [deploys, general]]] as const) {
    const { clone, rooms } = await cloneAs(admin, build);
    assert.deepEqual(rooms, [...expected].sort());
    assert.deepEqual([...(clone.space_ids ?? [])].sort(), [...expected].sort(), 'its channel list names the same channels');
  }
});

// ─── wake producers (B6) ──────────────────────────────────────────────────

async function triggerJobsFor(e: Employee, kind: string) {
  const rows = await db.execute(sql`SELECT id FROM job_queue WHERE name = 'employee-trigger'
    AND data->>'employee_id' = ${e.id} AND data->>'trigger_kind' = ${kind}`);
  return ((rows as any).rows ?? rows) as unknown[];
}

test('H2-16: mention, task, member.joined, trigger, nudge and task-extract producers pass over a posting-only employee', async () => {
  const kind = `h2.kind.${run}`;
  const subs = ['member.joined', kind, 'event:task-stalled', 'event:task-overdue', 'event:task-extract'];
  await setEmployee(build, { trigger_subscriptions: subs });
  try {
    await postingOnly(build, [deploys], async () => {
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId, spaceId: deploys, actorUserId: nadia, content: tag('mention'), mentionedUserIds: [build.userId, docs.userId],
      });
      assert.ok(targets.employeeIds.includes(docs.id), 'control: the other employee is a target');
      assert.ok(!targets.employeeIds.includes(build.id), 'no mention work for a posting-only employee');

      const taskId = randomUUID();
      await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, title: tag('assign'), number: Math.floor(Math.random() * 1e6), created_by: nadia } as any);
      const task = await dispatchAgentEmployeeTask({ taskId, orgId, assigneeUserId: build.userId, assignedBy: nadia });
      assert.equal(task.queued, false, JSON.stringify(task));

      await emitMemberJoinedTrigger({ org_id: orgId, new_user_id: omar, inviter_user_id: nadia, role: 'member' } as any);
      assert.equal((await triggerJobsFor(build, 'member.joined')).length, 0, 'no member.joined job');

      await handleTriggerDispatch({ id: randomUUID(), name: 'trigger-dispatch', data: { org_id: orgId, trigger_kind: kind, context: {}, goal: 'h2' } } as any);
      assert.equal((await triggerJobsFor(build, kind)).length, 0, 'no trigger fan-out job');

      assert.equal((await findNudgeEmployee(orgId, 'event:task-stalled'))?.id ?? null, null);
      assert.equal((await findNudgeEmployee(orgId, 'event:task-overdue'))?.id ?? null, null);
      assert.equal((await findTaskExtractEmployee(orgId))?.id ?? null, null);
    });
    // Control: the same employee without the setting is found and queued.
    assert.equal((await findNudgeEmployee(orgId, 'event:task-stalled'))?.id, build.id);
    assert.equal((await findTaskExtractEmployee(orgId))?.id, build.id);
    await handleTriggerDispatch({ id: randomUUID(), name: 'trigger-dispatch', data: { org_id: orgId, trigger_kind: kind, context: {}, goal: 'h2' } } as any);
    assert.equal((await triggerJobsFor(build, kind)).length, 1, 'control: trigger fan-out job queued');
  } finally {
    await setEmployee(build, { trigger_subscriptions: [] });
    await db.execute(sql`DELETE FROM job_queue WHERE name = 'employee-trigger' AND data->>'employee_id' = ${build.id}`);
  }
});

// ─── answers that would reveal other rooms (B4) ──────────────────────────

test('H2-17: a thread outside its channels is answered exactly like a missing one', async () => {
  const [dmRoot] = await db.insert(messages).values({ org_id: orgId, space_id: dmSpace, user_id: omar, content: tag('dm root') }).returning();
  const [opsRoot] = await db.insert(messages).values({ org_id: orgId, space_id: opsPrivate, user_id: omar, content: tag('ops root') }).returning();
  const [deployRoot] = await db.insert(messages).values({ org_id: orgId, space_id: deploys, user_id: nadia, content: tag('deploy root') }).returning();
  await postingOnly(build, [deploys], async () => {
    const missing = await call(build, 'send_message', { target: { thread_id: randomUUID() }, content: tag('x') });
    assert.equal(missing.isError, true);
    for (const root of [dmRoot!, opsRoot!]) {
      const res = await call(build, 'send_message', { target: { thread_id: root.id }, content: tag('x') });
      assert.equal(res.isError, true);
      assert.equal(res.text, missing.text, 'same answer as a missing thread');
      assert.ok(!res.text.includes(root.space_id), 'the room id is not named');
    }
    const ok = await call(build, 'send_message', { target: { thread_id: deployRoot!.id }, content: tag('reply') });
    assert.equal(ok.isError, false, ok.text);
  });
});

test('H2-18: a posting-only employee cannot post native references, so they say nothing about what exists', async () => {
  const taskId = randomUUID();
  await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, title: tag('ref target'), number: Math.floor(Math.random() * 1e6), created_by: nadia } as any);
  await postingOnly(build, [deploys], async () => {
    const answers: string[] = [];
    for (const id of [taskId, randomUUID()]) {
      const content = `see [[deft:task:${id}]] ${tag('ref')}`;
      const before = await dailyCount(build);
      const res = await call(build, 'send_message', { target: { space_id: deploys }, content });
      assert.equal(res.isError, true, res.text);
      assert.equal(await dailyCount(build), before, 'the refusal does not use the cap');
      assert.equal((await postedIn(deploys, content)).length, 0);
      answers.push(res.text);
    }
    assert.equal(answers[0], answers[1], 'a real and a made-up task get the same answer');
    assert.match(answers[0]!, /references are not allowed for this employee/);
    const plain = await call(build, 'send_message', { target: { space_id: deploys }, content: tag('plain') });
    assert.equal(plain.isError, false, plain.text);
  });
});

test('H2-19: the legacy action-status route is refused for a posting-only key', async () => {
  const held = await call(build, 'task_create', { title: tag('status task'), project_id: projectId });
  assert.equal(held.isError, false, held.text);
  const [action] = (await actionsFor(build, 'task_create')).slice(-1);
  const status = (e: Employee) => app.request(`/mcp/actions/${action!.id}/status`, { headers: { Authorization: `Bearer ${e.legacyKey}` } });
  const control = await status(build);
  assert.equal(control.status, 200, await control.text());
  await postingOnly(build, [deploys], async () => {
    const res = await status(build);
    assert.equal(res.status, 403, await res.text());
  });
});

test('H2-20: private App tools are refused before any grant or search state is read', async () => {
  const args = { schema_version: 'deft.app_private_mcp_search.v1', grant_id: randomUUID(), query: 'payroll', field_keys: ['name'], cursor: 'stale-cursor' };
  // Control: today's answer for an employee without the setting.
  const control = await call(docs, 'app_private_resource_search', args);
  assert.equal(control.isError, true, control.text);
  assert.doesNotMatch(control.text, /disabled for this agent employee/);
  await postingOnly(build, [deploys], async () => {
    const before = await dailyCount(build);
    for (const tool of ['app_private_resource_search', 'app_private_resource_read', 'app_private_resource_cite']) {
      const res = await call(build, tool, args);
      assert.equal(res.isError, true, `${tool}: ${res.text}`);
      assert.match(res.text, new RegExp(`Tool '${tool}' is disabled for this agent employee`), tool);
      const rpc = await callJsonRpc(build, tool, args);
      assert.match(JSON.stringify(rpc.body), /is disabled for this agent employee/, `JSON-RPC ${tool}`);
    }
    assert.equal(await dailyCount(build), before);
  });
});

test('H2-21: JSON-RPC tools/call checks the setting before an accepted channel event, as the REST call does', async () => {
  const { event } = await publishMessageEvent(build);
  await pollEvents(build);
  await db.insert(agentChannelDeliveryAttempts).values({
    org_id: orgId, agent_employee_id: build.id, event_id: event.id, direction: 'outbound_runtime',
    idempotency_key: `h2-runtime-${randomUUID()}`, status: 'started', request_json: { event_id: event.id },
  });
  try {
    await postingOnly(build, [deploys], async () => {
      const rest = await call(build, 'record_progress', { task_id: randomUUID(), note: 'x' });
      assert.equal(rest.status, 403, rest.text);
      assert.match(rest.text, /Tool 'record_progress' is disabled for this agent employee/);
      const rpc = await callJsonRpc(build, 'record_progress', { task_id: randomUUID(), note: 'x' });
      assert.match(JSON.stringify(rpc.body), /Tool 'record_progress' is disabled for this agent employee/);
      // The started event is live: an allowed tool meets it after the setting check.
      const held = await callJsonRpc(build, 'send_message', { target: { space_id: deploys }, content: tag('rpc held') });
      assert.match(JSON.stringify(held.body), /The active Agent Channel source is no longer accessible/);
      // Positive control: with no started event, the allowed tool posts over JSON-RPC.
      await db.delete(agentChannelDeliveryAttempts).where(eq(agentChannelDeliveryAttempts.event_id, event.id));
      const content = tag('rpc allowed');
      const ok = await callJsonRpc(build, 'send_message', { target: { space_id: deploys }, content });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.error, undefined, JSON.stringify(ok.body));
      assert.notEqual(ok.body.result?.isError, true, JSON.stringify(ok.body));
      assert.equal((await postedIn(deploys, content)).length, 1);
    });
  } finally {
    await db.delete(agentChannelDeliveryAttempts).where(eq(agentChannelDeliveryAttempts.event_id, event.id));
  }
});

test('H2-22: the agent-webhook route answers as before but queues no wake for a posting-only employee', async () => {
  const owner = new Hono();
  owner.use('*', async (c, next) => {
    c.set('user', { id: nadia, org_id: orgId, role: 'owner', email: `${nadia}@example.test` } as any);
    await next();
  });
  owner.route('/api/agent-webhooks', agentWebhookRoutes);
  const open = new Hono();
  open.route('/api/agent-webhooks', publicAgentWebhookRoutes);
  const made = await owner.request('/api/agent-webhooks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent_employee_id: build.id, label: 'h2 hook' }),
  });
  const hook = await made.json() as any;
  assert.equal(made.status, 201, JSON.stringify(hook));
  const fire = async () => {
    const payload = JSON.stringify({ event: 'deploy.finished', id: randomUUID() });
    const res = await open.request(`/api/agent-webhooks/${hook.webhook.slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': `sha256=${createHmac('sha256', hook.hmac_key).update(payload).digest('hex')}` },
      body: payload,
    });
    return { status: res.status, body: await res.json() as any, payload };
  };
  const queued = async (payload: string) => {
    const result = await db.execute(sql`SELECT id FROM job_queue
      WHERE name = 'employee-trigger' AND data->>'employee_id' = ${build.id} AND data::text LIKE ${'%' + JSON.parse(payload).id + '%'}`) as any;
    return (Array.isArray(result) ? result : result.rows ?? []).length as number;
  };
  const control = await fire();
  assert.equal(control.status, 200, JSON.stringify(control.body));
  assert.equal(await queued(control.payload), 1, 'control: the webhook wakes the employee');
  await postingOnly(build, [deploys], async () => {
    const res = await fire();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, control.body, 'the sender sees the same answer');
    assert.equal(await queued(res.payload), 0, 'no employee-trigger job is queued');
  });
});

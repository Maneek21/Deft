/**
 * Long messages get a clear limit: every path where a person (or a connected
 * agent acting for one) writes chat text accepts exactly 10,000 characters and
 * refuses 10,001 with one clear message, storing nothing. Made-up people.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, mock } from 'node:test';
import { createServer } from 'node:http';
import { setupSocket } from '../src/socket.js';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import {
  actionReceipts, agentActions, agentEmployees, jobQueue, messages, notifications, orgMembers, orgs,
  scheduledMessages, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { humanMessagePost, humanSendMessage, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { messagePost, sendMessage } from '../src/lib/mcp-tools/writes.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';

const LIMIT = 10_000;
const TOO_LONG = 'This message is too long. Messages can be up to 10,000 characters, including formatting. Shorten it or split it into parts.';
const orgId = randomUUID(), personId = randomUUID(), agentUserId = randomUUID(), spaceId = randomUUID();
const employeeSlug = `limit-agent-${orgId}`;
let employeeId = '';
let rootId = '';
let app: Hono;
const socketServer = setupSocket(createServer());
const socketCalls = mock.method(socketServer, 'to');

/** Plain text of exactly `length` characters, starting with a tag so each post is distinct. */
const text = (length: number, tag: string) => `${tag} `.padEnd(length, 'x');

const humanCtx = (): HumanToolContext => ({
  org_id: orgId, user_id: personId, role: 'owner', principal_kind: 'human',
  scopes: ['read:workspace', 'read:messages', 'write:messages'],
});
const agentCtx = (): ToolContext => ({ org_id: orgId, employee_id: employeeId, employee_slug: employeeSlug, trust_level: 'autonomous' });

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Message limit', slug: `limit-${orgId}` });
  await db.insert(users).values([
    { id: personId, name: 'Rowan Ash', email: `limit-${personId}@test.local`, kind: 'human', email_verified: true },
    { id: agentUserId, name: 'Limit Helper', kind: 'agent', is_agent: true, email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: personId, role: 'owner' },
    { org_id: orgId, user_id: agentUserId, role: 'member' },
  ]);
  const [employee] = await db.insert(agentEmployees).values({
    org_id: orgId, user_id: agentUserId, name: 'Limit Helper', slug: employeeSlug, role: 'engineering_lead',
    system_prompt: 'test agent for the message limit', trust_level: 'autonomous', is_byoa: true, created_by: personId, runtime_kind: 'hermes', wake_mode: 'external_chat', max_daily_actions: 500,
  }).returning();
  employeeId = employee!.id;
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'limit-general', type: 'public', created_by: personId });
  await db.insert(spaceMembers).values([{ space_id: spaceId, user_id: personId }, { space_id: spaceId, user_id: agentUserId }]);

  const [{ messageRoutes }, { scheduledRoutes }] = await Promise.all([import('../src/routes/messages.js'), import('../src/routes/scheduled.js')]);
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: personId, org_id: orgId, email: `limit-${personId}@test.local`, role: 'owner' } as never);
    await next();
  });
  app.route('/messages', messageRoutes);
  app.route('/scheduled', scheduledRoutes);

  const root = await call('POST', `/messages/${spaceId}`, { content: 'Root note for the limit thread' });
  assert.equal(root.status, 201, JSON.stringify(root.body));
  rootId = root.body.id;
});

after(async () => {
  socketServer.close();
  try {
    await db.delete(actionReceipts).where(eq(actionReceipts.employee_id, employeeId));
    await db.delete(agentActions).where(eq(agentActions.org_id, orgId));
    await db.delete(jobQueue).where(eq(jobQueue.org_id, orgId)); await db.execute(sql`DELETE FROM job_queue WHERE data->>'orgId' = ${orgId}`);
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.delete(scheduledMessages).where(eq(scheduledMessages.org_id, orgId));
    await db.delete(messages).where(eq(messages.org_id, orgId));
    await db.delete(agentEmployees).where(eq(agentEmployees.id, employeeId));
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, spaceId));
    await db.delete(spaces).where(eq(spaces.org_id, orgId));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(users).where(sql`${users.id} IN (${personId}, ${agentUserId})`);
    await db.delete(orgs).where(eq(orgs.id, orgId));
  } catch (error) {
    console.error('cleanup error', error);
  }
});

async function call(method: string, path: string, body: unknown) {
  const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

type Tool = { content?: Array<{ text?: string }>; isError?: boolean };
const toolText = (result: Tool) => result.content?.[0]?.text ?? '';

async function storedWithLength(length: number) {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages)
    .where(and(eq(messages.org_id, orgId), sql`char_length(${messages.content}) = ${length}`));
  return row!.n;
}

function assertRefused(result: { status: number; body: any }) {
  assert.equal(result.status, 400, JSON.stringify(result.body).slice(0, 200));
  assert.deepEqual(result.body, { error: TOO_LONG, code: 'MESSAGE_TOO_LONG' });
}

function assertToolRefused(result: Tool) {
  assert.equal(result.isError, true, toolText(result).slice(0, 200));
  assert.equal(toolText(result), TOO_LONG);
}


async function trace() {
  const counts: Record<string, unknown> = {};
  for (const [name, table] of Object.entries({ messages, scheduledMessages, agentActions, notifications, jobQueue, spaces })) {
    counts[name] = await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.org_id, orgId));
  }
  counts.budget = await db.select({ n: agentEmployees.daily_action_count }).from(agentEmployees).where(eq(agentEmployees.id, employeeId));
  counts.payloadJobs = (await db.execute(sql`SELECT count(*)::int AS n FROM job_queue WHERE data->>'orgId' = ${orgId}`)).rows; counts.receipts = await db.select({n:sql<number>`count(*)::int`}).from(actionReceipts).where(eq(actionReceipts.employee_id,employeeId)); counts.socketBroadcasts = socketCalls.mock.callCount();
  return counts;
}
/** Like noTrace, without the daily action: input that is not too long is charged before the tool answers, as on master. */
async function nothingStored(run: () => Promise<void>) {
  const { budget: _before, ...before } = await trace();
  await run();
  const { budget: _after, ...after } = await trace();
  assert.deepEqual(after, before, 'refusal changes no messages, jobs, approvals, notifications or DM spaces');
}
async function noTrace(run: () => Promise<void>) {
  const before = await trace();
  await run();
  assert.deepEqual(await trace(), before, 'refusal changes no messages, jobs, approvals, notifications, DM spaces or daily budget');
}
const payloads = [
  ['9999 ASCII', 'a'.repeat(9999)], ['10000 ASCII', 'a'.repeat(10000)],
  ['10001 ASCII', 'a'.repeat(10001)], ['250000 ASCII', 'a'.repeat(250000)],
  ['10000 HTML units', '<p>' + 'b'.repeat(9993) + '</p>'], ['10000 padded units', 'b'.repeat(9999) + ' '], ['10000 emoji units', '\u{1f332}'.repeat(5000)],
  ['10001 emoji units', 'a' + '\u{1f332}'.repeat(5000)],
  ['10001 padded', 'a'.repeat(10000) + ' '],
  ['10001 whitespace', ' '.repeat(10001)],
  ['10001 HTML', '<p>' + 'a'.repeat(9994) + '</p>'],
] as const;
for (const [label, content] of payloads) {
  for (const parent_id of [undefined, () => rootId]) test(`HTTP post ${parent_id ? 'thread' : 'channel'} ${label}`, async () => {
    const run = async () => {
      const result = await call('POST', `/messages/${spaceId}`, { content, parent_id: parent_id?.() });
      if (content.length > 10000) assertRefused(result);
      else { assert.equal(result.status, 201); assert.equal(result.body.content, content, 'accepted text is not truncated'); }
    };
    if (content.length > 10000) await noTrace(run); else await run();
  });
  test(`HTTP edit ${label}`, async () => {
    const posted = await call('POST', `/messages/${spaceId}`, { content: 'Maple original' });
    assert.equal(posted.status, 201);
    const run = async () => {
      const result = await call('PATCH', `/messages/${posted.body.id}`, { content });
      if (content.length > 10000) assertRefused(result); else assert.equal(result.status, 200);
      const [row] = await db.select().from(messages).where(eq(messages.id, posted.body.id));
      assert.equal(row!.content, content.length > 10000 ? 'Maple original' : content);
    };
    if (content.length > 10000) await noTrace(run); else await run();
  });
  test(`scheduled ${label}`, async () => {
    const run = async () => {
      const result = await call('POST', '/scheduled', { space_id: spaceId, content, scheduled_for: '2099-01-01T00:00:00Z' });
      if (content.length > 10000) assertRefused(result); else { assert.equal(result.status, 201); assert.equal(result.body.content, content.trim(), 'a scheduled message is stored trimmed, as on master'); }
    };
    if (content.length > 10000) await noTrace(run); else await run();
  });
  for (const kind of ['human-post', 'human-send', 'agent-post', 'agent-send'] as const) test(`${kind} ${label}`, async () => {
    const run = async () => {
      const args = { space_id: spaceId, content, target: { space_id: spaceId }, caller_employee_slug: employeeSlug, idempotency_key: randomUUID() };
      const result = await (kind === 'human-post' ? humanMessagePost(args, humanCtx()) : kind === 'human-send' ? humanSendMessage(args, humanCtx()) : kind === 'agent-post' ? messagePost({ caller_employee_slug: employeeSlug, space_id: spaceId, content }, agentCtx()) : sendMessage({ caller_employee_slug: employeeSlug, target: { space_id: spaceId }, content }, agentCtx())) as Tool;
      if (content.length > 10000) assertToolRefused(result); else {
        assert.ok(!result.isError, toolText(result));
        const rows = await db.select().from(messages).where(and(eq(messages.org_id, orgId), eq(messages.content, content)));
        assert.ok(rows.length > 0, 'full content persisted');
      }
    };
    if (content.length > 10000) await noTrace(run); else await run();
  });
}
for (const tool of ['message_post', 'send_message'] as const) for (const unhealthy of [false, true]) test(`real MCP ${tool} unhealthy=${unhealthy}: refuses without charging daily budget`, async () => {
  const { issueEmployeeToken } = await import('../src/lib/mcp-token.js');
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const token = await issueEmployeeToken(orgId, employeeId);
  const mcp = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  await db.update(agentEmployees).set({ unhealthy, daily_action_count: 0, max_daily_actions: 500 }).where(eq(agentEmployees.id, employeeId));
  try {
    await noTrace(async () => {
      const res = await mcp.request('/api/mcp/v1/tools/call', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: tool, arguments: { caller_employee_slug: employeeSlug, space_id: spaceId, target: { space_id: spaceId }, content: 'x'.repeat(10001) } }) });
      assert.equal(res.status, 200);
      assertToolRefused(await res.json() as Tool);
    });
  } finally {
    await db.update(agentEmployees).set({ unhealthy: false }).where(eq(agentEmployees.id, employeeId));
    await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId}`);
  }
});
test('forwarding legacy content exceeding 10000 remains exempt', async () => {
  const [original] = await db.insert(messages).values({ org_id: orgId, space_id: spaceId, user_id: personId, content: 'x'.repeat(10001) }).returning();
  const result = await call('POST', '/messages/forward', { message_id: original!.id, target_space_id: spaceId });
  assert.equal(result.status, 201);
  assert.ok(result.body.content.includes(original!.content));
});
for (const body of [{ text: 'x'.repeat(10001) }, { message: 'x'.repeat(10001) }, { content: { text: 'x'.repeat(10001) } }, { content: ['x'.repeat(10001)] }]) test(`alternative body shape ${Object.keys(body)}`, async () => {
  await noTrace(async () => assert.equal((await call('POST', `/messages/${spaceId}`, body)).status, 400));
});

for (const kind of ['human-post', 'human-send', 'agent-post', 'agent-send'] as const) test(`${kind} overlong thread reply leaves no trace`, async () => {
  await noTrace(async () => {
    const content = 'x'.repeat(10001);
    const result = await (kind === 'human-post' ? humanMessagePost({ space_id: spaceId, parent_id: rootId, content, idempotency_key: randomUUID() }, humanCtx()) : kind === 'human-send' ? humanSendMessage({ target: { thread_id: rootId }, content, idempotency_key: randomUUID() }, humanCtx()) : kind === 'agent-post' ? messagePost({ caller_employee_slug: employeeSlug, space_id: spaceId, parent_id: rootId, content }, agentCtx()) : sendMessage({ caller_employee_slug: employeeSlug, target: { thread_id: rootId }, content }, agentCtx())) as Tool;
    assertToolRefused(result);
  });
});
test('built-in Defty post_message remains exempt and preserves all content', async () => {
  const { executeActionDirect } = await import('../src/lib/agent-actions.js');
  const content = 'Defty generated '.padEnd(20000, 'x');
  await executeActionDirect('post_message', { space_id: spaceId, content }, orgId, personId, null, 'auto');
  const rows = await db.select().from(messages).where(and(eq(messages.org_id, orgId), eq(messages.content, content)));
  assert.equal(rows.length, 1);
});
for (const tool of ['message_post', 'send_message']) for (const content of [42, {}, ['hello'], true]) test(`public MCP ${tool} rejects non-string ${JSON.stringify(content)} with the requires-content error and stores nothing (only a length refusal skips the daily action)`, async () => {
  const { issueEmployeeToken } = await import('../src/lib/mcp-token.js');
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const token = await issueEmployeeToken(orgId, employeeId);
  const mcp = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  try {
    await nothingStored(async () => {
      const response = await mcp.request('/api/mcp/v1/tools/call', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: tool, arguments: { caller_employee_slug: employeeSlug, space_id: spaceId, target: { space_id: spaceId }, content } }) });
      assert.equal(response.status, 200);
      const result = await response.json() as Tool;
      assert.equal(result.isError, true);
      assert.equal(result.content?.[0]?.text, `${tool} requires content`);
    });
  } finally { await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId}`); }
});

// Real authenticated endpoint: validation must win over the daily cap and never charge it.
for (const tool of ['message_post','send_message']) for (const cap of [0,500]) {
  for (const [label,content] of [['ASCII','x'.repeat(10001)],['whitespace',' '.repeat(10001)],['emoji','x'+'??'.repeat(5000)],['HTML','<p>'+'x'.repeat(9994)+'</p>']] as const) {
    test(`r2 endpoint ${tool} count=${cap}: ${label} refusal is atomic`,async () => {
      const {issueEmployeeToken} = await import('../src/lib/mcp-token.js');
      const {mcpServerV1Routes} = await import('../src/routes/mcp-server-v1.js');
      const token = await issueEmployeeToken(orgId,employeeId);
      await db.update(agentEmployees).set({daily_action_count:cap,max_daily_actions:500}).where(eq(agentEmployees.id,employeeId));
      try {
        await noTrace(async () => {
          const res = await new Hono().route('/api/mcp/v1',mcpServerV1Routes).request('/api/mcp/v1/tools/call',{
            method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
            body:JSON.stringify({name:tool,arguments:{caller_employee_slug:employeeSlug,space_id:spaceId,target:{thread_id:rootId},parent_id:rootId,content}}),
          });
          assert.equal(res.status,200); assertToolRefused(await res.json() as Tool);
        });
      } finally {
        await db.update(agentEmployees).set({daily_action_count:0}).where(eq(agentEmployees.id,employeeId));
        await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId}`);
      }
    });
  }
  for (const content of [null,42,{},['Cedar'],true]) test(`r2 endpoint ${tool} count=${cap} non-string ${JSON.stringify(content)} names ${cap ? 'the full daily cap first, as on master' : 'requires content'}`,async () => {
    const {issueEmployeeToken} = await import('../src/lib/mcp-token.js');
    const {mcpServerV1Routes} = await import('../src/routes/mcp-server-v1.js');
    const token = await issueEmployeeToken(orgId,employeeId);
    await db.update(agentEmployees).set({daily_action_count:cap,max_daily_actions:500}).where(eq(agentEmployees.id,employeeId));
    try {
      const res = await new Hono().route('/api/mcp/v1',mcpServerV1Routes).request('/api/mcp/v1/tools/call',{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
        body:JSON.stringify({name:tool,arguments:{caller_employee_slug:employeeSlug,space_id:spaceId,target:{space_id:spaceId},content}}),
      });
      assert.equal(res.status,200); const result = await res.json() as Tool;
      assert.equal(result.isError,true); assert.match(toolText(result), cap ? /Daily action limit reached/ : /requires content/);
    } finally {
      await db.update(agentEmployees).set({daily_action_count:0}).where(eq(agentEmployees.id,employeeId));
      await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId}`);
    }
  });
}


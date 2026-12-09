/**
 * Long messages get a clear limit: every path where a person (or a connected
 * agent acting for one) writes chat text accepts exactly 10,000 characters and
 * refuses 10,001 with one clear message, storing nothing. Made-up people.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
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
const TOO_LONG = 'Message is too long (10,000 characters max).';
const orgId = randomUUID(), personId = randomUUID(), agentUserId = randomUUID(), spaceId = randomUUID();
const employeeSlug = `limit-agent-${orgId}`;
let employeeId = '';
let rootId = '';
let app: Hono;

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
    system_prompt: 'test agent for the message limit', trust_level: 'autonomous', is_byoa: true, created_by: personId,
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
  try {
    await db.delete(actionReceipts).where(eq(actionReceipts.employee_id, employeeId));
    await db.delete(agentActions).where(eq(agentActions.agent_employee_id, employeeId));
    await db.delete(jobQueue).where(eq(jobQueue.org_id, orgId));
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

test('posting in a channel: exactly 10,000 characters is accepted, 10,001 is refused and nothing is stored', async () => {
  assert.equal((await call('POST', `/messages/${spaceId}`, { content: text(LIMIT, 'web-post') })).status, 201);
  assertRefused(await call('POST', `/messages/${spaceId}`, { content: text(LIMIT + 1, 'web-post-long') }));
});

test('replying in a thread: exactly 10,000 characters is accepted, 10,001 is refused', async () => {
  const ok = await call('POST', `/messages/${spaceId}`, { content: text(LIMIT, 'web-reply'), parent_id: rootId });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.parent_id, rootId);
  assertRefused(await call('POST', `/messages/${spaceId}`, { content: text(LIMIT + 1, 'web-reply-long'), parent_id: rootId }));
});

test('editing a message: exactly 10,000 characters is accepted, 10,001 is refused and the message keeps its text', async () => {
  const posted = await call('POST', `/messages/${spaceId}`, { content: 'A short note to edit' });
  assert.equal(posted.status, 201);
  assert.equal((await call('PATCH', `/messages/${posted.body.id}`, { content: text(LIMIT, 'web-edit') })).status, 200);
  assertRefused(await call('PATCH', `/messages/${posted.body.id}`, { content: text(LIMIT + 1, 'web-edit-long') }));
  const [row] = await db.select({ content: messages.content }).from(messages).where(eq(messages.id, posted.body.id));
  assert.equal(row!.content, text(LIMIT, 'web-edit'));
});

test('a person posting through MCP (message_post and send_message): 10,000 accepted, 10,001 refused with the same text', async () => {
  const post = await humanMessagePost({ space_id: spaceId, content: text(LIMIT, 'mcp-post'), idempotency_key: randomUUID() }, humanCtx()) as Tool;
  assert.ok(!post.isError, toolText(post));
  assertToolRefused(await humanMessagePost({ space_id: spaceId, content: text(LIMIT + 1, 'mcp-post-long'), idempotency_key: randomUUID() }, humanCtx()) as Tool);

  const sent = await humanSendMessage({ target: { space_id: spaceId }, content: text(LIMIT, 'mcp-send'), idempotency_key: randomUUID() }, humanCtx()) as Tool;
  assert.ok(!sent.isError, toolText(sent));
  assertToolRefused(await humanSendMessage({ thread_id: rootId, content: text(LIMIT + 1, 'mcp-send-long'), idempotency_key: randomUUID() }, humanCtx()) as Tool);
});

test('a connected agent (message_post and send_message): 10,000 accepted, 10,001 refused with the same text, nothing queued', async () => {
  const post = await messagePost({ space_id: spaceId, content: text(LIMIT, 'agent-post') } as never, agentCtx()) as Tool;
  assert.ok(!post.isError, toolText(post));
  assertToolRefused(await messagePost({ space_id: spaceId, content: text(LIMIT + 1, 'agent-post-long') } as never, agentCtx()) as Tool);

  const sent = await sendMessage({ caller_employee_slug: employeeSlug, target: { space_id: spaceId }, content: text(LIMIT, 'agent-send') } as never, agentCtx()) as Tool;
  assert.ok(!sent.isError, toolText(sent));
  assertToolRefused(await sendMessage({ caller_employee_slug: employeeSlug, target: { space_id: spaceId }, content: text(LIMIT + 1, 'agent-send-long') } as never, agentCtx()) as Tool);

  const queued = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.agent_employee_id, employeeId), sql`${agentActions.params}::text LIKE '%-long %'`));
  assert.deepEqual(queued, [], 'a refused message is not queued for approval');
});

test('scheduling a message: exactly 10,000 characters is accepted, 10,001 is refused', async () => {
  const scheduledFor = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  assert.equal((await call('POST', '/scheduled', { space_id: spaceId, content: text(LIMIT, 'scheduled'), scheduled_for: scheduledFor })).status, 201);
  assertRefused(await call('POST', '/scheduled', { space_id: spaceId, content: text(LIMIT + 1, 'scheduled-long'), scheduled_for: scheduledFor }));
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(scheduledMessages)
    .where(and(eq(scheduledMessages.org_id, orgId), sql`char_length(${scheduledMessages.content}) > ${LIMIT}`));
  assert.equal(row!.n, 0);
});

test('no refused message was stored on any path', async () => {
  assert.equal(await storedWithLength(LIMIT + 1), 0);
});

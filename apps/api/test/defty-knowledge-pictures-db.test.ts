/**
 * What Defty writes on a Knowledge page holds no picture from another site: it is stored as a link. What people and
 * connected agents write stays as it is.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/defty-knowledge-pictures-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentActions, messages, wikiPages } from '@deft/db/schema';
import { executeAction, executeActionDirect } from '../src/lib/agent-actions.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { db } from '../src/lib/db.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { executeWikiCreate, executeWikiUpdate } from '../src/lib/mcp-tools/wiki-create.js';
import { wikiProposalTargetValues } from '../src/lib/wiki-proposal-target.js';
import { knowledgeRoutes } from '../src/routes/knowledge.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { handleMemoryExtract } from '../src/workers/handlers/memory-extract.js';
import { durabilityDatabaseUrl, setupDurabilityFixture, type DurabilityFixture } from './fixtures/agent-action-durability-fixture.js';

const canRun = Boolean(durabilityDatabaseUrl);
const CAT = '![a cat](https://pics.test/1.png)', LINK = '[\\[Image\\] a cat](https://pics.test/1.png)';
const DOG = '![a dog](https://pics.test/2.png)';
let f: DurabilityFixture;
let defty: { employeeId: string; userId: string; slug: string };
let app: Hono;

before(async () => {
  if (!canRun) return;
  f = await setupDurabilityFixture('KP');
  defty = await ensureDeftyEmployee(f.orgId) as typeof defty;
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: f.requesterId, org_id: f.orgId, role: 'owner' } as any);
    await next();
  });
  app.route('/spaces', knowledgeRoutes);
  app.route('/wiki', wikiRoutes);
});
after(async () => { if (f) await f.teardown(); });

const unique = (name: string) => `${name} ${randomUUID().slice(0, 8)}`;
const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
async function stored(title: string): Promise<string> {
  const pages = await db.select({ content: wikiPages.content }).from(wikiPages).where(eq(wikiPages.title, title));
  assert.equal(pages.length, 1, title);
  return pages[0]!.content;
}
async function page(content: string): Promise<{ title: string; slug: string; id: string }> {
  const title = unique('Page');
  const [row] = await db.insert(wikiPages).values({ org_id: f.orgId, scope: 'org', type: 'fact', title, slug: slugOf(title), content }).returning();
  return { title, slug: row!.slug, id: row!.id };
}
const send = async (method: string, path: string, body: object) => {
  const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};

/** A card made earlier and run now. */
async function runCard(action: string, params: Record<string, unknown>, source: string | null = null) {
  const [row] = await db.insert(agentActions).values({
    org_id: f.orgId, user_id: f.requesterId, action, params, approval_tier: 'quick', approval_status: 'approved', source,
    ...await wikiProposalTargetValues(action, params, f.orgId, f.requesterId),
  }).returning();
  const result = await executeAction(row!.id, action, params, f.orgId, f.requesterId, { approvedByUserId: f.requesterId });
  assert.equal(result.success, true, JSON.stringify(result));
}

test('a new page of Defty, written at once and from a card', { skip: !canRun }, async () => {
  for (const write of [
    (params: Record<string, unknown>) => executeActionDirect('wiki_write', params, f.orgId, f.requesterId, null, 'quick', { source: 'plan' }),
    (params: Record<string, unknown>) => runCard('wiki_write', params),
    (params: Record<string, unknown>) => executeToolCall('wiki_write', params, f.orgId, f.requesterId),
  ]) {
    const title = unique('Written');
    await write({ title, content: `Text ${CAT} \`${CAT}\``, type: 'fact' });
    assert.equal(await stored(title), `Text ${LINK} \`${CAT}\``);
  }
});

test('Defty changes a page: a picture that was there stays, a new one is a link', { skip: !canRun }, async () => {
  for (const write of [
    (params: Record<string, unknown>) => runCard('wiki_write', params),
    (params: Record<string, unknown>) => executeToolCall('wiki_write', params, f.orgId, f.requesterId),
  ]) {
    const existing = await page(DOG);
    await write({ slug: existing.slug, content: `${DOG}\n\n${CAT}` });
    assert.equal(await stored(existing.title), `${DOG}\n\n${LINK}`);
  }
});

test('Defty adds knowledge to a room', { skip: !canRun }, async () => {
  const space_name = (await f.client.query('SELECT name FROM spaces WHERE id = $1', [f.spaceId])).rows[0].name;
  const card = unique('Card'), tool = unique('Tool');
  await runCard('add_knowledge', { title: card, content: CAT, type: 'note', space_name, resolved_space_id: f.spaceId });
  await executeToolCall('add_knowledge', { title: tool, content: CAT, type: 'note', space_name }, f.orgId, f.requesterId);
  for (const title of [card, tool]) assert.equal(await stored(title), LINK);
});

test('what Defty captures from chat, as a new page and as an addition', { skip: !canRun }, async () => {
  const ctx = { org_id: f.orgId, employee_id: defty.employeeId, employee_slug: defty.slug, trust_level: 'standard' } as any;
  const title = unique('Captured');
  const created = await executeWikiCreate({ title, content: CAT, type: 'fact', scope: 'org' } as any, ctx, { skipReceipt: true });
  assert.notEqual(created.isError, true, JSON.stringify(created));
  assert.equal(await stored(title), LINK);
  const existing = await page(DOG);
  const updated = await executeWikiUpdate({ slug: existing.slug, patch: { content: `${DOG}\n\n${CAT}` } } as any, ctx, { skipReceipt: true });
  assert.notEqual(updated.isError, true, JSON.stringify(updated));
  assert.equal(await stored(existing.title), `${DOG}\n\n${LINK}`);
});

test('the automatic extraction from chat', { skip: !canRun }, async () => {
  const [message] = await db.insert(messages).values({ org_id: f.orgId, space_id: f.spaceId, user_id: f.requesterId, content: 'We decided.' }).returning();
  const run = async (answer: object) => {
    (globalThis as any).__mockMemoryExtractResult = () => answer;
    try {
      await handleMemoryExtract({ data: { messageId: message!.id, spaceId: f.spaceId, content: 'We decided.', orgId: f.orgId, userId: f.requesterId, facts: ['We decided.'], decision: null } } as any);
    } finally { delete (globalThis as any).__mockMemoryExtractResult; }
  };
  const title = unique('Extracted');
  await run({ action: 'create', title, slug: slugOf(title), type: 'fact', content: CAT, summary: 'x', related_slugs: [] });
  assert.equal(await stored(title), LINK);
  const existing = await page(DOG);
  await run({ action: 'update', slug: existing.slug, content: CAT, related_slugs: [] });
  assert.equal(await stored(existing.title), `${DOG}\n\n${LINK}`);
});

test('Save to Knowledge from an answer of Defty, and from a forward of one; a person’s message stays', { skip: !canRun }, async () => {
  const say = async (user_id: string, metadata: object | null) => (await db.insert(messages).values({
    org_id: f.orgId, space_id: f.spaceId, user_id, content: CAT, metadata }).returning())[0]!.id;
  const answer = await say(defty.userId, { is_agent_reply: true });
  for (const [source, content] of [
    [answer, LINK],
    [await say(f.requesterId, { forwarded: true, forwarded_answer: true }), LINK],
    [await say(f.requesterId, { forwarded_from: { message_id: answer } }), LINK],
    // The mark of a reply is on what a connected agent says too.
    [await say(f.requesterId, { is_agent_reply: true }), CAT],
    [await say(f.requesterId, { forwarded_from: { message_id: await say(f.requesterId, { is_agent_reply: true }) } }), CAT],
    [await say(f.requesterId, null), CAT],
    [await say(f.requesterId, { forwarded: true }), CAT],
  ] as const) {
    const title = unique('Saved');
    const saved = await send('POST', `/spaces/${f.spaceId}/knowledge`, { type: 'decision', title, content: CAT, source_message_id: source });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.content, await stored(title)], [content, content]);
  }
});

test('people and connected agents write as before', { skip: !canRun }, async () => {
  const panel = unique('Panel'), own = unique('Own'), key = unique('Key');
  assert.equal((await send('POST', `/spaces/${f.spaceId}/knowledge`, { type: 'note', title: panel, content: CAT })).status, 201);
  assert.equal((await send('POST', '/wiki', { type: 'fact', title: own, content: CAT })).status, 201);
  // An agent connected with an API key, whose proposal a person approved.
  await runCard('wiki_write', { title: key, content: CAT, type: 'fact' }, 'mcp_api');
  for (const title of [panel, own, key]) assert.equal(await stored(title), CAT);
  // A person puts the picture back on a page Defty wrote, and it stays when Defty changes the page.
  const written = unique('Written');
  await runCard('wiki_write', { title: written, content: CAT, type: 'fact' });
  assert.equal((await send('PATCH', `/wiki/${slugOf(written)}`, { content: CAT })).status, 200);
  await runCard('wiki_write', { slug: slugOf(written), content: `${CAT} More.` });
  assert.equal(await stored(written), `${CAT} More.`);
});

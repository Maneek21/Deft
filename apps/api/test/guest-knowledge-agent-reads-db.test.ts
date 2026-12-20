/**
 * Guest Knowledge limits on the agent's reads and on later citations.
 *
 * A guest reads a company (scope 'org') page or decision only when it came out
 * of one of their rooms (space_id or origin_space_id). An agent answering in
 * a room with a guest in it is held to the same rule, so it never quotes a
 * company page the guest could not open:
 * - memory_recall and platform_context in that room leave such pages out; in
 *   a room of members only they are kept;
 * - retrieveContext with the room's readers leaves out such pages and
 *   decisions, not only org memory.
 * The room of the delivery an agent is handling binds the same rule on the
 * server: platform_context, memory_recall and memory_list hold company pages
 * to that room's readers even when the call leaves the room out or names a
 * room of members only. A room page (scope 'space') of another room, the
 * agent's own included, is held the same way, while the delivery room's own
 * room pages stay readable. A call that names another room than the
 * delivery's, or a blank room, is refused.
 * Citing a message from the guest's room on an existing company page
 * (wiki_upsert, wiki_update) adds a citation and never moves the page's
 * origin, so the page stays hidden from the guest.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const word = `ledgerfinch${run}`;
const org = randomUUID();
const mia = randomUUID(), gail = randomUUID(), ada = randomUUID(), employee = randomUUID();
const guestRoom = randomUUID(), memberRoom = randomUUID();
const guestTrigger = randomUUID(), memberTrigger = randomUUID(), citing = randomUUID();
const adaSlug = `ada-${run}`;
// Deliveries to the agent: one in the guest room by column, one naming the
// guest room only in its payload, one in the members' room.
const guestEvent = randomUUID(), guestPayloadEvent = randomUUID(), memberEvent = randomUUID();

const keys = [
  'org-plain', 'org-from-room', 'decision-org', 'decision-room', 'cite-upsert', 'cite-update', 'cite-kept',
  // Room pages: a member's and the agent's own in the members' room, the
  // same two in the guest room.
  'room-member', 'room-member-own', 'room-guest', 'room-guest-own',
] as const;
type Key = typeof keys[number];
const pageId = Object.fromEntries(keys.map((key) => [key, randomUUID()])) as Record<Key, string>;
const slug = (key: Key) => `${key}-${run}`;

let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;

async function q(text: string, values: unknown[] = []) {
  return client!.query(text, values);
}

async function page(key: Key, type: string, originSpaceId: string | null, confidence = 0.9) {
  await q(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, confidence, origin_space_id, created_via, search_vector)
    VALUES ($1, $2, 'org', $3, $4, $5, $6, $7, $8, $9, 'manual', to_tsvector('english', $4 || ' ' || $7))`,
  [pageId[key], org, type, `${word} ${slug(key)}`, slug(key), `About ${word}`, `The ${word} text of ${slug(key)}.`, confidence, originSpaceId]);
}

/** A room (scope 'space') page in `spaceId`: a member's, or the agent's own memory (no user). */
async function roomPage(key: Key, spaceId: string, own: boolean) {
  await q(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, confidence, space_id, user_id, agent_employee_id, created_via, search_vector)
    VALUES ($1, $2, 'space', 'fact', $3, $4, $5, $6, 0.5, $7, $8, $9, 'manual', to_tsvector('english', $3 || ' ' || $6))`,
  [pageId[key], org, `${word} ${slug(key)}`, slug(key), `About ${word}`, `The ${word} text of ${slug(key)}.`, spaceId, own ? null : mia, own ? employee : null]);
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Guest agent reads org', `guest-agent-${run}`]);
  for (const [id, name, kind, role] of [
    [mia, 'Mia Member', 'human', 'member'], [gail, 'Gail Guest', 'human', 'guest'], [ada, 'Ada Agent', 'agent', 'member'],
  ] as const) {
    await q('INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)',
      [id, `${name.split(' ')[0]!.toLowerCase()}-${run}@guest-agent.test`, name, kind, kind === 'agent']);
    await q('INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3)', [org, id, role]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions, daily_action_count, created_by, is_active, is_deleted, is_byoa)
    VALUES ($1, $2, $3, 'Ada Agent', $4, 'custom', 'test', 'autonomous', 50, 0, $5, true, false, true)`, [employee, org, ada, adaSlug, mia]);
  for (const [id, name, members] of [[guestRoom, 'guest-room', [mia, gail, ada]], [memberRoom, 'member-room', [mia, ada]]] as const) {
    await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, org, `${name}-${run}`, 'private', mia]);
    for (const userId of members) await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [id, userId]);
  }
  for (const [id, spaceId, content] of [
    [guestTrigger, guestRoom, `What do we know about ${word}?`],
    [memberTrigger, memberRoom, `What do we know about ${word}?`],
    [citing, guestRoom, `A note on ${word} from the guest room`],
  ] as const) {
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
      [id, org, spaceId, mia, content]);
  }
  for (const [id, spaceId, payloadSpaceId, sourceId] of [
    [guestEvent, guestRoom, null, guestTrigger],
    [guestPayloadEvent, null, guestRoom, guestTrigger],
    [memberEvent, memberRoom, null, memberTrigger],
  ] as const) {
    await q(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, payload, idempotency_key)
      VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $6::jsonb, $7)`,
    [id, org, employee, sourceId, spaceId, JSON.stringify(payloadSpaceId ? { space_id: payloadSpaceId } : {}), `guest-agent-${id}`]);
  }
  // The most trusted page, so a short context list in a members' room keeps it.
  await page('org-plain', 'fact', null, 0.99);
  await page('org-from-room', 'fact', guestRoom);
  await page('decision-org', 'decision', null);
  await page('decision-room', 'decision', guestRoom);
  await page('cite-upsert', 'fact', null);
  await page('cite-update', 'fact', null);
  await page('cite-kept', 'fact', memberRoom);
  await roomPage('room-member', memberRoom, false);
  await roomPage('room-member-own', memberRoom, true);
  await roomPage('room-guest', guestRoom, false);
  await roomPage('room-guest-own', guestRoom, true);
  ready = true;
});

after(async () => {
  if (ready && client) {
    for (const text of [
      'DELETE FROM notifications WHERE org_id = $1',
      'DELETE FROM job_queue WHERE org_id = $1',
      'DELETE FROM agent_actions WHERE org_id = $1',
      'DELETE FROM agent_channel_events WHERE org_id = $1',
      'DELETE FROM wiki_ops_log WHERE org_id = $1',
      'DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)',
      'DELETE FROM wiki_citations WHERE org_id = $1',
      'DELETE FROM wiki_pages WHERE org_id = $1',
      'DELETE FROM messages WHERE org_id = $1',
      'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)',
      'DELETE FROM spaces WHERE org_id = $1',
      'DELETE FROM agent_employees WHERE org_id = $1',
      'DELETE FROM org_members WHERE org_id = $1',
      'DELETE FROM orgs WHERE id = $1',
    ]) await q(text, [org]).catch(() => undefined);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[mia, gail, ada]]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

const agentCtx = (channel_event_id?: string) => ({
  org_id: org, employee_id: employee, employee_slug: adaSlug, trust_level: 'autonomous' as const,
  ...(channel_event_id ? { channel_event_id } : {}),
});

/** The fixture keys whose slug appears in `payload`. */
function found(payload: unknown): Set<Key> {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Set(keys.filter((key) => text.includes(slug(key))));
}

function assertKeys(seen: Set<Key>, include: Key[], exclude: Key[], label: string) {
  for (const key of include) assert.ok(seen.has(key), `${label}: ${key} must be shown`);
  for (const key of exclude) assert.ok(!seen.has(key), `${label}: ${key} must be hidden`);
}

async function guestSees(key: Key): Promise<boolean> {
  const { visibleWikiPageCondition } = await import('../src/lib/wiki-visibility.js');
  const { wikiPages } = await import('@deft/db/schema');
  const { and, eq } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db.js');
  const rows = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId[key]), visibleWikiPageCondition(gail, org)));
  return rows.length > 0;
}

describe('an agent answering in a room with a guest', { skip: !url }, () => {
  test('memory_recall leaves out company pages from outside the guest\'s rooms', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { memoryRecall } = await import('../src/lib/mcp-tools/memory.js');
    const recall = async (space_id: string, scope?: 'org' | 'all') => {
      const result = await memoryRecall({ caller_employee_slug: adaSlug, query: word, limit: 25, space_id, ...(scope ? { scope } : {}) }, agentCtx());
      assert.ok(!result.isError, JSON.stringify(result));
      return found((result.content[0] as { text: string }).text);
    };
    for (const scope of ['all', 'org'] as const) {
      assertKeys(await recall(guestRoom, scope), ['org-from-room'], ['org-plain', 'cite-upsert', 'cite-kept'], `guest room (${scope})`);
      assertKeys(await recall(memberRoom, scope), ['org-plain', 'org-from-room', 'cite-kept'], [], `member room (${scope})`);
    }
  });

  test('platform_context leaves them out, with or without a triggering message', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { platformContext, _clearPlatformContextCache } = await import('../src/lib/mcp-tools/context.js');
    const context = async (space_id: string, triggering_message_id?: string) => {
      _clearPlatformContextCache();
      const result = await platformContext({
        caller_employee_slug: adaSlug,
        trigger: triggering_message_id ? { kind: 'message', space_id, triggering_message_id } : { kind: 'channel_wake', space_id },
      }, agentCtx());
      assert.ok(!result.isError, JSON.stringify(result));
      return found(result.content[0]!.text);
    };
    assertKeys(await context(guestRoom, guestTrigger), ['org-from-room'], ['org-plain'], 'guest room, query');
    assertKeys(await context(guestRoom), ['org-from-room'], ['org-plain'], 'guest room, no query');
    assert.ok((await context(memberRoom, memberTrigger)).has('org-plain'), 'member room, query keeps company pages');
    assert.ok((await context(memberRoom)).has('org-plain'), 'member room, no query keeps company pages');

    // A cached answer for the room is checked against who is in the room now.
    _clearPlatformContextCache();
    const { platformContext: again } = await import('../src/lib/mcp-tools/context.js');
    const first = await again({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake', space_id: memberRoom } }, agentCtx());
    assert.ok(found(first.content[0]!.text).has('org-plain'));
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [memberRoom, gail]);
    try {
      const cached = await again({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake', space_id: memberRoom } }, agentCtx());
      assert.ok(JSON.parse(cached.content[0]!.text)._cache_hit, 'served from the cache');
      assert.ok(!found(cached.content[0]!.text).has('org-plain'), 'a guest who joined the room is not shown the cached company page');
    } finally {
      await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [memberRoom, gail]);
      _clearPlatformContextCache();
    }
  });

  test('retrieveContext with the room\'s readers leaves out company pages and decisions from elsewhere', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { retrieveContext } = await import('../src/lib/retrieve-context.js');
    const { deftyConversationAudience } = await import('../src/lib/defty-audience.js');
    const ask = async (space: string | undefined) => found(await retrieveContext({
      query: word, org_id: org, user_id: mia, types: ['wiki', 'decisions'], limit: 50, hybrid: false,
      ...(space ? { readers: await deftyConversationAudience(org, space, mia) } : {}),
    }));
    assertKeys(await ask(guestRoom), ['org-from-room', 'decision-room'], ['org-plain', 'decision-org'], 'guest room readers');
    assertKeys(await ask(memberRoom), ['org-plain', 'decision-org', 'org-from-room', 'decision-room'], [], 'member room readers');
    assertKeys(await ask(undefined), ['org-plain', 'decision-org'], [], 'the member alone');
  });
});

describe('an agent handling a delivery from a room with a guest', { skip: !url }, () => {
  test('platform_context binds the triggering message\'s room when the call leaves it out', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { platformContext, _clearPlatformContextCache } = await import('../src/lib/mcp-tools/context.js');
    const context = async (trigger: { kind: string; space_id?: string; triggering_message_id?: string }, channelEventId?: string) => {
      _clearPlatformContextCache();
      return platformContext({ caller_employee_slug: adaSlug, trigger }, agentCtx(channelEventId));
    };
    try {
      const fromMessage = await context({ kind: 'message', triggering_message_id: guestTrigger });
      assert.ok(!fromMessage.isError, JSON.stringify(fromMessage));
      assertKeys(found(fromMessage.content[0]!.text), ['org-from-room'], ['org-plain'], 'triggering message only');
      const packets = JSON.parse(fromMessage.content[0]!.text).context_packets as Array<{ id: string; retrieval_hint: { args_template: Record<string, unknown> } }>;
      const company = packets.find((packet) => packet.id === 'company_memory');
      assert.equal(company?.retrieval_hint.args_template.space_id, guestRoom, 'a follow-up company recall keeps the room');

      // The delivery alone binds the room too.
      const fromDelivery = await context({ kind: 'channel_wake' }, guestEvent);
      assert.ok(!fromDelivery.isError, JSON.stringify(fromDelivery));
      assertKeys(found(fromDelivery.content[0]!.text), ['org-from-room'], ['org-plain'], 'delivery only');

      // A call that names another room than the delivery's is refused.
      for (const trigger of [
        { kind: 'channel_wake', space_id: memberRoom },
        { kind: 'message', triggering_message_id: memberTrigger },
      ]) {
        const mismatched = await context(trigger, guestEvent);
        assert.ok(mismatched.isError, `refused: ${JSON.stringify(trigger)}`);
        assert.ok(!found(mismatched.content[0]!.text).has('org-plain'));
      }

      // The same call with and without a room never shares a cached answer.
      const unbound = await platformContext({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake' } }, agentCtx());
      assert.ok(found(unbound.content[0]!.text).has('org-plain'), 'unbound context keeps company pages');
      const bound = await platformContext({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake' } }, agentCtx(guestEvent));
      assert.ok(!JSON.parse(bound.content[0]!.text)._cache_hit, 'a room-bound call is not served the unbound entry');
      assert.ok(!found(bound.content[0]!.text).has('org-plain'));
    } finally {
      _clearPlatformContextCache();
    }
  });

  test('memory_recall holds company pages to the delivery\'s room whatever room it names', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { memoryRecall } = await import('../src/lib/mcp-tools/memory.js');
    const recall = async (channelEventId: string | undefined, space_id?: string) => {
      const result = await memoryRecall({ caller_employee_slug: adaSlug, query: word, limit: 25, ...(space_id ? { space_id } : {}) }, agentCtx(channelEventId));
      assert.ok(!result.isError, JSON.stringify(result));
      return found((result.content[0] as { text: string }).text);
    };
    assertKeys(await recall(guestEvent), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery, no room named');
    assertKeys(await recall(guestPayloadEvent), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery room in the payload only');
    assertKeys(await recall(guestEvent, guestRoom), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery, its own room named');
    assertKeys(await recall(memberEvent), ['org-plain', 'org-from-room', 'cite-kept'], [], 'delivery in the members\' room');
    assertKeys(await recall(undefined), ['org-plain', 'org-from-room', 'cite-kept'], [], 'no delivery, no room');
  });

  test('memory_recall refuses another room than the delivery\'s, or a blank one', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { memoryRecall } = await import('../src/lib/mcp-tools/memory.js');
    for (const [channelEventId, space_id] of [[guestEvent, memberRoom], [guestPayloadEvent, memberRoom], [guestEvent, ''], [guestEvent, '   '], [undefined, '']] as const) {
      const result = await memoryRecall({ caller_employee_slug: adaSlug, query: word, limit: 25, space_id }, agentCtx(channelEventId));
      assert.ok(result.isError, `refused: ${channelEventId ?? 'no delivery'} / ${JSON.stringify(space_id)}`);
      assertKeys(found(result.content[0]!.text), [], [...keys], 'refusal leaks nothing');
    }
  });

  test('memory_recall holds room pages to the delivery\'s room, the agent\'s own included', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { memoryRecall } = await import('../src/lib/mcp-tools/memory.js');
    const recall = async (channelEventId: string | undefined, scope: 'all' | 'own') => {
      const result = await memoryRecall({ caller_employee_slug: adaSlug, query: word, limit: 25, scope }, agentCtx(channelEventId));
      assert.ok(!result.isError, JSON.stringify(result));
      return found((result.content[0] as { text: string }).text);
    };
    assertKeys(await recall(guestEvent, 'all'), ['room-guest', 'room-guest-own'], ['room-member', 'room-member-own'], 'guest delivery (all)');
    assertKeys(await recall(guestEvent, 'own'), ['room-guest-own'], ['room-member', 'room-member-own'], 'guest delivery (own)');
    assertKeys(await recall(guestPayloadEvent, 'all'), ['room-guest', 'room-guest-own'], ['room-member', 'room-member-own'], 'payload-only delivery (all)');
    assertKeys(await recall(memberEvent, 'all'), ['room-member', 'room-member-own'], [], 'members\' delivery (all)');
    // A standalone call (no delivery, no room) reads as before.
    assertKeys(await recall(undefined, 'own'), ['room-member-own', 'room-guest-own'], [], 'standalone (own)');
    assertKeys(await recall(undefined, 'all'), ['room-member-own', 'room-guest-own', 'org-plain'], [], 'standalone (all)');
  });

  test('memory_list holds company pages to the delivery\'s room', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { memoryList } = await import('../src/lib/mcp-tools/memory.js');
    const list = async (channelEventId: string | undefined, space_id?: string) => {
      const result = await memoryList({ caller_employee_slug: adaSlug, limit: 100, ...(space_id ? { space_id } : {}) }, agentCtx(channelEventId));
      assert.ok(!result.isError, JSON.stringify(result));
      return found((result.content[0] as { text: string }).text);
    };
    assertKeys(await list(guestEvent), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery in the guest room');
    assertKeys(await list(guestPayloadEvent), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery room in the payload only');
    assertKeys(await list(guestEvent, guestRoom), ['org-from-room'], ['org-plain', 'cite-kept'], 'delivery, its own room named');
    assertKeys(await list(undefined, guestRoom), ['org-from-room'], ['org-plain', 'cite-kept'], 'guest room named');
    assertKeys(await list(memberEvent), ['org-plain', 'org-from-room', 'cite-kept'], [], 'delivery in the members\' room');
    assertKeys(await list(undefined), ['org-plain', 'org-from-room', 'cite-kept'], [], 'no delivery, no room');

    // Room pages: the agent's own from the members' room stay out of the
    // guest room; the guest room's own stay in. Standalone lists are unchanged.
    assertKeys(await list(guestEvent), ['room-guest-own'], ['room-member', 'room-member-own'], 'room pages, guest delivery');
    assertKeys(await list(undefined, guestRoom), ['room-guest-own'], ['room-member', 'room-member-own'], 'room pages, guest room named');
    assertKeys(await list(memberEvent), ['room-member-own'], [], 'room pages, members\' delivery');
    assertKeys(await list(undefined), ['room-member-own', 'room-guest-own'], [], 'room pages, standalone');

    for (const [channelEventId, space_id] of [[guestEvent, memberRoom], [guestPayloadEvent, memberRoom], [guestEvent, ''], [undefined, '  ']] as const) {
      const result = await memoryList({ caller_employee_slug: adaSlug, limit: 100, space_id }, agentCtx(channelEventId));
      assert.ok(result.isError, `refused: ${channelEventId ?? 'no delivery'} / ${JSON.stringify(space_id)}`);
      assertKeys(found(result.content[0]!.text), [], [...keys], 'refusal leaks nothing');
    }
  });

  test('platform_context refuses a blank room and holds other rooms\' pages to the delivery\'s room', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { platformContext, _clearPlatformContextCache } = await import('../src/lib/mcp-tools/context.js');
    const context = async (trigger: { kind: string; space_id?: string; triggering_message_id?: string }, channelEventId?: string) => {
      _clearPlatformContextCache();
      return platformContext({ caller_employee_slug: adaSlug, trigger }, agentCtx(channelEventId));
    };
    try {
      // A blank room never stands in for the delivery's room.
      for (const trigger of [
        { kind: 'message', space_id: '' },
        { kind: 'message', space_id: '   ' },
        { kind: 'message', space_id: '', triggering_message_id: guestTrigger },
      ]) {
        const refused = await context(trigger, guestEvent);
        assert.ok(refused.isError, `refused: ${JSON.stringify(trigger)}`);
        assertKeys(found(refused.content[0]!.text), [], [...keys], 'refusal leaks nothing');
      }
      const unbound = await context({ kind: 'channel_wake', space_id: '' });
      assert.ok(unbound.isError, 'a blank room is refused without a delivery too');

      // With and without a query, the members' room pages stay out.
      for (const [label, trigger] of [
        ['no query', { kind: 'channel_wake' }],
        ['query', { kind: 'message', triggering_message_id: guestTrigger }],
      ] as const) {
        const result = await context(trigger, guestEvent);
        assert.ok(!result.isError, JSON.stringify(result));
        assertKeys(found(result.content[0]!.text), [], ['room-member', 'room-member-own', 'org-plain'], `guest delivery, ${label}`);
      }
      const noQuery = await context({ kind: 'channel_wake' }, guestEvent);
      assertKeys(found(noQuery.content[0]!.text), ['room-guest', 'room-guest-own'], [], 'the guest room\'s own room pages are kept');

      // A cached answer is held to the room's readers too.
      _clearPlatformContextCache();
      const warm = await platformContext({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake' } }, agentCtx(memberEvent));
      assert.ok(found(warm.content[0]!.text).has('room-member-own'), 'the members\' room keeps its pages');
      await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [memberRoom, gail]);
      try {
        const cached = await platformContext({ caller_employee_slug: adaSlug, trigger: { kind: 'channel_wake' } }, agentCtx(memberEvent));
        assert.ok(JSON.parse(cached.content[0]!.text)._cache_hit, 'served from the cache');
        assert.ok(found(cached.content[0]!.text).has('room-member-own'), 'a page of the room itself stays for a guest who joined it');
      } finally {
        await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [memberRoom, gail]);
      }
    } finally {
      _clearPlatformContextCache();
    }
  });
});

describe('citing a message from the guest\'s room on an existing company page', { skip: !url }, () => {
  async function origin(key: Key): Promise<string | null> {
    return (await q('SELECT origin_space_id FROM wiki_pages WHERE id = $1', [pageId[key]])).rows[0].origin_space_id;
  }
  async function citedFrom(key: Key): Promise<string[]> {
    return (await q('SELECT source_space_id FROM wiki_citations WHERE page_id = $1', [pageId[key]])).rows.map((row) => row.source_space_id);
  }

  test('wiki_upsert adds the citation and keeps the page\'s origin', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { humanWikiUpsert } = await import('../src/lib/mcp-tools/human/domains/knowledge.js');
    const ctx = { org_id: org, user_id: mia, role: 'member' as const, scopes: ['write:wiki'] };
    for (const [key, kept] of [['cite-upsert', null], ['cite-kept', memberRoom]] as const) {
      const result = await humanWikiUpsert({ title: `${word} ${slug(key)}`, slug: slug(key), content: `Updated ${word} text.`, scope: 'org', source_message_id: citing }, ctx);
      assert.ok(!result.isError, JSON.stringify(result));
      assert.match(result.content[0]!.text, /"operation":\s*"updated"/);
      assert.equal(await origin(key), kept, `${key}: origin unchanged`);
      assert.ok((await citedFrom(key)).includes(guestRoom), `${key}: the citation is recorded`);
      assert.equal(await guestSees(key), false, `${key}: still hidden from the guest`);
    }
  });

  test('wiki_update adds the citation and never fills an empty origin', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
    const result = await executeWikiUpdate({
      caller_employee_slug: adaSlug, page_id: pageId['cite-update'], patch: { content: `Revised ${word} text.` }, source_message_id: citing,
    }, agentCtx(), { skipReceipt: true });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(await origin('cite-update'), null, 'origin stays empty');
    assert.ok((await citedFrom('cite-update')).includes(guestRoom), 'the citation is recorded');
    assert.equal(await guestSees('cite-update'), false, 'still hidden from the guest');
    assert.equal(await guestSees('org-from-room'), true, 'a page that came out of the guest room stays readable');
  });
});

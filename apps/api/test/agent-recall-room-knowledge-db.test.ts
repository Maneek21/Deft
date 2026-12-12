/**
 * An agent asked in one conversation finds the Knowledge pages of other rooms
 * when everyone who reads the answer can open them (169). memory_recall (and
 * wiki_search, the same tool) gets the conversation as `space_id`. A page a
 * reader can't open is never returned, whatever the agent itself can open.
 *
 * People and rooms: Mia and the agent are in the planning room, whose page is
 * asked about. Gus is in none of the private rooms.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { memoryRecall, type MemoryRecallArgs } from '../src/lib/mcp-tools/memory.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const org = randomUUID();
const mia = randomUUID(), gus = randomUUID(), ada = randomUUID(), employee = randomUUID();
const planning = randomUUID(), open = randomUUID();
const miaDm = randomUUID(), gusDm = randomUUID(), mixedRoom = randomUUID(), planningPeople = randomUUID(), deftyDm = randomUUID(), gusDefty = randomUUID();
const word = `quillstone${run}`;
const roomPage = { id: randomUUID(), slug: `room-page-${run}` };
const orgPage = { id: randomUUID(), slug: `org-page-${run}` };
const openPage = { id: randomUUID(), slug: `open-room-page-${run}` };
const ownPage = { id: randomUUID(), slug: `own-page-${run}` };
const routedPage = { id: randomUUID(), slug: `routed-page-${run}` };

let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;

async function q(text: string, values: unknown[] = []) {
  return client!.query(text, values);
}

async function room(id: string, type: string, name: string, members: string[]) {
  await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, org, name, type, mia]);
  for (const userId of members) await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [id, userId]);
}

async function page(input: { id: string; slug: string }, scope: 'org' | 'space' | 'user', spaceId: string | null, userId: string | null, createdVia: string | null = null) {
  await q(`INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, summary, content, confidence, created_via, search_vector)
    VALUES ($1, $2, $3, $4, $5, 'concept', $6, $7, $8, $9, 0.9, $10, to_tsvector('english', $6 || ' ' || $9))`,
  [input.id, org, scope, spaceId, userId, `${word} ${input.slug}`, input.slug, `About ${word}`, `The ${word} text of ${input.slug}.`, createdVia]);
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Recall Org', `recall-${run}`]);
  for (const [id, name, kind] of [[mia, 'Mia Member', 'human'], [gus, 'Gus Member', 'human'], [ada, 'Ada Agent', 'agent']] as const) {
    await q('INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)', [id, `${name.split(' ')[0]!.toLowerCase()}-${run}@recall.test`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [org, id]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions, daily_action_count, created_by, is_active, is_deleted, is_byoa)
    VALUES ($1, $2, $3, 'Ada Agent', $4, 'custom', 'test', 'standard', 50, 0, $5, true, false, true)`, [employee, org, ada, `ada-${run}`, mia]);
  const defty = await ensureDeftyMembership(org);
  await room(planning, 'private', `planning-${run}`, [mia, ada]);
  await room(open, 'public', `open-${run}`, [mia, gus, ada]);
  await room(miaDm, 'dm', `mia-ada-${run}`, [mia, ada]);
  await room(gusDm, 'dm', `gus-ada-${run}`, [gus, ada]);
  await room(mixedRoom, 'private', `mixed-${run}`, [mia, gus, ada]);
  await room(planningPeople, 'private', `planning-people-${run}`, [mia, ada]);
  await room(deftyDm, 'dm', `mia-defty-${run}`, [mia, defty]);
  await room(gusDefty, 'dm', `gus-defty-${run}`, [gus, defty]);
  await page(roomPage, 'space', planning, mia);
  await page(openPage, 'space', open, mia);
  await page(orgPage, 'org', null, mia);
  await page(ownPage, 'user', null, mia);
  ready = true;
});

after(async () => {
  if (ready && client) {
    await q('DELETE FROM wiki_pages WHERE org_id = $1', [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org]);
    await q('DELETE FROM spaces WHERE org_id = $1', [org]);
    await q('DELETE FROM agent_employees WHERE org_id = $1', [org]);
    await q('DELETE FROM org_members WHERE org_id = $1', [org]);
    await q('DELETE FROM orgs WHERE id = $1', [org]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[mia, gus, ada]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

async function recall(args: Partial<MemoryRecallArgs>): Promise<string[]> {
  const result = await memoryRecall({ caller_employee_slug: `ada-${run}`, query: word, limit: 25, ...args },
    { org_id: org, employee_id: employee, employee_slug: `ada-${run}`, trust_level: 'standard' });
  assert.ok(!result.isError, JSON.stringify(result));
  return (JSON.parse((result.content[0] as { text: string }).text) as Array<{ slug: string }>).map((row) => row.slug).sort();
}
const slugs = (...pages: Array<{ slug: string }>) => pages.map((entry) => entry.slug).sort();

describe('an agent recalls the Knowledge pages of rooms', { skip: !url }, () => {
  test('in a DM, it finds the pages of rooms the person and the agent are both in', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    assert.deepEqual(await recall({ space_id: miaDm }), slugs(roomPage, openPage, orgPage));
  });

  test('a person outside the room is never given its page, though the agent can open it', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    assert.deepEqual(await recall({ space_id: gusDm }), slugs(openPage, orgPage));
  });

  test('a question that is not an exact match is answered the same way', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const query = `please tell me about ${word} for the meeting`;
    assert.ok((await recall({ space_id: miaDm, query })).includes(roomPage.slug));
    assert.ok(!(await recall({ space_id: gusDm, query })).includes(roomPage.slug));
  });

  test('in a room, only pages every reader can open', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    assert.deepEqual(await recall({ space_id: mixedRoom }), slugs(openPage, orgPage), 'Gus reads this room');
    assert.deepEqual(await recall({ space_id: planningPeople }), slugs(roomPage, openPage, orgPage), 'everyone here is in the planning room');
    const inOpenRoom = await recall({ space_id: open });
    assert.ok(!inOpenRoom.includes(roomPage.slug), 'a public room has readers outside the planning room');
    assert.ok(inOpenRoom.includes(openPage.slug), 'the room\'s own page');
  });

  test('in the room itself, its own page is found, and for that room only when asked', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    assert.ok((await recall({ space_id: planning })).includes(roomPage.slug));
    assert.deepEqual(await recall({ space_id: planning, include_org: false }), slugs(roomPage));
  });

  test('after the person or the agent leaves the room, its page is no longer found', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    for (const leaver of [mia, ada]) {
      await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [planning, leaver]);
      try {
        assert.ok(!(await recall({ space_id: miaDm })).includes(roomPage.slug), leaver === mia ? 'the person left' : 'the agent left');
      } finally {
        await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [planning, leaver]);
      }
    }
  });

  test('without a conversation nobody is known to be asking, so rooms stay out, and "own" and "org" mean what they say', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    assert.deepEqual(await recall({}), slugs(orgPage));
    assert.deepEqual(await recall({ space_id: miaDm, scope: 'org' }), slugs(orgPage));
    assert.deepEqual(await recall({ space_id: miaDm, scope: 'own' }), []);
  });

  test('a page kept from mail for one room stays in that room', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await page(routedPage, 'space', planning, mia, 'email_knowledge_auto');
    try {
      assert.ok((await recall({ space_id: planning })).includes(routedPage.slug));
      assert.ok(!(await recall({ space_id: planningPeople })).includes(routedPage.slug));
      assert.ok(!(await recall({ space_id: miaDm })).includes(routedPage.slug));
    } finally {
      await q('DELETE FROM wiki_pages WHERE id = $1', [routedPage.id]);
    }
  });

  test('Defty already does this: the asker\'s rooms in their own DM, and nobody else\'s', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    for (const name of ['wiki_search', 'search_knowledge']) {
      const asMia = JSON.stringify((await executeToolCall(name, { query: word, limit: 10 }, org, mia, deftyDm)).result);
      assert.ok(asMia.includes(roomPage.slug), `${name}: the person in the room finds its page`);
      const asGus = JSON.stringify((await executeToolCall(name, { query: word, limit: 10 }, org, gus, gusDefty)).result);
      assert.ok(!asGus.includes(roomPage.slug), `${name}: a person outside the room does not`);
      assert.ok(asGus.includes(orgPage.slug), `${name}: they do find the workspace's page`);
    }
  });
});

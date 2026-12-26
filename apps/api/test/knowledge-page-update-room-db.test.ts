/**
 * An update of a Knowledge page names the room its text came from.
 *
 * A guest reads a page of the whole workspace through the room it came from,
 * and only while all its text is from their own rooms (lib/wiki-visibility.ts).
 * So an agent's update says where it was asked, also when it names no source,
 * and the approval card says whose guests read the page once it is made.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/knowledge-page-update-room-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { executeMemoryUpdate } from '../src/lib/mcp-tools/memory-update.js';
import { executeWikiCreate, executeWikiUpdate, wikiCreate, wikiUpdateProposalTarget } from '../src/lib/mcp-tools/wiki-create.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
let defty = { employeeId: '', userId: '' };
/** `staff` is public without the guest; `closed` is private, and only one member is in it, with a guest. */
const staff = randomUUID(), closed = randomUUID();

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
/** What the agent works on: a request from `room`, or none. */
const asked = (room: string | null, trust = 'autonomous') => ({
  org_id: fx.orgId, employee_id: defty.employeeId, trust_level: trust,
  ...(room ? { room: { request: { id: randomUUID(), space_id: room, message_id: null, task_id: null, document_id: null, actor_user_id: fx.people.member }, lookups: 'all' } } : {}),
}) as any;

async function page(room: string | null, extra: { scope?: string; space?: string } = {}): Promise<{ id: string; slug: string }> {
  const id = randomUUID(), slug = `page-${id.slice(0, 8)}`;
  await q("INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, origin_space_id, created_via) VALUES ($1, $2, $3, $4, 'fact', $5, $5, 'Text.', $6, 'human')",
    [id, fx.orgId, extra.scope ?? 'org', extra.space ?? null, slug, room]);
  return { id, slug };
}

/** A proposal that waits, asked for in `room`. */
async function waiting(action: string, params: Record<string, unknown>, room: string | null, status = 'pending', step?: { planId: string; room: string }): Promise<string> {
  const id = randomUUID();
  const frozen = action === 'wiki_update' ? await wikiUpdateProposalTarget(params, fx.orgId, defty.employeeId) : null;
  let event: string | null = null;
  if (room) {
    event = randomUUID();
    const message = randomUUID();
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [message, fx.orgId, room, fx.people.member, 'Please note that down.']);
    await q(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, idempotency_key)
      VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $1)`, [event, fx.orgId, defty.employeeId, message, room]);
  }
  await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, channel_event_id, source, action, params, before_state, approval_tier, approval_status, plan_id, conversation_id)
    VALUES ($1, $2, $3, $4, $5, 'mcp', $6, $7, $8, 'quick', $9, $10, $11)`,
  [id, fx.orgId, fx.people.member, defty.employeeId, event, action, JSON.stringify(params), frozen ? JSON.stringify(frozen.values.before_state) : null, status, step?.planId ?? null, step?.room ?? null]);
  return id;
}

async function plan(room: string): Promise<string> {
  const id = randomUUID();
  await q("INSERT INTO agent_plans (id, org_id, user_id, conversation_id, title, steps, status) VALUES ($1, $2, $3, $4, 'Plan', '[]', 'executing')", [id, fx.orgId, fx.people.member, room]);
  return id;
}

const guestReads = async (slug: string) => (await fx.request(fx.people.guest, 'GET', `/api/wiki/${slug}`)).status === 200;
const lastEntry = async (id: string) => (await q("SELECT details FROM wiki_ops_log WHERE org_id = $1 AND page_id = $2 AND operation = 'update' ORDER BY created_at DESC LIMIT 1", [fx.orgId, id])).rows[0]?.details;
const worked = (result: any) => assert.ok(!result.isError, JSON.stringify(result.content));
const guestReaders = async (id: string, viewer = fx.people.member) => (await approvalReviewFacts({ id: viewer, org_id: fx.orgId, role: 'member' }, [id])).get(id)?.guest_readers;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('page-update-room', { routes: [{ path: '/api/wiki', app: wikiRoutes }] });
  defty = await ensureDeftyEmployee(fx.orgId);
  await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'staff', 'public', $4), ($2, $3, 'closed', 'private', $4)", [staff, closed, fx.orgId, fx.people.member]);
  for (const [room, user] of [[staff, fx.people.member], [staff, fx.people.member2], [closed, fx.people.member2], [closed, fx.people.guest], [closed, defty.userId]]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, user]);
  }
});

after(async () => {
  if (skip) return;
  if (fx) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [fx.orgId]);
    for (const table of ['action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'agent_channel_events', 'work_intents', 'wiki_citations', 'wiki_ops_log', 'wiki_pages', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]).catch((err) => { if (err.code !== '42P01') throw err; });
    }
    await fx.teardown();
  }
  await closeDb();
});

test('a new page names one room: two that differ are refused before anything is saved or asked', { skip }, async () => {
  const args = { title: 'Two rooms', content: 'Text of one of them.', scope: 'org', space_id: staff, source_space_id: fx.spaces.team } as any;
  for (const trust of ['autonomous', 'conservative']) {
    const refused = await wikiCreate(args, asked(null, trust));
    assert.equal(refused.isError, true, trust);
    assert.match(refused.content[0]!.text, /two rooms/);
  }
  // One that was approved before this rule was there.
  assert.match((await executeWikiCreate(args, asked(null), { skipReceipt: true })).content[0]!.text, /two rooms/);
  assert.equal((await q("SELECT 1 FROM wiki_pages WHERE org_id = $1 AND title = 'Two rooms'", [fx.orgId])).rowCount, 0);
  assert.equal((await q("SELECT 1 FROM agent_actions WHERE org_id = $1 AND params->>'title' = 'Two rooms'", [fx.orgId])).rowCount, 0);

  worked(await wikiCreate({ ...args, title: 'One room', space_id: fx.spaces.team }, asked(null)));
  const [made] = (await q("SELECT slug, origin_space_id FROM wiki_pages WHERE org_id = $1 AND title = 'One room'", [fx.orgId])).rows;
  assert.equal(made.origin_space_id, fx.spaces.team);
  assert.equal(await guestReads(made.slug), true);
});

test('an update without a source has its text from the room the agent was asked in', { skip }, async () => {
  for (const [name, change] of [
    ['wiki_update', (target: { id: string }, ctx: any) => executeWikiUpdate({ page_id: target.id, patch: { content: `New text ${randomUUID()}.` } } as any, ctx, { skipReceipt: true })],
    ['memory_update', (target: { slug: string }, ctx: any) => executeMemoryUpdate({ slug: target.slug, patch: { body: `New text ${randomUUID()}.` } } as any, ctx, { skipReceipt: true })],
  ] as const) {
    const here = await page(fx.spaces.team);
    assert.equal(await guestReads(here.slug), true, name);
    worked(await change(here, asked(fx.spaces.team)));
    assert.equal((await lastEntry(here.id)).source_space_id, fx.spaces.team, name);
    assert.equal(await guestReads(here.slug), true, `${name}: asked in the page's own room`);
    worked(await change(here, asked(null)));
    assert.equal((await lastEntry(here.id)).source_space_id, fx.spaces.team, `${name}: asked in no room`);
    assert.equal(await guestReads(here.slug), true, `${name}: asked in no room`);
    worked(await change(here, asked(staff)));
    assert.equal((await lastEntry(here.id)).source_space_id, staff, name);
    assert.equal(await guestReads(here.slug), false, `${name}: asked in another room`);
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${here.slug}`)).status, 200, name);
  }
});

test('an approved update has its text from the room it was asked for in, not from where it was approved', { skip }, async () => {
  for (const [name, change] of [
    ['wiki_update', (args: any, actionId: string) => executeWikiUpdate(args, asked(null), { skipReceipt: true, actionId })],
    ['memory_update', (args: any, actionId: string) => executeMemoryUpdate(args, asked(null), { skipReceipt: true, actionId })],
  ] as const) {
    for (const [room, reads] of [[fx.spaces.team, true], [staff, false]] as const) {
      const target = await page(fx.spaces.team);
      const args = name === 'wiki_update' ? { page_id: target.id, patch: { content: 'New text.' } } : { slug: target.slug, patch: { body: 'New text.' } };
      worked(await change(args, await waiting(name, args, room, 'approved')));
      assert.equal((await lastEntry(target.id)).source_space_id, room, name);
      assert.equal(await guestReads(target.slug), reads, name);
    }
  }
});

test('a page that a plan writes has its text from the room the plan was made in; one approved on its card has it from the person', { skip }, async () => {
  for (const [name, room, planned, reads] of [
    ['a plan of the page\'s room', fx.spaces.team, true, true], ['a plan of another room', staff, true, false], ['no plan, asked in another room', staff, false, true],
  ] as const) {
    const target = await page(fx.spaces.team);
    const params = { slug: target.slug, title: target.slug, content: 'New text.', type: 'concept' };
    const planId = planned ? await plan(room) : undefined;
    const facts = await waiting('wiki_write', params, null, 'pending', planId ? { planId, room } : undefined);
    assert.equal((await guestReaders(facts))?.reads, reads, `${name}: the card`);
    const written = await executeActionDirect('wiki_write', params, fx.orgId, fx.people.member, room, 'quick', { source: planned ? 'plan' : 'native', ...(planId ? { planId, planStepId: 's1' } : {}) });
    assert.ok(written.success, JSON.stringify(written));
    assert.equal(await guestReads(target.slug), reads, name);
  }
});

test('every change of memory_update is in the page\'s log, and one that brings no text leaves its readers', { skip }, async () => {
  const target = await page(fx.spaces.team);
  worked(await executeMemoryUpdate({ slug: target.slug, patch: { title: 'A better title', body: 'New text.' } } as any, asked(fx.spaces.team), { skipReceipt: true }));
  assert.deepEqual(await lastEntry(target.id), { changed_fields: ['title', 'content', 'summary'], previous_version: 1, version: 2, source_space_id: fx.spaces.team });
  worked(await executeMemoryUpdate({ slug: target.slug, patch: { confidence: 0.4 } } as any, asked(staff), { skipReceipt: true }));
  assert.deepEqual((await lastEntry(target.id)).changed_fields, ['confidence']);
  assert.equal(await guestReads(target.slug), true);
});

test('the card says whose guests read the page once the change is made', { skip }, async () => {
  const { rows: [{ name: team }] } = await q('SELECT name FROM spaces WHERE id = $1', [fx.spaces.team]);
  const content = { content: 'New text.' };
  const cases: Array<[string, string, Record<string, unknown>, string | null, { room_name: string | null; reads: boolean } | undefined]> = [
    ['a new page of the guest\'s room', 'wiki_create', { title: 'A', content: 'A', source_space_id: fx.spaces.team }, staff, { room_name: team, reads: true }],
    ['a new page of a room without guests', 'wiki_create', { title: 'A', content: 'A', source_space_id: staff }, staff, undefined],
    ['a new page for one room', 'wiki_create', { title: 'A', content: 'A', scope: 'space', space_id: fx.spaces.team }, staff, undefined],
    ['an update asked in the page\'s room', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content }, fx.spaces.team, { room_name: team, reads: true }],
    ['an update asked in another room', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content }, staff, { room_name: team, reads: false }],
    ['one that names its source', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content, source_space_id: fx.spaces.team }, staff, { room_name: team, reads: true }],
    ['one that names a room, though the page stays the workspace\'s', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: { ...content, space_id: fx.spaces.team } }, staff, { room_name: team, reads: false }],
    ['one that brings no text', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: { confidence: 0.4 } }, staff, { room_name: team, reads: true }],
    ['one that closes the page', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: { ...content, scope: 'space', space_id: staff } }, staff, undefined],
    ['a page of a room without guests', 'wiki_update', { page_id: (await page(staff)).id, patch: content }, fx.spaces.team, undefined],
    ['a page of no room', 'wiki_update', { page_id: (await page(null)).id, patch: content }, fx.spaces.team, undefined],
    ['memory_update from another room', 'memory_update', { slug: (await page(fx.spaces.team)).slug, patch: { body: 'New text.' } }, staff, { room_name: team, reads: false }],
    ['Defty\'s own write, the text of the one who approves it', 'wiki_write', { slug: (await page(fx.spaces.team)).slug, title: 'A', content: 'A' }, null, { room_name: team, reads: true }],
  ];
  for (const [name, action, params, room, expected] of cases) {
    assert.deepEqual(await guestReaders(await waiting(action, params, room)), expected, name);
  }
  const decided = await waiting('wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content }, staff, 'approved');
  assert.equal(await guestReaders(decided), undefined, 'one that is decided');
});

test('a page guests no longer read says nothing of them; a room the reader may not open has no name', { skip }, async () => {
  const mixed = await page(fx.spaces.team);
  worked(await executeWikiUpdate({ page_id: mixed.id, patch: { content: 'New text.' } } as any, asked(staff), { skipReceipt: true }));
  assert.equal(await guestReaders(await waiting('wiki_update', { page_id: mixed.id, patch: { content: 'More.' } }, fx.spaces.team)), undefined);

  const hidden = await waiting('wiki_update', { page_id: (await page(closed)).id, patch: { content: 'New text.' } }, null);
  assert.deepEqual(await guestReaders(hidden), { room_name: null, reads: true });
});

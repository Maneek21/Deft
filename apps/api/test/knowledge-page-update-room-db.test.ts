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
import { executeWikiWriteAction, wikiProposalTargetValues } from '../src/lib/wiki-proposal-target.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { closeDb } from '../src/lib/db.js';
import { documentTextParamsForViewer } from '../src/lib/document-draft-params.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { executeMemoryUpdate, memoryUpdate } from '../src/lib/mcp-tools/memory-update.js';
import { requestHumanApproval } from '../src/lib/mcp-tools/cooperative.js';
import { loadRoomReads } from '../src/lib/mcp-tools/room-reads.js';
import { executeWikiCreate, executeWikiUpdate, wikiCreate, wikiUpdate, wikiUpdateProposalTarget } from '../src/lib/mcp-tools/wiki-create.js';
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
  ...(room ? { room: { requests: [{ space_id: room }], lookups: 'all' } } : {}),
}) as any;

async function page(room: string | null, extra: { scope?: string; space?: string } = {}): Promise<{ id: string; slug: string }> {
  const id = randomUUID(), slug = `page-${id.slice(0, 8)}`;
  await q("INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, origin_space_id, created_via) VALUES ($1, $2, $3, $4, 'fact', $5, $5, 'Text.', $6, 'human')",
    [id, fx.orgId, extra.scope ?? 'org', extra.space ?? null, slug, room]);
  return { id, slug };
}

/** A proposal that waits, asked for in `room`. */
async function waiting(action: string, params: Record<string, unknown>, room: string | null, status = 'pending', step?: { planId?: string; room: string }): Promise<string> {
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

type Asked = { room: string } | { task: string } | { document: string };
/** A request the workspace's own agent has in hand: from a room, a task or a document comment. */
async function inHand(from: Asked, claimed = true): Promise<string> {
  const event = randomUUID(), employee = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows[0].id;
  const [event_kind, kind, source, room, payload] = 'room' in from ? ['message.created', 'message', randomUUID(), from.room, {}]
    : 'task' in from ? ['task.assigned', 'task', from.task, null, { task_id: from.task }] : ['document.commented', 'document_comment', randomUUID(), null, { document_id: from.document }];
  if ('room' in from) await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please note that down.')", [source, fx.orgId, room, fx.people.member]);
  await q(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key, status, claim_owner, claim_token, claimed_at, lease_expires_at)
    VALUES ($1, $2, $3, $10, $4, $5, $6, $7, $8, $1, 'delivered', $9, $9, now(), now() + interval '5 minutes')`,
  [event, fx.orgId, employee, kind, source, room, fx.people.member, JSON.stringify(payload), claimed ? 'worker' : null, event_kind]);
  return event;
}
/** What the workspace's own agent works on now, as a call of a tool gets it. */
async function working(named?: string) {
  const [employee] = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows;
  const ctx = { org_id: fx.orgId, employee_id: employee.id as string, ...(named ? { named_event_id: named } : {}) };
  return { ...ctx, trust_level: 'autonomous', room: await loadRoomReads(ctx) } as any;
}
/** A task that names the guest, or only members. */
let projects = 0;
async function task(guest: boolean): Promise<string> {
  const id = randomUUID(), project = randomUUID();
  await q("INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Work', $3)", [project, fx.orgId, `PR${projects += 1}`]);
  await q("INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by) VALUES ($1, $2, $3, 1, 'Work', $4, $5)", [id, fx.orgId, project, guest ? fx.people.guest : null, fx.people.member]);
  return id;
}
async function documentFor(guest: boolean): Promise<string> {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Notes' });
  if (guest) await fx.share(id, { user: fx.people.guest }, 'view');
  return id;
}
const CHANGES = [
  ['wiki_update', (target: { id: string }) => ({ page_id: target.id, patch: { content: `New text ${randomUUID()}.` } }), executeWikiUpdate],
  ['memory_update', (target: { slug: string }) => ({ slug: target.slug, patch: { body: `New text ${randomUUID()}.` } }), executeMemoryUpdate],
] as const;

async function plan(room: string): Promise<string> {
  const id = randomUUID();
  await q("INSERT INTO agent_plans (id, org_id, user_id, conversation_id, title, steps, status) VALUES ($1, $2, $3, $4, 'Plan', '[]', 'executing')", [id, fx.orgId, fx.people.member, room]);
  return id;
}

const guestReads = async (slug: string) => (await fx.request(fx.people.guest, 'GET', `/api/wiki/${slug}`)).status === 200;
const lastEntry = async (id: string) => (await q("SELECT details FROM wiki_ops_log WHERE org_id = $1 AND page_id = $2 AND operation = 'update' ORDER BY created_at DESC LIMIT 1", [fx.orgId, id])).rows[0]?.details;
const worked = (result: any) => assert.ok(!result.isError, JSON.stringify(result.content));
const guestReaders = async (id: string, viewer = fx.people.member, role = 'member') => (await approvalReviewFacts({ id: viewer, org_id: fx.orgId, role }, [id])).get(id)?.guest_readers;
/** A request that names nobody who asked is read by owners and admins, and by whoever decides it. */
const guestReadersForOwner = (id: string) => guestReaders(id, fx.people.owner, 'owner');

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
    for (const table of ['action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'agent_channel_events', 'work_intents', 'wiki_citations', 'wiki_ops_log', 'wiki_pages', 'messages', 'tasks', 'projects']) {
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

test('text asked for in a task or a document comment is not of the page\'s room, unless its guests can open that', { skip }, async () => {
  for (const [name, args, change] of CHANGES) {
    for (const guest of [false, true]) {
      for (const from of [{ task: await task(guest) }, { document: await documentFor(guest) }]) {
        const label = `${name}, ${Object.keys(from)[0]}, ${guest ? 'open to the guest' : 'of members'}`;
        const place = guest ? fx.spaces.team : Object.values(from)[0];
        const now = await page(fx.spaces.team);
        const event = await inHand(from);
        worked(await change(args(now) as any, await working(), { skipReceipt: true }));
        assert.equal((await lastEntry(now.id)).source_space_id, place, label);
        assert.equal(await guestReads(now.slug), guest, label);

        // One that waits says so on its card, and does it once it is approved.
        const later = await page(fx.spaces.team);
        const id = await waiting(name, args(later), null, 'pending');
        await q('UPDATE agent_actions SET channel_event_id = $2 WHERE id = $1', [id, event]);
        assert.equal((await guestReaders(id))?.reads, guest, `${label}: the card`);
        worked(await change(args(later) as any, asked(null), { skipReceipt: true, actionId: id }));
        assert.equal(await guestReads(later.slug), guest, `${label}: approved`);
        assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${later.slug}`)).status, 200, label);
        await q('DELETE FROM agent_actions WHERE id = $1', [id]);
        await q('DELETE FROM agent_channel_events WHERE id = $1', [event]);
      }
    }
  }
});

test('a decision about something outside, which names no place, has the place of the request it was made for', { skip }, async () => {
  const [employee] = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows;
  for (const [name, args, change] of CHANGES) {
    // The answer, what became of the decision since, and the kind of request it was made for.
    for (const [from, state, key, before] of [
      [{ room: staff }, 'approved', 'approval.resolved:%:approved'], [{ task: await task(false) }, 'approved', 'approval.resolved:%:approved'],
      [{ document: await documentFor(false) }, 'approved', 'approval.resolved:%:approved'], [null, 'approved', 'approval.resolved:%:approved'],
      [{ room: staff }, 'expired', 'approval.resolved:%:approved'], [{ room: staff }, 'expired', 'external_decision:%:expired'],
      [{ room: staff }, 'expired', 'external_decision:%:invalidated:TARGET_CHANGED', 'another decision'],
    ] as Array<[Asked | null, string, string, string?]>) {
      const request = from && await inHand(from), action = randomUUID(), decision = randomUUID(), first = randomUUID(), between = randomUUID();
      // The request is done; what is in hand is the answer to its question.
      if (request) await q("UPDATE agent_channel_events SET status = 'replied', completed_at = now(), claim_owner = NULL, claim_token = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = $1", [request]);
      const propose = (id: string, event: string | null, status: string) => q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, channel_event_id, source, action, params, approval_tier, approval_status)
        VALUES ($1, $2, $3, $4, $5, 'external_decision', 'external_decision', '{}', 'full', $6)`, [id, fx.orgId, fx.people.agentUser, employee.id, event, status]);
      const answer = (id: string, about: string, idempotencyKey: string, open: boolean) => q(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, payload, idempotency_key, status, completed_at, claim_owner, claim_token, claimed_at, lease_expires_at)
        VALUES ($1, $2, $3, 'approval.resolved', 'external_decision', $4, $5, '{}', $6, ${open ? "'delivered', NULL, 'worker', 'worker', now(), now() + interval '5 minutes'" : "'replied', now(), NULL, NULL, NULL, NULL"})`,
      [id, fx.orgId, employee.id, about, fx.people.member, idempotencyKey.replaceAll('%', about)]);
      if (before) { await propose(first, request, 'approved'); await answer(between, first, 'approval.resolved:%:approved', false); }
      await propose(action, before ? between : request, state);
      await answer(decision, action, key, true);
      const label = `${name}, ${from ? Object.keys(from)[0] : 'nobody asked'}, ${state}, ${key}`;
      const now = await page(fx.spaces.team);
      worked(await change(args(now) as any, await working(), { skipReceipt: true }));
      assert.equal((await lastEntry(now.id)).source_space_id, from ? Object.values(from)[0] : fx.spaces.team, label);
      assert.equal(await guestReads(now.slug), !from, label);

      const later = await page(fx.spaces.team);
      const id = await waiting(name, args(later), null, 'pending');
      await q('UPDATE agent_actions SET channel_event_id = $2 WHERE id = $1', [id, decision]);
      assert.equal((await guestReaders(id))?.reads, !from, `${label}: the card`);
      await q('DELETE FROM agent_actions WHERE id = ANY($1)', [[id, action, first]]);
      await q('DELETE FROM agent_channel_events WHERE id = ANY($1)', [[request, decision, between].filter(Boolean)]);
    }
  }
});

test('with several requests in hand and none named, the text may be from any of them', { skip }, async () => {
  for (const [name, args, change] of CHANGES) {
    for (const [label, from, names, place] of [
      ['two of another room', [{ room: staff }, { room: staff }], null, staff],
      ['one of each', [{ room: fx.spaces.team }, { room: staff }], null, staff],
      ['one of the room, one of a task of members', [{ room: fx.spaces.team }, { task: await task(false) }], null, 'task'],
      ['one of a room the guest is in too, one of members', [{ room: closed }, { room: staff }], null, 'several'],
      ['one of a room the guest is in too, one of a task of members', [{ room: closed }, { task: await task(false) }], null, 'several'],
      ['two of the page\'s room', [{ room: fx.spaces.team }, { room: fx.spaces.team }], null, fx.spaces.team],
      ['one of each, the page\'s room named', [{ room: fx.spaces.team }, { room: staff }], 0, fx.spaces.team],
      ['one of each, the other named', [{ room: fx.spaces.team }, { room: staff }], 1, staff],
    ] as Array<[string, Asked[], number | null, string]>) {
      const target = await page(fx.spaces.team);
      const events: string[] = [];
      for (const one of from) events.push(await inHand(one));
      worked(await change(args(target) as any, await working(names === null ? undefined : events[names]), { skipReceipt: true }));
      const expected = place === 'task' ? (from[1] as { task: string }).task : place;
      assert.equal((await lastEntry(target.id)).source_space_id, expected, `${name}: ${label}`);
      assert.equal(await guestReads(target.slug), place === fx.spaces.team, `${name}: ${label}`);

      // The same change through its tool, when it waits: on its card, and once it is approved, also when the requests are gone.
      const caller = { ...await working(names === null ? undefined : events[names]), trust_level: 'conservative', employee_slug: 'agent' };
      for (const [way, call] of [
        ['its tool', (values: any) => (name === 'wiki_update' ? wikiUpdate : memoryUpdate)(values, caller)],
        ['a proposal', (values: any) => requestHumanApproval({ action: name, params: values, summary: 'Change the page.' }, caller)],
      ] as Array<[string, (values: any) => Promise<any>]>) {
        const later = await page(fx.spaces.team);
        const values = args(later) as any;
        worked(await call(values));
        const [row] = (await q("SELECT id, action, channel_event_id, params, before_state FROM agent_actions WHERE org_id = $1 AND approval_status = 'pending' ORDER BY created_at DESC LIMIT 1", [fx.orgId])).rows;
        assert.equal(row.channel_event_id, null, 'the row names no request');
        assert.ok(row.before_state.asked_in.length > 0);
        const shown = documentTextParamsForViewer(row, fx.people.member).before_state;
        assert.ok(!JSON.stringify(shown).includes('asked_in'), 'no reader is told the places');
        assert.equal((await guestReadersForOwner(row.id))?.reads, place === fx.spaces.team, `${name}, ${way}: ${label}: the card`);
        worked(await change(row.params, asked(null), { skipReceipt: true, actionId: row.id }));
        assert.equal(await guestReads(later.slug), place === fx.spaces.team, `${name}, ${way}: ${label}: approved`);
        await q('DELETE FROM agent_action_approvers WHERE action_id = $1', [row.id]).catch(() => undefined);
        await q("UPDATE agent_actions SET approval_status = 'approved' WHERE id = $1", [row.id]);
      }
      await q('DELETE FROM agent_channel_events WHERE id = ANY($1)', [events]);
    }
  }
});

test('a call with an agent\'s own key names no request: its text may be from any in hand', { skip }, async () => {
  const [employee] = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows;
  for (const [from, reads] of [[[], true], [[{ room: fx.spaces.team }], true], [[{ room: fx.spaces.team }, { room: staff }], false]] as Array<[Asked[], boolean]>) {
    const events: string[] = [];
    for (const one of from) events.push(await inHand(one));
    const target = await page(fx.spaces.team);
    const params = { slug: target.slug, title: target.slug, content: 'New text.', type: 'concept' };
    const written = await executeActionDirect('wiki_write', params, fx.orgId, fx.people.agentUser, null, 'quick', { source: 'mcp_api', agentEmployeeId: employee.id });
    const [row] = (await q("SELECT id, approval_status FROM agent_actions WHERE org_id = $1 AND action = 'wiki_write' ORDER BY created_at DESC LIMIT 1", [fx.orgId])).rows;
    if (row.approval_status === 'pending') {
      assert.equal((await guestReadersForOwner(row.id))?.reads, reads, `${from.length} in hand: the card`);
      const approved = await executeWikiWriteAction({ employeeId: employee.id, actionId: row.id, params, orgId: fx.orgId, userId: fx.people.agentUser });
      assert.ok(approved.success, JSON.stringify(approved));
    } else assert.ok(written.success, JSON.stringify(written));
    assert.equal(await guestReads(target.slug), reads, `${from.length} in hand`);
    await q('DELETE FROM agent_channel_events WHERE id = ANY($1)', [events]);
  }
});

test('a source the agent names itself can close a page, never keep it open', { skip }, async () => {
  const cited = randomUUID();
  await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'The gate opens at ten.')", [cited, fx.orgId, fx.spaces.team, fx.people.member]);
  for (const [name, source, room, place] of [
    ['a message of the page\'s room, asked in another', { source_message_id: cited }, staff, staff],
    ['the page\'s room, asked in another', { source_space_id: fx.spaces.team }, staff, staff],
    ['another room, asked in the page\'s', { source_space_id: staff }, fx.spaces.team, staff],
    ['a message of the page\'s room, asked there', { source_message_id: cited }, fx.spaces.team, fx.spaces.team],
    ['a message of the page\'s room, asked by nobody', { source_message_id: cited }, null, fx.spaces.team],
  ] as Array<[string, Record<string, string>, string | null, string]>) {
    const target = await page(fx.spaces.team);
    const args = { page_id: target.id, patch: { content: `New text ${randomUUID()}.` }, ...source, ...(source.source_message_id ? { source_user_id: fx.people.member } : {}) };
    assert.equal((await guestReaders(await waiting('wiki_update', args, room)))?.reads, place === fx.spaces.team, `${name}: the card`);
    worked(await executeWikiUpdate(args as any, asked(room), { skipReceipt: true }));
    assert.equal((await lastEntry(target.id)).source_space_id, place, name);
    assert.equal(await guestReads(target.slug), place === fx.spaces.team, name);
  }
});

test('what Defty writes is of the chat it was asked in, on its card and in the page\'s log', { skip }, async () => {
  for (const [name, room, cited, reads] of [['the page\'s room', fx.spaces.team, fx.spaces.team, true], ['another room', staff, staff, false],
    ['another room, with a message of the page\'s room named', staff, fx.spaces.team, false]] as const) {
    const message = randomUUID();
    await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please change that page.')", [message, fx.orgId, cited, fx.people.member]);
    const target = await page(fx.spaces.team);
    const params = { slug: target.slug, title: target.slug, content: 'New text.', type: 'concept', source_message_id: message };
    // The same action on its card, and once it is approved.
    const id = await waiting('wiki_write', params, null);
    const frozen = await wikiProposalTargetValues('wiki_write', params, fx.orgId, fx.people.member);
    await q('UPDATE agent_actions SET before_state = $2, conversation_id = $3 WHERE id = $1', [id, JSON.stringify(frozen.before_state), room]);
    assert.equal((await guestReaders(id))?.reads, reads, `${name}: the card`);
    const written = await executeWikiWriteAction({ employeeId: defty.employeeId, actionId: id, params, orgId: fx.orgId, userId: fx.people.member });
    assert.ok(written.success, JSON.stringify(written));
    assert.equal((await lastEntry(target.id)).source_space_id, room, name);
    assert.equal(await guestReads(target.slug), reads, name);
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${target.slug}`)).status, 200, name);
    // One that runs at once, without a card.
    const again = { ...params, content: 'Newer text.' };
    const direct = await executeActionDirect('wiki_write', again, fx.orgId, fx.people.member, room, 'quick', { source: 'native' });
    assert.ok(direct.success, JSON.stringify(direct));
    assert.equal(await guestReads(target.slug), reads, `${name}: at once`);
  }
});

test('a page that a plan writes has its text from the room the plan was made in, and one without a plan from the chat', { skip }, async () => {
  for (const [name, room, planned, reads] of [
    ['a plan of the page\'s room', fx.spaces.team, true, true], ['a plan of another room', staff, true, false], ['no plan, asked in the page\'s room', fx.spaces.team, false, true], ['no plan, asked in another room', staff, false, false],
  ] as const) {
    const target = await page(fx.spaces.team);
    const params = { slug: target.slug, title: target.slug, content: 'New text.', type: 'concept' };
    const planId = planned ? await plan(room) : undefined;
    const facts = await waiting('wiki_write', params, null, 'pending', { planId, room });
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
    ['one that names the page\'s room, asked in another', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content, source_space_id: fx.spaces.team }, staff, { room_name: team, reads: false }],
    ['one that names another room, asked in the page\'s', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content, source_space_id: staff }, fx.spaces.team, { room_name: team, reads: false }],
    ['one that names the page\'s room, asked there', 'wiki_update', { page_id: (await page(fx.spaces.team)).id, patch: content, source_space_id: fx.spaces.team }, fx.spaces.team, { room_name: team, reads: true }],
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

test('a change that repeats the text of the page brings none, on the card and in the log', { skip }, async () => {
  for (const [name, change] of [['wiki_update', executeWikiUpdate], ['memory_update', executeMemoryUpdate]] as const) {
    for (const field of ['title', name === 'wiki_update' ? 'content' : 'body']) {
      const target = await page(fx.spaces.team);
      const patch = { [field]: field === 'title' ? target.slug : 'Text.', confidence: 0.4 };
      const args = name === 'wiki_update' ? { page_id: target.id, patch } : { slug: target.slug, patch };
      assert.equal((await guestReaders(await waiting(name, args, staff)))?.reads, true, `${name}, ${field}: the card`);
      worked(await (change as any)(args, asked(staff), { skipReceipt: true }));
      assert.deepEqual((await lastEntry(target.id)).changed_fields, ['confidence'], `${name}, ${field}`);
      assert.equal(await guestReads(target.slug), true, `${name}, ${field}`);
    }
  }
  const target = await page(fx.spaces.team);
  const params = { slug: target.slug, title: '', content: 'Text.', type: 'concept' };
  assert.equal((await guestReaders(await waiting('wiki_write', params, null, 'pending', { room: staff })))?.reads, true, 'wiki_write: the card');
  const written = await executeActionDirect('wiki_write', params, fx.orgId, fx.people.member, staff, 'quick', { source: 'native' });
  assert.ok(written.success, JSON.stringify(written));
  assert.equal(await guestReads(target.slug), true, 'wiki_write');
});

test('a page guests no longer read says nothing of them; a room the reader may not open has no name', { skip }, async () => {
  const mixed = await page(fx.spaces.team);
  worked(await executeWikiUpdate({ page_id: mixed.id, patch: { content: 'New text.' } } as any, asked(staff), { skipReceipt: true }));
  assert.equal(await guestReaders(await waiting('wiki_update', { page_id: mixed.id, patch: { content: 'More.' } }, fx.spaces.team)), undefined);

  const hidden = await waiting('wiki_update', { page_id: (await page(closed)).id, patch: { content: 'New text.' } }, null);
  assert.deepEqual(await guestReaders(hidden), { room_name: null, reads: true });
});

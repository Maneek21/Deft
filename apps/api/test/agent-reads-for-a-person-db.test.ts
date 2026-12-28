/**
 * An agent that reads something for a person shows what both of them may see, whatever the tool. What only the
 * agent may see stays with the agent, and its own mentions are read over its own connection only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { agentActions, agentEmployees, agentPlans, events, messages, nativeMentionDeliveries, notes, orgMembers, spaceMembers, tasks, users, wikiPages } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { createPlanRow, executePlan } from '../src/lib/agent-plans.js';
import {
  ACTION_TOOLS, AGENT_TOOLS, CALENDAR_READ_TOOLS, GITHUB_TOOLS, MANAGER_TOOLS, SUPERINTENDENT_ACTION_TOOLS, SUPERINTENDENT_TOOLS,
} from '../src/lib/agent-tools.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions } from '../src/lib/native-mentions.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
const guestId = randomUUID();
/** Everything the agent may see and Sam and the guest may not carries this word; a search asks for the other one. */
const HIDDEN = 'zq0815';
const WORD = 'zqfigures';
const today = new Date().toISOString().slice(0, 10);
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let roomSlug = '', ownSlug = '', sharedSlug = '', roomPageId = '', noteId = '';

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  f = await createNativeMentionFixture();
  [roomSlug, ownSlug, sharedSlug] = ['room', 'own', 'shared'].map((name) => `${name}-${f.orgId}`) as [string, string, string];
  // The second agent stands for the workspace's own Defty.
  await db.update(agentEmployees).set({ slug: 'defty-system', runtime_kind: 'defty_system', is_byoa: false, is_deleted: true }).where(eq(agentEmployees.id, f.employee2Id));
  await db.insert(users).values({ id: guestId, name: 'Gale', email: `gale-${guestId}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: guestId, role: 'guest' });
  await db.insert(spaceMembers).values([
    { space_id: f.publicSpaceId, user_id: guestId }, { space_id: f.privateSpaceId, user_id: f.agentId }, { space_id: f.privateSpaceId, user_id: f.agent2Id },
  ]);
  await db.update(tasks).set({ title: `${WORD} ${HIDDEN}`, description: HIDDEN, assignee_id: f.agentId }).where(eq(tasks.id, f.restrictedId));
  const page = { org_id: f.orgId, type: 'procedure' as const, user_id: f.ownerId };
  const pages = await db.insert(wikiPages).values([
    { ...page, title: `${WORD} ${HIDDEN} room`, slug: roomSlug, content: `${WORD} ${HIDDEN}`, scope: 'space', space_id: f.privateSpaceId },
    { ...page, title: `${WORD} ${HIDDEN} own`, slug: ownSlug, content: `${WORD} ${HIDDEN}`, scope: 'user', user_id: f.agentId },
    { ...page, title: `${WORD} for everybody`, slug: sharedSlug, content: `${WORD} open to all`, scope: 'org' },
  ]).returning();
  roomPageId = pages.find((row) => row.slug === roomSlug)!.id;
  const [note] = await db.insert(notes).values({ org_id: f.orgId, user_id: f.agentId, title: `${WORD} ${HIDDEN}`, content: HIDDEN }).returning();
  noteId = note!.id;
  const meeting = (user_id: string, title: string) => ({ org_id: f.orgId, user_id, title, source: 'google_calendar' as const, event_type: 'calendar_event',
    timestamp: new Date(`${today}T12:00:00Z`), metadata: { start: `${today}T12:00:00Z`, end: `${today}T12:30:00Z`, status: 'confirmed', allDay: false } });
  await db.insert(events).values([
    meeting(f.agentId, `${WORD} ${HIDDEN}`), meeting(f.samId, `${WORD} dentist`),
    { org_id: f.orgId, user_id: f.ownerId, title: `${WORD} pull request`, source: 'github', event_type: 'pr_opened', timestamp: new Date(), metadata: {} },
  ]);
  for (const [space_id, text] of [[f.privateSpaceId, HIDDEN], [f.publicSpaceId, 'everybody reads this']] as const) {
    for (const agent of [f.agentId, f.agent2Id]) {
      const content = `${nativeMentionToken(nativeMentionRef('person', agent))} ${WORD} ${text}`;
      const [message] = await db.insert(messages).values({ org_id: f.orgId, space_id, user_id: f.ownerId, content }).returning();
      await publishNativeMentions({ orgId: f.orgId, userId: f.ownerId }, { kind: 'message', id: message!.id }, nativeContentHash(content));
      // What the agent did there.
      if (agent === f.agentId) await db.insert(agentActions).values({ org_id: f.orgId, user_id: f.agentId, agent_employee_id: f.employeeId, conversation_id: space_id, message_id: message!.id,
        source: 'mcp', action: 'create_task', params: { title: `${WORD} ${text}` }, approval_tier: 'auto', approval_status: 'approved', executed_at: new Date() });
    }
  }
  for (const row of await db.select().from(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.org_id, f.orgId))) await deliverNativeMention(f.orgId, row.id);
});

after(async () => {
  if (!skip) {
    for (const table of [agentPlans, events, notes]) await db.delete(table).where(eq(table.org_id, f.orgId));
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(eq(users.id, guestId));
  }
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  await closeDb();
});

const read = async (tool: string, params: Record<string, unknown>, userId: string, employeeId?: string) =>
  (await executeToolCall(tool, params, f.orgId, userId, undefined, employeeId)).result;

/** What to ask each lookup for, so that it would find the hidden word if it looked where only the agent may look. */
const ASK: Record<string, () => Array<Record<string, unknown>>> = {
  native_mentions_search: () => [{ query: WORD }, { query: '' }],
  native_mentions_resolve: () => [{ refs: [nativeMentionRef('wiki_page', roomPageId), nativeMentionRef('task', f.restrictedId)] }],
  search_members: () => [{ query: 'a' }],
  list_spaces: () => [{}],
  search_messages: () => [{ query: WORD }, { space_id: f.privateSpaceId }, { space_name: 'Private planning' }],
  list_my_tasks: () => [{}],
  search_tasks: () => [{ query: WORD }, { assignee_name: 'Rita' }, { project_name: 'Launch' }],
  get_task_detail: () => [{ task_identifier: 'DEFT-43' }],
  get_task_dependencies: () => [{ task_identifier: 'DEFT-43' }],
  get_workspace_stats: () => [{ time_range: 'week' }],
  get_team_workload: () => [{}],
  get_project_progress: () => [{ project_name: 'Launch' }],
  list_projects: () => [{}],
  recall: () => [{}],
  search_decisions: () => [{ query: WORD }],
  get_user_activity: () => [{ user_name: 'Rita' }, { user_name: 'Jordan' }],
  search_blockers: () => [{ query: WORD }],
  search_knowledge: () => [{ query: WORD }],
  wiki_search: () => [{ query: WORD }],
  wiki_read: () => [{ slug: roomSlug }, { slug: ownSlug }],
  wiki_suggest_update: () => [{ slug: roomSlug, suggested_content: 'x', reason: 'x' }],
  read_canvas: () => [{ space_name: 'Private planning' }],
  search_documents: () => [{ query: WORD }],
  read_document: () => [{ document_id: noteId }],
  read_sheet_range: () => [{ document_id: noteId }],
  list_drive: () => [{}],
  search_notes: () => [{ query: WORD }],
  read_note: () => [{ note_id: noteId }],
  check_calendar: () => [{ date: today }],
  check_github_prs: () => [{}],
  get_team_health: () => [{}],
  get_team_performance: () => [{}],
  get_workload_balance: () => [{}],
  prep_oneone: () => [{ person: 'Rita' }],
  find_expert: () => [{ topic: WORD }],
  get_team_dynamics: () => [{}],
  analyze_skills_gap: () => [{}],
  get_burnout_risks: () => [{}],
  list_agent_employees: () => [{}],
  get_agent_activity: () => [{ limit: 100 }, { employee_id: f.employeeId, limit: 100 }],
  get_agent_economics: () => [{}],
};
/** Neither shows a record: they keep what was handed to them. */
const KEEPS_ONLY = new Set(['remember', 'create_plan']);
/** The records and actions of installed apps. For members: plan-step-agent-and-person-db.test.ts. */
const OF_AN_APP = /^(module|capability|app)_/;

test('every lookup an agent makes for a person is held to what that person may see', { skip }, async () => {
  const lookups = [...AGENT_TOOLS, ...CALENDAR_READ_TOOLS, ...GITHUB_TOOLS, ...MANAGER_TOOLS, ...SUPERINTENDENT_TOOLS].map((tool) => tool.name)
    .filter((name) => !ACTION_TOOLS.has(name) && !SUPERINTENDENT_ACTION_TOOLS.has(name) && !KEEPS_ONLY.has(name) && !OF_AN_APP.test(name));
  assert.deepEqual(lookups.filter((name) => !ASK[name]), [], 'a new lookup needs its question here');
  const shown = new Set<string>();
  for (const name of lookups) {
    for (const params of ASK[name]!()) {
      for (const who of [f.samId, guestId]) {
        const seen = JSON.stringify(await read(name, params, who, f.employeeId));
        assert.ok(!seen.includes(HIDDEN), `${name} ${JSON.stringify(params)}: ${seen.slice(0, 400)}`);
      }
      if (name !== 'wiki_suggest_update' && JSON.stringify(await read(name, params, f.agentId, f.employeeId)).includes(HIDDEN)) shown.add(name);
    }
  }
  // The same questions do find the word when the agent asks for itself.
  for (const name of ['wiki_read', 'check_calendar', 'search_messages', 'get_task_detail', 'get_agent_activity', 'native_mentions_search', 'native_mentions_resolve']) {
    assert.ok(shown.has(name), `${name} shows the agent its own (${[...shown].join(', ')})`);
  }
});

test('every name a step of a plan can look up is one of those asked above, and any other is refused', { skip }, async () => {
  const listed = new Set([...AGENT_TOOLS, ...CALENDAR_READ_TOOLS, ...GITHUB_TOOLS, ...MANAGER_TOOLS, ...SUPERINTENDENT_TOOLS].map((tool) => tool.name));
  const source = readFileSync(new URL('../src/lib/agent-context.ts', import.meta.url), 'utf8');
  const lookups = source.slice(source.indexOf('async function executeToolCallFor('));
  const answered = [...lookups.matchAll(/^ {4}case ['"`](\w+)['"`]\s*:|toolName\s*===?\s*['"`](\w+)['"`]/gm)].map((match) => (match[1] ?? match[2])!);
  assert.ok(answered.length > 40, `${answered.length} names read from the source`);
  assert.equal(lookups.match(/^ {4}case\b/gm)!.length + lookups.match(/toolName\s*===?/g)!.length, answered.length, 'every place that answers a name was read');
  assert.deepEqual(answered.filter((name) => !listed.has(name)), [], 'a name that is answered belongs in a tool list, and so in the test above');
  for (const who of [f.samId, guestId]) assert.deepEqual(await read('no_such_lookup', {}, who, f.employeeId), { error: 'Unknown tool: no_such_lookup' });
});

test('no lookup of an app answers a guest through an agent', { skip }, async () => {
  const ofApps = AGENT_TOOLS.map((tool) => tool.name).filter((name) => OF_AN_APP.test(name) && !ACTION_TOOLS.has(name));
  assert.ok(ofApps.length > 10, ofApps.join(', '));
  for (const name of ofApps) assert.equal((await read(name, {}, guestId, f.employeeId)).code, 'NOT_AVAILABLE_TO_GUESTS', name);
  assert.ok(Array.isArray((await read('module_list', {}, f.samId, f.employeeId)).modules));
});

test('what both may see still comes through the agent', { skip }, async () => {
  assert.match(JSON.stringify(await read('wiki_read', { slug: sharedSlug }, f.samId, f.employeeId)), /open to all/);
  assert.match(JSON.stringify(await read('wiki_search', { query: WORD }, f.samId, f.employeeId)), /for everybody/);
  assert.match(JSON.stringify(await read('native_mentions_search', { query: WORD }, f.samId, f.employeeId)), /for everybody/);
  // The owner is in the private room as the agent is, and still does not see the agent's own page.
  assert.match(JSON.stringify(await read('wiki_read', { slug: roomSlug }, f.ownerId, f.employeeId)), new RegExp(HIDDEN));
  assert.doesNotMatch(JSON.stringify(await read('wiki_read', { slug: ownSlug }, f.ownerId, f.employeeId)), new RegExp(HIDDEN));
  // A person's own calendar is theirs to read; through an agent it shows what is on both.
  assert.match(JSON.stringify(await read('check_calendar', { date: today }, f.samId)), /dentist/);
  assert.doesNotMatch(JSON.stringify(await read('check_calendar', { date: today }, f.samId, f.employeeId)), /dentist/);
});

test('the step of a plan shows its maker no more than they may see', { skip }, async () => {
  for (const [slug, expected] of [[roomSlug, false], [sharedSlug, true]] as const) {
    const { plan_id } = await createPlanRow({ org_id: f.orgId, user_id: f.samId, title: 'Read a page', agent_employee_id: f.employeeId, created_via: 'api',
      steps: [{ id: 'page', description: 'Read it', tool: 'wiki_read', params: { slug } }] } as Parameters<typeof createPlanRow>[0]);
    await db.update(agentPlans).set({ status: 'approved' }).where(eq(agentPlans.id, plan_id));
    await executePlan(plan_id, f.orgId, f.samId);
    const [plan] = await db.select().from(agentPlans).where(eq(agentPlans.id, plan_id));
    const kept = JSON.stringify([plan!.steps, plan!.context]);
    assert.equal((plan!.steps as Array<{ status: string }>)[0]!.status, 'completed', kept.slice(0, 600));
    assert.ok(!kept.includes(HIDDEN), kept.slice(0, 600));
    assert.equal(kept.includes('open to all'), expected, kept.slice(0, 600));
  }
});

test("an agent's own mentions are offered to nobody else and refused for everybody else", { skip }, async () => {
  const offered = AGENT_TOOLS.map((tool) => tool.name);
  for (const name of ['mention_attention_list', 'mention_attention_acknowledge']) {
    assert.ok(!offered.includes(name), name);
    for (const who of [f.ownerId, f.samId, guestId]) for (const employeeId of [undefined, f.employeeId, f.employee2Id]) {
      assert.deepEqual(Object.keys(await read(name, { attention_id: 'any' }, who, employeeId)).sort(), ['code', 'error'], `${name} ${who} ${employeeId}`);
    }
  }
});

test('pull requests are shown to members, not to a guest', { skip }, async () => {
  assert.match(JSON.stringify(await read('check_github_prs', {}, f.samId)), /pull request/);
  assert.equal((await read('check_github_prs', {}, guestId)).code, 'NOT_AVAILABLE_TO_GUESTS');
});

/** Defty's answer is for the people of the conversation: they are looked at once more when it is saved. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb } from '../src/lib/db.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { AUDIENCE_CHANGED_REPLY, PARTLY_DONE_LINE } from '../src/lib/document-audience.js';
import { _setAgentReplyTimeoutMsForTest, handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl(), concurrency: false };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let mia: string, noor: string, gus: string, defty: string, room: string;

beforeEach(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Reply people');
  [mia, noor, gus] = [await ws.person('Mia'), await ws.person('Noor'), await ws.person('Gus', 'guest')];
  const found = await ws.run(sql`SELECT id FROM users WHERE email = ${DEFTY_EMAIL}`);
  defty = (found.rows[0]?.id as string | undefined) ?? randomUUID();
  if (!found.rows[0]) await ws.run(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${defty}, ${DEFTY_EMAIL}, 'Defty', 'agent', true, true)`);
  await ws.run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ws.orgId}, ${defty}, 'member', true)`);
  room = await ws.room('private', [mia, noor, defty]);
});
afterEach(async () => { if (!options.skip) await ws.drop(); });
after(closeDb);

const SECRET = 'The Birch budget is 4,200.';

/** Mia asks, and `meanwhile` happens while Defty works on the answer. */
async function askWhile(meanwhile: (run: any) => Promise<unknown>, content = '@Defty what is the Birch budget?', made: Record<string, unknown> = {}) {
  const messageId = await ws.say(room, mia, content);
  const job = { id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: ws.orgId, spaceId: room, messageId, userId: mia, content, parentId: null } } as any;
  let runs = 0;
  const reply = () => handleAgentReply(job, { io: null, runQuery: async (run: any) => {
    runs += 1;
    await meanwhile(run);
    return { text: SECRET, pendingActions: [], executedActions: [], ...structuredClone(made), citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false } as any;
  } });
  // The queue tries again after an error.
  await reply().catch(() => reply());
  const said = (await ws.run(sql`SELECT content, metadata FROM messages WHERE org_id = ${ws.orgId} AND user_id = ${defty} ORDER BY created_at`)).rows;
  return { said: said.map((row) => String(row.content)), kept: JSON.stringify(said), runs };
}
const role = (userId: string, to: string) => ws.run(sql`UPDATE org_members SET role = ${to} WHERE org_id = ${ws.orgId} AND user_id = ${userId}`);
const leaves = (userId: string) => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${userId}`);

/** Each case: who is there besides Mia and Noor, and what happens meanwhile. */
type Case = [name: string, before: () => Promise<unknown>, meanwhile: () => Promise<unknown>];
const asItIs = async () => undefined;
let scout: Awaited<ReturnType<typeof ws.agent>>;
const withScout = async () => { scout = await ws.agent('Scout', noor); await ws.join(room, scout.userId); };
const worksIn = (...projects: string[]) => ws.run(sql`UPDATE agent_employees SET project_ids = ${projects.length ? sql`ARRAY[${sql.join(projects.map((id) => sql`${id}`), sql`, `)}]::text[]` : null} WHERE id = ${scout.id}`);

for (const [name, before, meanwhile] of [
  ['a guest is added', asItIs, () => ws.join(room, gus)],
  ['the asker is made a guest', asItIs, () => role(mia, 'guest')],
  ['a reader is made a guest', asItIs, () => role(noor, 'guest')],
  ['an agent is added', asItIs, withScout],
  ['an agent there is given only some projects', withScout, () => worksIn('a')],
  ['an agent there is given another project instead', async () => { await withScout(); await worksIn('a'); }, () => worksIn('b')],
  ['the room is made public', () => ws.person('Lea'), () => ws.run(sql`UPDATE spaces SET type = 'public' WHERE id = ${room}`)],
] as Case[]) test(`Defty asks to be asked again when, before its answer is saved, ${name}`, options, async () => {
  await before();
  const { said, kept, runs } = await askWhile(meanwhile);
  assert.equal(runs, 1, 'it is not worked out again');
  assert.deepEqual(said, [AUDIENCE_CHANGED_REPLY]);
  assert.ok(!kept.includes('4,200'), kept);
});

for (const [name, before, meanwhile] of [
  ['the asker leaves the room', asItIs, () => leaves(mia)],
  ['the asker leaves the workspace', asItIs, () => ws.run(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${mia}`)],
  ['the room is archived', asItIs, () => ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${room}`)],
] as Case[]) test(`Defty saves nothing when, before its answer is saved, ${name}`, options, async () => {
  await before();
  const { said, runs } = await askWhile(meanwhile);
  assert.deepEqual([said, runs], [[], 1]);
});

for (const [name, before, meanwhile] of [
  ['nothing changes', withScout, asItIs],
  ['somebody leaves', asItIs, () => leaves(noor)],
  ['a guest there is made a member', () => ws.join(room, gus), () => role(gus, 'member')],
  ['an agent there is given one project more', async () => { await withScout(); await worksIn('b'); }, () => worksIn('a', 'b')],
  ['an agent there may work in every project again', async () => { await withScout(); await worksIn('a'); }, () => worksIn()],
] as Case[]) test(`Defty answers when, before its answer is saved, ${name}`, options, async () => {
  await before();
  const { said, runs } = await askWhile(meanwhile);
  assert.equal(runs, 1);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /4,200/);
});

test('a card of an answer that was not given is not made, and the same question once more makes it once', options, async () => {
  const project = randomUUID();
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${project}, ${ws.orgId}, 'Harbour', 'HAR')`);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${project}, ${room})`);
  const request = '@Defty create a task to check the page titles in project "Harbour"';
  const made = { text: 'I can create that task for you.', pendingActions: [{ action: 'create_task', params: { title: 'Check the page titles', project_name: 'Harbour' } }] };
  const cards = async () => (await ws.run(sql`SELECT approval_status FROM agent_actions WHERE org_id = ${ws.orgId} AND action = 'create_task'`)).rows.map((row) => row.approval_status);
  assert.deepEqual((await askWhile(() => ws.join(room, gus), request, made)).said, [AUDIENCE_CHANGED_REPLY]);
  assert.deepEqual(await cards(), []);
  assert.equal((await ws.run(sql`SELECT id FROM messages WHERE org_id = ${ws.orgId} AND user_id = ${mia} AND is_deleted = false`)).rows.length, 1, 'the question stays');
  assert.equal((await askWhile(asItIs, request, made)).said.length, 2);
  assert.deepEqual(await cards(), ['pending']);
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${project}`);
});

for (const [name, meanwhile, says] of [
  ['somebody has joined', () => ws.join(room, gus), [`I drafted the action, but I could not create the approval card. Please try again or create it manually.\n\n${PARTLY_DONE_LINE}`]],
  ['the asker has left', () => leaves(mia), []],
] as Array<[string, () => Promise<unknown>, string[]]>) test(`an answer that is not given is not stored either: its card could not be saved and ${name}`, options, async () => {
  const reminder = { action: 'create_reminder', params: { content: 'Send the plan', remind_at: '2030-01-01T09:00:00Z' }, approval_tier: 'quick' };
  const made = { text: SECRET, assistantBlocks: [{ type: 'text', text: SECRET }], pendingActions: [reminder],
    executedActions: [{ actionId: null, action: 'app_orders_create', params: {}, success: true, result: { note: SECRET }, readOnly: false }] };
  await ws.run(sql.raw(`CREATE OR REPLACE FUNCTION no_card_here() RETURNS trigger AS $$
    BEGIN IF NEW.org_id = '${ws.orgId}' THEN RAISE EXCEPTION 'no card'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`));
  await ws.run(sql`CREATE TRIGGER no_card_here BEFORE INSERT ON agent_actions FOR EACH ROW EXECUTE FUNCTION no_card_here()`);
  try {
    const { said, kept } = await askWhile(meanwhile, '@Defty remind me on 1 January 2030 at 9am to send the plan', made);
    assert.deepEqual(said, says);
    assert.ok(!kept.includes('4,200'), kept);
  } finally {
    await ws.run(sql`DROP TRIGGER IF EXISTS no_card_here ON agent_actions`);
    await ws.run(sql`DROP FUNCTION IF EXISTS no_card_here()`);
  }
});

test('an answer that is not given is not stored either: a card takes its place', options, async () => {
  const project = randomUUID();
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${project}, ${ws.orgId}, 'Quayside', 'QUA')`);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${project}, ${room})`);
  const { said, kept } = await askWhile(asItIs, '@Defty create a task to check the page titles in project "Quayside"', { text: SECRET,
    assistantBlocks: [{ type: 'text', text: SECRET }], pendingActions: [{ action: 'create_task', params: { title: 'Check the page titles', project_name: 'Quayside' } }] });
  assert.equal(said.length, 1);
  assert.match(said[0]!, /Check the page titles/);
  assert.ok(!kept.includes('4,200'), kept);
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${project}`);
});

test('what was done at once is not left unsaid when the answer is not given', options, async () => {
  const done = { executedActions: [{ actionId: null, action: 'app_binding_invoke', params: {}, success: true, result: { name: 'Birch' }, readOnly: true }] };
  const { said, kept } = await askWhile(() => ws.join(room, gus), undefined, done);
  assert.deepEqual(said, [`${AUDIENCE_CHANGED_REPLY}\n\n${PARTLY_DONE_LINE}`]);
  assert.ok(!kept.includes('Birch') && !kept.includes('tokens_in'), kept);
  // The tool of an App that is installed here is marked as a write.
  const installed = { action: 'app_orders_create', readOnly: false };
  for (const other of [installed, { action: 'wiki_suggest_update' }, { action: 'remember' }]) {
    await leaves(gus);
    const { said: next } = await askWhile(() => ws.join(room, gus), undefined, { executedActions: [{ ...done.executedActions[0], ...other }] });
    assert.deepEqual(next.at(-1), `${AUDIENCE_CHANGED_REPLY}\n\n${PARTLY_DONE_LINE}`, other.action);
  }
  // A lookup is nothing that was done, and neither is a call that failed.
  const looked = { executedActions: [{ ...done.executedActions[0], action: 'search_tasks' }, { ...done.executedActions[0], success: false }] };
  await leaves(gus);
  assert.deepEqual((await askWhile(() => ws.join(room, gus), undefined, looked)).said.at(-1), AUDIENCE_CHANGED_REPLY);
});

const FAILED = 'I could not complete this lookup. Please retry.';
for (const [name, executed, says] of [
  ['a note was saved', [{ action: 'remember', success: true, readOnly: true }], `${FAILED}\n\n${PARTLY_DONE_LINE}`],
  ['a change to a page was suggested', [{ action: 'wiki_suggest_update', success: true, readOnly: true }], `${FAILED}\n\n${PARTLY_DONE_LINE}`],
  ['a reminder was set', [{ action: 'create_reminder', success: true, readOnly: false }], `${FAILED}\n\n${PARTLY_DONE_LINE}`],
  ['records were only read', [{ action: 'search_tasks', success: true, readOnly: true }], FAILED],
  ['a note could not be saved', [{ action: 'remember', success: false, readOnly: true }], FAILED],
] as Array<[string, Array<Record<string, unknown>>, string]>) test(`when the AI service stops before the answer, it says that something was done only if it was: ${name}`, options, async () => {
  const { said } = await askWhile(asItIs, '@Defty what is the Birch budget?', { text: FAILED, providerFailed: true,
    assistantBlocks: [{ type: 'text', text: FAILED }], executedActions: executed.map((action) => ({ actionId: null, params: {}, result: {}, ...action })) });
  assert.deepEqual(said, [says]);
});

test('when Defty runs out of time or has no answer, it says that something was done', options, async () => {
  const done = { providerFailed: true, executedActions: [{ actionId: null, action: 'remember', params: {}, success: true, result: {}, readOnly: true }] };
  const looked = { ...done, executedActions: [{ ...done.executedActions[0], action: 'search_tasks' }] };
  const outOfTime = (run: any) => new Promise((resolve) => { run.abortSignal.addEventListener('abort', resolve, { once: true }); });
  _setAgentReplyTimeoutMsForTest(200);
  try {
    for (const [made, times] of [[done, 1], [looked, 0]] as const) {
      const last = (await askWhile(outOfTime, undefined, { ...made, text: FAILED })).said.at(-1)!;
      assert.match(last, /Please retry/);
      assert.equal(last.split(PARTLY_DONE_LINE).length - 1, times, last);
    }
  } finally {
    _setAgentReplyTimeoutMsForTest(null);
  }
  for (const [made, times] of [[done, 1], [looked, 0]] as const) {
    const last = (await askWhile(asItIs, undefined, { ...made, providerFailed: undefined, text: '' })).said.at(-1)!;
    assert.match(last, /I could not finish this lookup/);
    assert.equal(last.split(PARTLY_DONE_LINE).length - 1, times, last);
  }
});

test('that something was done stays said, once, when the card it stands beside is there already', options, async () => {
  const project = randomUUID();
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${project}, ${ws.orgId}, 'Boathouse', 'BOA')`);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${project}, ${room})`);
  const made = { text: FAILED, providerFailed: true, pendingActions: [{ action: 'create_task', params: { title: 'Check the page titles', project_name: 'Boathouse', idempotency_key: 'page-titles' } }],
    executedActions: [{ actionId: null, action: 'remember', params: {}, success: true, result: {}, readOnly: true }] };
  for (const [asked, says] of [['first', /Check the page titles/], ['again', /already drafted/]] as const) {
    const last = (await askWhile(asItIs, '@Defty create a task to check the page titles in project "Boathouse"', made)).said.at(-1)!;
    assert.match(last, says, asked);
    assert.equal(last.split(PARTLY_DONE_LINE).length, 2, `${asked}: ${last}`);
  }
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${project}`);
});

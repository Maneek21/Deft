/**
 * What an approval says about itself (lib/approval-review-facts.ts), as every
 * list and card gets it: the same facts for the same action on each route, the
 * room the post really goes to, the project a connected agent's task lands in,
 * and nothing of a draft kept for the person who asked.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { HELD_AS_DESTRUCTIVE } from '../src/lib/agent-approval.js';
import { ONE_SNAPSHOT } from '../src/lib/agent-action-rule-scope.js';
import { readActionContentAnswers } from '../src/lib/action-content.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { closeDb, db } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { requestHumanApproval } from '../src/lib/mcp-tools/cooperative.js';
import { sendMessage, taskCreate } from '../src/lib/mcp-tools/writes.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const s = randomUUID().slice(0, 8);
const orgId = randomUUID();
const asker = randomUUID();
const admin = randomUUID();
const helperUser = randomUUID();
const helper = randomUUID();
const room = { conversation: randomUUID(), launch: randomUUID(), other: randomUUID(), secret: randomUUID(), dm: randomUUID() };
const project = { first: randomUUID(), second: randomUUID() };
const connection = { described: randomUUID(), bare: randomUUID() };
const draftText = `Nobody else reads this ${s}`;
const roles: Record<string, string> = { [asker]: 'member', [admin]: 'admin' };
const FACTS = ['review_level', 'connected_tool', 'content_withheld', 'target', 'proposer', 'requested_by_viewer'] as const;

let client: pg.Client;
let app: Hono;
let defty = '';
let question = '';

const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function action(name: string, params: Record<string, unknown>, opts: {
  tier?: string; source?: string; user?: string; employee?: string | null; connection?: string | null; message?: string | null; conversation?: string | null;
} = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,message_id,agent_employee_id,mcp_connection_id,source,action,params,approval_tier,approval_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending')`, [id, orgId, opts.user ?? asker, opts.conversation ?? null, opts.message ?? null,
    opts.employee ?? null, opts.connection ?? null, opts.source ?? 'native', name, JSON.stringify(params), opts.tier ?? 'full']);
  return id;
}

/** The comment's words, kept on a hidden thread while the action waits. */
async function waitingComment(actionId: string, commentId: string, document: string): Promise<void> {
  await q(`INSERT INTO document_comments(id,org_id,document_id,body_json,body_text,author_user_id,agent_user_id,action_id,is_deleted)
    VALUES($1,$2,$3,'{"type":"doc","content":[]}'::jsonb,'Which date?',$4,$5,$6,true)`, [commentId, orgId, document, asker, helperUser, actionId]);
}

const facts = async (id: string, viewer = asker) => {
  const found = (await approvalReviewFacts({ id: viewer, org_id: orgId, role: roles[viewer] }, [id])).get(id);
  assert.ok(found, 'the action has facts');
  return found;
};

async function request(path: string, init: RequestInit = {}, viewer = asker) {
  const response = await app.request(path, { ...init, headers: { 'x-viewer': viewer, 'content-type': 'application/json' } });
  const body = await response.text();
  assert.equal(response.status, 200, `${path}: ${body}`);
  return { json: JSON.parse(body) as unknown, body };
}

/** The action, wherever in the answer it is. */
function find(value: unknown, id: string): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const entry of value) { const found = find(entry, id); if (found) return found; }
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const object = value as Record<string, unknown>;
  if ((object.id === id || object.action_id === id) && typeof object.action === 'string') return object;
  // A notification's own `metadata` names the action too; its card is in `approval`.
  for (const [key, entry] of Object.entries(object)) { const found = key === 'metadata' ? null : find(entry, id); if (found) return found; }
  return null;
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Made-up studio', `facts-${s}`]);
  for (const [id, name] of [[asker, 'Asha'], [admin, 'Bo']] as const) {
    await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)`, [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgId, id, roles[id]]);
  }
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Helper','agent',true)`, [helperUser, `${helperUser}@example.test`]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), orgId, helperUser]);
  await q('INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$3,$4,$5,$8),($2,$3,$6,$7,$8)',
    [project.first, project.second, orgId, 'Website', `W${s.slice(0, 5)}`.toUpperCase(), 'Office', `O${s.slice(0, 5)}`.toUpperCase(), asker]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,project_ids,trust_level,max_daily_actions,created_by,is_active,is_byoa)
    VALUES($1,$2,$3,'Helper',$4,'project_manager','test',ARRAY[$5,$6]::text[],'conservative',50,$7,true,true)`,
  [helper, orgId, helperUser, `helper-${s}`, project.first, project.second, admin]);
  defty = await ensureDeftyMembership(orgId);
  const spaces: Array<[string, string, string, string[]]> = [
    [room.conversation, 'agent_conversation', 'Defty', [asker, defty]],
    [room.launch, 'public', 'beacon-2-launch', [asker, admin]],
    [room.other, 'public', 'beacon-old', [asker, admin]],
    [room.secret, 'private', 'secret-plans', [asker]],
    [room.dm, 'dm', 'dm', [asker, admin]],
  ];
  for (const [id, type, name, members] of spaces) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, name, type, asker]);
    for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  }
  question = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [question, orgId, room.conversation, defty, 'I drafted that for you.']);
  for (const [id, cache] of [
    [connection.described, [{ name: 'mcp__books__send_invoice', originalName: 'send_invoice', annotations: { destructiveHint: false } },
      { name: 'mcp__books__void_invoice', originalName: 'void_invoice', annotations: { destructiveHint: true } }]],
    [connection.bare, null],
  ] as const) {
    await q(`INSERT INTO mcp_connections(id,org_id,name,slug,server_url,transport,auth_type,is_active,tools_cache,created_by)
      VALUES($1,$2,'Books',$3,'https://example.test/mcp','streamable-http','none',true,$4,$5)`, [id, orgId, `books-${id.slice(0, 8)}`, cache ? JSON.stringify(cache) : null, admin]);
  }
  const { agentRoutes } = await import('../src/routes/agent.js');
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');
  const { inboxRoutes } = await import('../src/routes/inbox.js');
  const { attentionRoutes } = await import('../src/routes/attention.js');
  app = new Hono();
  app.use('*', async (c, next) => {
    const id = c.req.header('x-viewer')!;
    c.set('user' as never, { id, org_id: orgId, email: `${id}@example.test`, role: roles[id] } as never);
    await next();
  });
  app.route('/api/agent', agentRoutes);
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/inbox', inboxRoutes);
  app.route('/api/attention', attentionRoutes);
});

after(async () => {
  await client?.end();
  await closeDb();
});

test('every route says the same about the same action, and the post goes where they say', skip, async () => {
  const id = await action('post_message', { space_id: room.launch, resolved_space_id: room.other, content: 'We launch on Thursday.' },
    { conversation: room.conversation, message: question });
  const expected = {
    review_level: 'card', connected_tool: false, content_withheld: false,
    target: { kind: 'space', id: room.launch, name: 'beacon-2-launch' }, proposer: 'defty', requested_by_viewer: true,
  };
  for (const path of [
    '/api/agent/actions', '/api/agent/actions/pending', `/api/agent/actions/pending-by-space?space_id=${room.conversation}`,
    '/api/agent/actions/recent?limit=20', `/api/agent/conversations/${room.conversation}/messages`,
    '/api/dashboard', '/api/dashboard/agent-activity', '/api/inbox', '/api/attention?lane=needs_you',
  ]) {
    const found = find((await request(path)).json, id);
    assert.ok(found, `${path} lists the action`);
    assert.deepEqual(Object.fromEntries(FACTS.map((key) => [key, found[key]])), expected, path);
  }
  const { json } = await request(`/api/agent/actions/${id}/approve`, { method: 'POST' });
  assert.deepEqual(Object.fromEntries(FACTS.map((key) => [key, (json as Record<string, unknown>)[key]])), expected, 'the answer to approve');
  const { rows } = await q(`SELECT space_id FROM messages WHERE org_id=$1 AND content='We launch on Thursday.'`, [orgId]);
  assert.deepEqual(rows, [{ space_id: room.launch }], 'the post is in the room the card named');
});

test('an approval names who asked for it, to a reader who may see that person', skip, async () => {
  const id = await action('create_document', { title: 'Plan', markdown: 'Draft' });
  assert.equal((await facts(id)).requested_by_name, 'Asha');
  assert.equal((await facts(id, admin)).requested_by_name, 'Asha');
  // The reader's own request is told by who they are, not by what they are called.
  const { rows: [{ name }] } = await q('SELECT name FROM users WHERE id=$1', [admin]);
  await q(`UPDATE users SET name='Asha' WHERE id=$1`, [admin]);
  assert.deepEqual([(await facts(id)).requested_by_viewer, (await facts(id, admin)).requested_by_viewer], [true, false], 'a reviewer with the same name');
  await q('UPDATE users SET name=$2 WHERE id=$1', [admin, name]);
  const guest = randomUUID();
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Gus','human',false)`, [guest, `${guest}@example.test`]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'guest',true)`, [randomUUID(), orgId, guest]);
  assert.equal((await facts(id, guest)).requested_by_name, null, 'a guest who shares no room with them');
  // A task Defty found in a chat belongs to the person who wrote the message, not to the account that stored it.
  const found = await action('create_task', { title: 'Call the printer', source_user_id: asker }, { source: 'defty_capture', user: admin });
  assert.equal((await facts(found)).requested_by_name, 'Asha');
  assert.deepEqual([(await facts(found)).requested_by_viewer, (await facts(found, admin)).requested_by_viewer], [true, false], 'the account that stored it did not ask');
  // What a person asked a connected agent to do in a chat is theirs too.
  const asked = randomUUID();
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room.launch, helperUser]);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Helper, please make the task')`, [asked, orgId, room.launch, asker]);
  await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,actor_user_id,kind,source_kind,source_id,space_id,idempotency_key,status,payload)
    VALUES($1,$2,$3,$4,'message.created','message',$5,$6,$7,'completed',$8)`,
  [randomUUID(), orgId, helper, asker, asked, room.launch, `message:${asked}:employee:${helper}`, JSON.stringify({ author_role: 'member' })]);
  const bound = await action('task_create', { title: 'Make it' }, { employee: helper, source: 'mcp', user: helperUser, message: asked });
  assert.equal((await facts(bound)).requested_by_name, 'Asha');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room.launch, helperUser]);
});

test('a decision outside Deft says who may confirm it: an owner, an admin, or the person who authorized it', skip, async () => {
  const id = await action('external_decision', { operation: 'invoice.send', summary: 'Send the invoice' }, { employee: helper, source: 'external_decision' });
  assert.deepEqual([(await facts(id)).viewer_can_verify, (await facts(id, admin)).viewer_can_verify], [false, true]);
  await q('UPDATE agent_actions SET approved_by_user_id=$2 WHERE id=$1', [id, asker]);
  assert.equal((await facts(id)).viewer_can_verify, true, 'the person who authorized it');
  assert.equal('viewer_can_verify' in await facts(await action('post_message', { space_id: room.launch, content: 'Hi' })), false, 'only a decision outside Deft is confirmed');
});

test('a stopped agent’s external decision and record nomination both stay pending', skip, async () => {
  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const { createExternalDecisionProposal } = await import('../src/lib/external-decisions.js');
  const enabled = process.env.DEFT_EXTERNAL_DECISION_CARDS;
  process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
  const created = await createExternalDecisionProposal({
    orgId, employeeId: helper, employeeSlug: 'helper',
    proposal: {
      external_system: 'calendar', external_operation: 'update', summary: 'Move the meeting',
      target_ref: 'event-1', pin_target_ref_only: true, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  if (enabled === undefined) delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
  else process.env.DEFT_EXTERNAL_DECISION_CARDS = enabled;
  assert.ok(created.ok, JSON.stringify(created));
  const nomination = await action('app_record_mirror_nominate', {}, { employee: helper, source: 'app_record_mirror', user: admin });
  await q("UPDATE agent_employees SET unhealthy=true, unhealthy_reason='Paused for review' WHERE id=$1", [helper]);
  try {
    for (const id of [created.decision.decision_id, nomination]) {
      const result = await approveAction(id, admin);
      assert.equal(result.status, 'error', JSON.stringify(result));
      assert.equal(result.code, 'INVALID_STATE', JSON.stringify(result));
      assert.match(result.message, /was stopped: Paused for review/);
      const row = (await q('SELECT approval_status,approved_by_user_id,executed_at FROM agent_actions WHERE id=$1', [id])).rows[0];
      assert.deepEqual(row, { approval_status: 'pending', approved_by_user_id: null, executed_at: null });
    }
  } finally {
    await q('UPDATE agent_employees SET unhealthy=false, unhealthy_reason=null WHERE id=$1', [helper]);
  }
});

test('one action is read as it is now, by the people the list shows it to', skip, async () => {
  const id = await action('post_message', { space_id: room.launch, content: 'Read me again.' });
  const read = async (viewer = asker) => (await request(`/api/agent/actions/${id}`, {}, viewer)).json as Record<string, unknown>;
  const waiting = await read();
  assert.deepEqual([waiting.approval_status, waiting.viewer_can_approve, waiting.decided_by_viewer, waiting.receipt === null ? null : (waiting.receipt as { executed_at: unknown }).executed_at],
    ['pending', true, false, null]);
  assert.equal((waiting.target as { name: string }).name, 'beacon-2-launch');
  assert.equal((await read(admin)).viewer_can_approve, false);
  await request(`/api/agent/actions/${id}/approve`, { method: 'POST' });
  const done = await read();
  assert.deepEqual([done.approval_status, done.decided_by_viewer], ['approved', true]);
  assert.equal((done.receipt as { approved_by_name: string }).approved_by_name, 'Asha');
  assert.equal((await read(admin)).decided_by_viewer, false, 'somebody else decided it');
  const dismissed = await action('create_note', { title: 'Mine', content: draftText });
  await request(`/api/agent/actions/${dismissed}/reject`, { method: 'POST', body: '{}' });
  const no = (await request(`/api/agent/actions/${dismissed}`)).json as Record<string, unknown>;
  assert.deepEqual([no.approval_status, no.decided_by_viewer], ['rejected', true]);
  const unseen = await app.request(`/api/agent/actions/${randomUUID()}`, { headers: { 'x-viewer': asker } });
  assert.deepEqual([unseen.status, await unseen.json()], [404, { error: 'Not found', code: 'NOT_FOUND' }]);
  // An owner or admin who may know of the draft is not shown its text.
  const other = await app.request(`/api/agent/actions/${dismissed}`, { headers: { 'x-viewer': admin } });
  assert.equal((await other.text()).includes(draftText), false);
});

test('a reply names the room of the message it answers, and the thread it lands in', skip, async () => {
  const [first, reply] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id) VALUES($1,$3,$4,$5,'When do we launch?',NULL),($2,$3,$4,$5,'Thursday?',$1)`,
    [first, reply, orgId, room.launch, asker]);
  const thread = { kind: 'thread', id: first, name: 'beacon-2-launch', room_name: 'beacon-2-launch', starts_with: 'When do we launch?' };
  assert.deepEqual((await facts(await action('post_thread_reply', { parent_message_id: reply, content: 'Yes.' }))).target, thread);
  assert.deepEqual((await facts(await action('post_thread_reply', { parent_message_id: randomUUID(), content: 'Yes.' }))).target,
    { kind: 'thread', id: '', name: null, room_name: null }, 'a message nobody can find');
  // A long first message is cut after a word, and a mention in it is read as the name.
  await q('UPDATE messages SET content=$2 WHERE id=$1', [first, `<p><@${admin}|Bo> when do we launch the new site, and who tells the printer about it?</p>`]);
  const answer = await action('post_thread_reply', { parent_message_id: reply, content: 'Yes.' });
  assert.equal(((await facts(answer)).target as { starts_with?: string }).starts_with, '@Bo when do we launch the new site, and who tells the…');
  await q('UPDATE messages SET is_deleted=true WHERE id=$1', [first]);
  assert.equal('starts_with' in (await facts(answer)).target!, false, 'a deleted message is not quoted');
  const private_ = randomUUID();
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Between us')`, [private_, orgId, room.secret, asker]);
  const hidden = await action('post_thread_reply', { parent_message_id: private_, content: 'Yes.' });
  assert.equal(((await facts(hidden)).target as { starts_with?: string }).starts_with, 'Between us');
  assert.equal((await facts(hidden, admin)).target, null, 'nothing of it to someone who cannot read that room');
});

test('a room is named only to someone who can read it, and a conversation by its people', skip, async () => {
  const secret = await action('post_message', { space_id: room.secret, content: 'Hi' });
  assert.deepEqual((await facts(secret)).target, { kind: 'space', id: room.secret, name: 'secret-plans' });
  const hidden = await facts(secret, admin);
  assert.notEqual(hidden.target && 'name' in hidden.target ? hidden.target.name : null, 'secret-plans');
  assert.deepEqual((await facts(await action('post_message', { space_id: room.conversation, content: 'Hi' }))).target,
    { kind: 'person', id: asker, name: 'Asha' });
  assert.deepEqual((await facts(await action('post_message', { space_id: room.dm, content: 'Hi' }))).target,
    { kind: 'space', id: room.dm, name: 'Asha, Bo', direct: true });
  assert.deepEqual((await facts(await action('post_message', { space_name: 'beacon-2-launch', content: 'Hi' }))).target,
    { kind: 'space', id: room.launch, name: 'beacon-2-launch' }, 'the room a name means to the person it posts for');
});

test('a waiting card says when a guest will read what it posts, in a room, a thread, a task, a project and a document', skip, async () => {
  const guest = randomUUID();
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Gia','human',false)`, [guest, `${guest}@example.test`]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'guest',true)`, [randomUUID(), orgId, guest]);
  const [client_, first, linked, theirs, ours, drive, shared, own] = Array.from({ length: 8 }, () => randomUUID());
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'harbour','private',$3)`, [client_, orgId, asker]);
  for (const user of [asker, guest]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), client_, user]);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'When do we open?')`, [first, orgId, client_, guest]);
  await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [linked, orgId, 'Harbour', `H${s.slice(0, 5)}`.toUpperCase()]);
  await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), linked, client_]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id) VALUES($1,$3,$4,901,'For the client',$5,$6),($2,$3,$4,902,'For us',$5,NULL)`,
    [theirs, ours, orgId, project.second, asker, guest]);
  await q(`INSERT INTO drives(id,org_id,name,kind,created_by) VALUES($1,$2,'Client drive','private',$3)`, [drive, orgId, asker]);
  await q(`INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'full')`, [randomUUID(), orgId, drive, asker]);
  for (const [document, title] of [[shared, 'Offer'], [own, 'Costs']]) await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,created_by)
    VALUES($1,$2,$3,$4,'{"type":"doc","content":[]}'::jsonb,'',$5)`, [document, orgId, drive, title, asker]);
  await q(`INSERT INTO document_shares(id,org_id,document_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'view')`, [randomUUID(), orgId, shared, guest]);
  const onDocument = async (document: string) => {
    const comment = randomUUID();
    const id = await action('comment_on_document', { document_id: document, comment_id: comment }, { message: question, conversation: room.conversation });
    await waitingComment(id, comment, document);
    return id;
  };
  const plan = (...projects: object[]) => ({ projects: projects.map((one) => ({ id: randomUUID(), name: 'Fair', create_project: false, tasks: [{ title: 'Paint' }], ...one })) });
  const cards: Array<[string, string, boolean]> = [
    ['the room', await action('post_message', { space_id: client_, content: 'Hi' }), true],
    ['its thread', await action('post_thread_reply', { parent_message_id: first, content: 'At ten.' }), true],
    ['a room without guests', await action('post_message', { space_id: room.launch, content: 'Hi' }), false],
    ['a task that names them', await action('comment_on_task', { task_identifier: theirs, comment: 'Done' }), true],
    ['a task that does not', await action('comment_on_task', { task_identifier: ours, comment: 'Done' }), false],
    ['a project of their room', await action('task_create', { project_id: linked, title: 'Paint' }), true],
    ['a project they see only a task of', await action('task_create', { project_id: project.second, title: 'Paint' }), false],
    ['a task for them, by their id', await action('task_create', { project_id: project.second, title: 'Paint', assignee_id: guest }), true],
    ['a task for them, by their name', await action('create_task', { resolved_project_id: project.second, title: 'Paint', assignee_name: 'gia' }), true],
    ['a task for somebody else', await action('create_task', { resolved_project_id: project.second, title: 'Paint', assignee_name: 'Asha' }), false],
    ['a part of a task for them', await action('task_create', { project_id: project.second, title: 'Paint', subtasks: [{ title: 'Buy' }, { title: 'Dry', assignee_name: 'Gia' }] }), true],
    ['a plan with a task for them', await action('workspace_plan_import', { projects: [{ id: project.second, name: 'x', create_project: false, tasks: [{ title: 'Paint', assignee_id: guest }] }] }), true],
    ['a task they get with the comment', await action('task_update', { task_id: ours, patch: { comment: 'Yours', assignee_id: guest } }), true],
    ['a task somebody else gets', await action('task_update', { task_id: ours, patch: { comment: 'Yours', assignee_id: asker } }), false],
    ['a task that names them, with a comment', await action('task_update', { task_id: theirs, patch: { comment: 'Yours' } }), true],
    ['a task that goes from them to somebody else', await action('task_update', { task_id: theirs, patch: { comment: 'Asha has it', assignee_id: asker } }), false],
    ['a task that is taken from them', await action('task_update', { task_id: theirs, patch: { comment: 'Later', assignee_id: null } }), false],
    ['a plan for a new project with a task for them', await action('workspace_plan_import', plan({ create_project: true, tasks: [{ title: 'Paint', assignee_id: guest }] })), true],
    ['a plan for two projects, one of their room', await action('workspace_plan_import', plan({ id: project.second }, { id: linked })), true],
    ['a plan for two others', await action('workspace_plan_import', plan({ id: project.second }, { create_project: true })), false],
    ['a person, who is named already', await action('document_send', { document_id: own, target_user_id: guest }), false],
    ['a document shared with them', await onDocument(shared!), true],
    ['one that is not', await onDocument(own!), false],
  ];
  for (const [what, id, reads] of cards) {
    const { target } = await facts(id);
    assert.ok(target?.name, `${what} is named`);
    assert.equal(target.guests ?? false, reads, what);
  }
  const [, posted] = cards[0]!;
  assert.equal('guests' in ((await facts(posted, guest)).target ?? {}), false, 'not to a guest');
  await q('UPDATE org_members SET is_active=false WHERE user_id=$1', [guest]);
  assert.equal('guests' in (await facts(posted)).target!, false, 'nobody left to read it');
  await q('UPDATE org_members SET is_active=true WHERE user_id=$1', [guest]);
  await request(`/api/agent/actions/${posted}/approve`, { method: 'POST' });
  assert.equal('guests' in (await facts(posted)).target!, false, 'only while it waits');
});

test("a connected agent's task names the project it is for, and lands there after the agent's list changes", skip, async () => {
  const title = `Order the badges ${s}`;
  const queued = await taskCreate({ caller_employee_slug: `helper-${s}`, title, project_name: 'website' },
    { org_id: orgId, employee_id: helper, employee_slug: `helper-${s}`, trust_level: 'conservative' });
  assert.equal(queued.isError ?? false, false, queued.content[0]?.text);
  const { rows: [row] } = await q(`SELECT id, params FROM agent_actions WHERE org_id=$1 AND action='task_create' AND params->>'title'=$2`, [orgId, title]);
  assert.equal(row.params.project_id, project.first);
  const said = await facts(row.id, admin);
  assert.deepEqual(said.target, { kind: 'project', id: project.first, name: 'Website' });
  assert.equal(said.proposer, 'employee');
  assert.equal(said.connected_tool, false);
  await q('UPDATE agent_employees SET project_ids=ARRAY[$2,$1]::text[] WHERE id=$3', [project.first, project.second, helper]);
  await approveAction(row.id, admin);
  const { rows } = await q('SELECT project_id FROM tasks WHERE org_id=$1 AND title=$2', [orgId, title]);
  assert.deepEqual(rows, [{ project_id: project.first }]);
});

test('a task asked for through a general approval request is settled the same way', skip, async () => {
  const ctx = { org_id: orgId, employee_id: helper, employee_slug: `helper-${s}`, trust_level: 'conservative' as const };
  const ask = (params: Record<string, unknown>) => requestHumanApproval({ action: 'task_create', summary: 'Track it', params }, ctx);
  const setDefault = (first: string, second: string) => q('UPDATE agent_employees SET project_ids=ARRAY[$1,$2]::text[] WHERE id=$3', [first, second, helper]);
  await setDefault(project.first, project.second);
  const title = `Book the hall ${s}`;
  const asked = await ask({ title, project_name: 'website' });
  assert.equal(asked.isError ?? false, false, asked.content[0]?.text);
  const { rows: [row] } = await q(`SELECT id, params FROM agent_actions WHERE org_id=$1 AND action='task_create' AND params->>'title'=$2`, [orgId, title]);
  assert.equal(row.params.project_id, project.first);
  assert.deepEqual((await facts(row.id, admin)).target, { kind: 'project', id: project.first, name: 'Website' });
  await setDefault(project.second, project.first);
  await approveAction(row.id, admin);
  const { rows } = await q('SELECT project_id FROM tasks WHERE org_id=$1 AND title=$2', [orgId, title]);
  assert.deepEqual(rows, [{ project_id: project.first }]);
  const refused = await ask({ title: 'Nowhere', project_id: randomUUID() });
  assert.equal(refused.isError, true, 'a project it may not use is refused before anything is stored');
  assert.equal((await q(`SELECT 1 FROM agent_actions WHERE org_id=$1 AND params->>'title'='Nowhere'`, [orgId])).rowCount, 0);
});

test('a waiting message is named by the person it goes to, a sent one by the room it is in', skip, async () => {
  const dm = randomUUID();
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'DM','dm',$3)`, [dm, orgId, asker]);
  for (const user of [asker, helperUser]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), dm, user]);
  const send = async (params: Record<string, unknown>, sentTo?: string) => {
    const id = await action('send_message', { content: 'Hi', ...params }, { employee: helper, source: 'mcp', user: helperUser });
    if (sentTo) await q("UPDATE agent_actions SET approval_status='approved', executed_at=now(), result=jsonb_build_object('space_id', $2::text) WHERE id=$1", [id, sentTo]);
    // As a real proposal of the agent's own gets: the admin is asked to decide it.
    await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, admin]);
    return facts(id, admin);
  };
  assert.deepEqual((await send({ target: { user_id: asker }, resolved_space_id: dm, parent_id: null })).target, { kind: 'person', id: asker, name: 'Asha' },
    'their own conversation, also for someone who cannot open it');
  for (const named of [{ target: { user_id: asker } }, { user_id: asker }]) {
    assert.deepEqual((await send({ ...named, resolved_space_id: room.launch })).target, { kind: 'person', id: asker, name: 'Asha' }, 'the conversation is looked up when it is sent');
  }
  assert.deepEqual((await send({ target: { user_id: asker }, resolved_space_id: dm }, dm)).target, { kind: 'person', id: asker, name: 'Asha' });
  assert.deepEqual((await send({ target: { user_id: asker }, resolved_space_id: room.launch }, room.launch)).target, { kind: 'space', id: room.launch, name: 'beacon-2-launch' });
  assert.deepEqual((await send({ target: { user_id: admin }, resolved_space_id: dm }, dm)).target, { kind: 'space', id: '', name: null }, 'a conversation with somebody else');
  const message = randomUUID();
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'When?')`, [message, orgId, room.launch, asker]);
  assert.deepEqual((await send({ target: { thread_id: message }, resolved_space_id: room.other })).target, { kind: 'space', id: room.other, name: 'beacon-old' });
  assert.deepEqual((await send({ target: { user_id: asker } })).target, { kind: 'space', id: '', name: null }, 'it has no room and cannot be sent');
  const document = await action('document_send', { resolved_space_id: room.launch, parent_id: message, filename: 'plan.md' });
  assert.deepEqual((await facts(document)).target, { kind: 'thread', id: message, name: 'beacon-2-launch', room_name: 'beacon-2-launch', starts_with: 'When?' });
});

test('a place this reader cannot open has no id either', skip, async () => {
  const [drive, document, message, guest, hiddenComment] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Gia','human',false)`, [guest, `${guest}@example.test`]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'guest',true)`, [randomUUID(), orgId, guest]);
  await q(`INSERT INTO drives(id,org_id,name,kind,created_by) VALUES($1,$2,'Salaries','private',$3)`, [drive, orgId, asker]);
  await q(`INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'full')`, [randomUUID(), orgId, drive, asker]);
  await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,created_by)
    VALUES($1,$2,$3,'Pay review','{"type":"doc","content":[]}'::jsonb,'',$4)`, [document, orgId, drive, asker]);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Secret')`, [message, orgId, room.secret, asker]);
  const hidden: Array<[string, Record<string, unknown>]> = [
    ['post_message', { space_id: room.secret, content: 'Hi' }], ['post_thread_reply', { parent_message_id: message, content: 'Hi' }],
    ['create_document', { title: 'x', markdown: 'y', drive_id: drive }], ['create_document', { title: 'x', markdown: 'y', parent_document_id: document }],
    ['comment_on_document', { document_id: document, comment_id: hiddenComment }],
    ['create_task', { title: 'x', resolved_project_id: project.first }],
  ];
  for (const [name, params] of hidden) {
    const id = await action(name, params);
    if (name === 'comment_on_document') await waitingComment(id, hiddenComment, document);
    const shown = (await facts(id)).target;
    assert.ok(shown && shown.id && shown.name, `${name}: the person who asked is told`);
    for (const viewer of name === 'create_task' ? [guest] : [admin, guest]) {
      const { target } = await facts(id, viewer);
      assert.equal(target?.id || null, null, `${name}: no id`);
      assert.equal(target?.name ?? null, null, `${name}: no name`);
    }
  }
});

test('the message an action was asked in stands in the fields of a Deft action, and beside those of a connected tool', skip, async () => {
  const asked = randomUUID();
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Please send it')`, [asked, orgId, room.conversation, asker]);
  const own = { to: 'ap@example.test', source_message_id: asked, source_message_content: 'Its own words', source_message_space_id: 'S-1' };
  const tool = await action('mcp__books__send_invoice', own, { connection: connection.described, conversation: room.conversation, message: asked });
  const native = await action('create_task', { title: 'Send it', source_message_id: asked }, { conversation: room.conversation, message: asked });
  for (const path of ['/api/agent/actions/pending', `/api/agent/actions/pending-by-space?space_id=${room.conversation}`]) {
    const { json } = await request(path);
    const [toolRow, nativeRow] = [find(json, tool)!, find(json, native)!];
    assert.deepEqual(toolRow.params, own, `${path}: what the tool is sent`);
    assert.deepEqual([toolRow.source_message_content, toolRow.source_message_space_id], ['Please send it', room.conversation], path);
    const params = nativeRow.params as Record<string, unknown>;
    assert.deepEqual([params.source_message_content, params.source_message_space_id], ['Please send it', room.conversation], path);
  }
});

test('a comment is withheld from a reviewer who cannot open its document, and named to one who can', skip, async () => {
  const [drive, document] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO drives(id,org_id,name,kind,created_by) VALUES($1,$2,'Plans','private',$3)`, [drive, orgId, asker]);
  await q(`INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'full')`, [randomUUID(), orgId, drive, asker]);
  await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,created_by)
    VALUES($1,$2,$3,'Launch plan','{"type":"doc","content":[]}'::jsonb,'',$4)`, [document, orgId, drive, asker]);
  // The agent's own comment: an owner or admin reviews it.
  const [own, asked] = [randomUUID(), randomUUID()];
  const id = await action('comment_on_document', { document_id: document, comment_id: own }, { employee: helper, source: 'mcp', user: helperUser });
  await waitingComment(id, own, document);
  assert.equal((await facts(id, admin)).content_withheld, true);
  await q(`INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'view')`, [randomUUID(), orgId, drive, admin]);
  const opened = await facts(id, admin);
  assert.equal(opened.content_withheld, false);
  assert.deepEqual(opened.target, { kind: 'place', id: document, name: 'Launch plan' });
  // One a person asked for is theirs to decide. Until then its document is named to them alone, as its preview is.
  const theirs = await action('comment_on_document', { document_id: document, comment_id: asked }, { message: question, conversation: room.conversation });
  await waitingComment(theirs, asked, document);
  assert.deepEqual((await facts(theirs)).target, { kind: 'place', id: document, name: 'Launch plan' });
  assert.equal((await facts(theirs, admin)).target?.name ?? null, null);
  assert.equal((await facts(theirs, admin)).target?.id || null, null);
});

test('a deleted task or project is named to nobody', skip, async () => {
  const [gone, task] = [randomUUID(), randomUUID()];
  await q('INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,$3,$4,$5)', [gone, orgId, 'Old site', `G${s.slice(0, 5)}`.toUpperCase(), asker]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by) VALUES($1,$2,$3,1,'Old task',$4)`, [task, orgId, gone, asker]);
  const onTask = await action('add_task_comment', { task_id: task, comment: 'Ship it' }, { tier: 'quick' });
  const inProject = await action('create_task', { title: 'x', resolved_project_id: gone }, { tier: 'quick' });
  const [named, unnamed] = [{ kind: 'project', id: gone, name: 'Old site' }, { kind: 'project', id: '', name: null }];
  assert.deepEqual([(await facts(onTask)).target, (await facts(inProject)).target], [named, named]);
  await q('UPDATE tasks SET is_deleted=true WHERE id=$1', [task]);
  assert.deepEqual([(await facts(onTask)).target, (await facts(inProject)).target], [unnamed, named], 'the task is deleted');
  await q('UPDATE tasks SET is_deleted=false WHERE id=$1', [task]);
  await q('UPDATE projects SET is_deleted=true WHERE id=$1', [gone]);
  assert.deepEqual([(await facts(onTask)).target, (await facts(inProject)).target], [unnamed, unnamed], 'the project is deleted');
});

test('a finished post names the room it is in, also after the name moved to another', skip, async () => {
  const id = await action('post_message', { space_name: 'beacon-old', content: `By name ${s}` });
  await request(`/api/agent/actions/${id}/approve`, { method: 'POST' });
  await q(`UPDATE spaces SET name='beacon-older' WHERE id=$1`, [room.other]);
  const reused = randomUUID();
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'beacon-old','public',$3)`, [reused, orgId, asker]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), reused, asker]);
  try {
    assert.deepEqual((await facts(id)).target, { kind: 'space', id: room.other, name: 'beacon-older' });
  } finally {
    await q('DELETE FROM space_members WHERE space_id=$1', [reused]);
    await q('DELETE FROM spaces WHERE id=$1', [reused]);
    await q(`UPDATE spaces SET name='beacon-old' WHERE id=$1`, [room.other]);
  }
});

test('what a connected agent did on its own from a message shows its receipt in that room', skip, async () => {
  const ctx = { org_id: orgId, employee_id: helper, employee_slug: `helper-${s}`, trust_level: 'autonomous' as const };
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room.launch, helperUser]);
  const [asked, other] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$3,$4,$5,'Please track this'),($2,$3,$4,$5,'Thanks')`, [asked, other, orgId, room.launch, asker]);
  // The agent is handling the message somebody sent it.
  const delivery = randomUUID();
  await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,actor_user_id,idempotency_key)
    VALUES($1,$2,$3,'message.created','message',$4,$5,$6,$1)`, [delivery, orgId, helper, asked, room.launch, asker]);
  const handling = { ...ctx, channel_event_id: delivery };
  const made = await taskCreate({ caller_employee_slug: ctx.employee_slug, title: `From chat ${s}`, project_id: project.first, source_message_id: asked }, handling);
  assert.equal(made.isError ?? false, false, made.content[0]?.text);
  const said = await sendMessage({ caller_employee_slug: ctx.employee_slug, target: { space_id: room.launch }, content: `Done ${s}`, source_message_id: asked } as never, handling);
  assert.equal(said.isError ?? false, false, said.content[0]?.text);
  const alone = await sendMessage({ caller_employee_slug: ctx.employee_slug, target: { space_id: room.launch }, content: `Also ${s}` } as never, ctx);
  assert.equal(alone.isError ?? false, false, alone.content[0]?.text);
  const { json } = await request(`/api/agent/actions/settled-by-space?space_id=${room.launch}`);
  const listed = json as Array<{ action: string; message_id: string; target: unknown; receipt: { ran_without_approval: boolean; approved_by_name: string | null; can_undo: boolean } }>;
  assert.deepEqual(listed.map((row) => [row.action, row.message_id]).sort(), [['send_message', asked], ['task_create', asked]], 'one that cites no message is in no room');
  for (const row of listed) {
    assert.deepEqual([row.receipt.ran_without_approval, row.receipt.approved_by_name, row.receipt.can_undo], [true, null, false], row.action);
  }
  assert.deepEqual(listed.find((row) => row.action === 'send_message')!.target, { kind: 'space', id: room.launch, name: 'beacon-2-launch' });
  const { rows: receipts } = await q(`SELECT DISTINCT proposer, decision FROM action_receipts WHERE org_id=$1 AND action_name='send_message'`, [orgId]);
  assert.deepEqual(receipts, [{ proposer: 'employee', decision: 'auto_executed' }]);

  // A message it only cites is not what it is answering: what it did elsewhere stays out of that room.
  const [reader, dm] = [randomUUID(), randomUUID()];
  roles[reader] = 'member';
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Cy','human',false)`, [reader, `${reader}@example.test`]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), orgId, reader]);
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'DM','dm',$3)`, [dm, orgId, asker]);
  for (const [space, user] of [[room.launch, reader], [dm, asker], [dm, helperUser]]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
  const words = `Only for Asha ${s}`;
  const aside = await sendMessage({ caller_employee_slug: ctx.employee_slug, target: { space_id: dm }, content: words, source_message_id: asked } as never, ctx);
  assert.equal(aside.isError ?? false, false, aside.content[0]?.text);
  const { rows: kept } = await q(`SELECT message_id FROM agent_actions WHERE org_id=$1 AND action='send_message' AND params->>'content'=$2`, [orgId, words]);
  assert.deepEqual(kept, [{ message_id: null }]);
  for (const path of [`/api/agent/actions/settled-by-space?space_id=${room.launch}`, '/api/agent/actions', '/api/agent/actions/recent', '/api/dashboard/agent-activity']) {
    assert.equal((await request(path, {}, reader)).body.includes(words), false, path);
  }
  assert.ok((await request(`/api/agent/actions/settled-by-space?space_id=${room.launch}`, {}, reader)).body.includes(`Done ${s}`), 'the answer to the message is still there');
});

test('a list hands on who reads the content; an action it did not ask about, or that changed since, names no target', skip, async () => {
  const id = await action('post_message', { space_id: room.launch, content: 'Hello' }, { conversation: room.launch, tier: 'quick' });
  const viewer = { id: asker, org_id: orgId, role: 'member' };
  const answers = await db.transaction((tx) => readActionContentAnswers(tx, viewer, [id]), ONE_SNAPSHOT);
  const named = async (handed?: typeof answers) => (await approvalReviewFacts(viewer, [id], handed)).get(id)!.target;
  const target = { kind: 'space', id: room.launch, name: 'beacon-2-launch' };
  assert.deepEqual([await named(), await named(answers)], [target, target]);
  assert.equal(await named(new Map()), null, 'not asked about');
  assert.equal(await named(new Map([[id, { ...answers.get(id)!, visible: false }]])), null, 'not theirs to read');
  await q(`UPDATE agent_actions SET params = params || '{"content":"Hello again"}' WHERE id=$1`, [id]);
  assert.deepEqual([await named(), await named(answers)], [target, null], 'changed since');
});

test('an app record from an unproven source is nobody’s by name, also on its signed receipt', skip, async () => {
  const id = await action('module_record_create', { module_id: 'com.example.none', collection_key: 'c', data: {} }, { source: 'something_else', tier: 'quick' });
  assert.equal((await facts(id)).proposer, 'unknown');
  await request(`/api/agent/actions/${id}/reject`, { method: 'POST', body: '{}' });
  const { rows } = await q('SELECT proposer FROM action_receipts WHERE action_id=$1', [id]);
  assert.deepEqual(rows, [{ proposer: 'unknown' }]);
});

test('an app record that waited is never signed as a person’s without their marker', skip, async () => {
  const signed = async (id: string) => (await q('SELECT proposer FROM action_receipts WHERE action_id=$1', [id])).rows.map((row) => row.proposer);
  for (const [name, source, proposer] of [
    ['module_record_create', 'mcp', 'unknown'], ['module_record_create', 'mcp_api', 'unknown'], ['module_record_create', 'trigger', 'unknown'],
    ['module_record_bulk_create', 'mcp', 'unknown'], ['module_record_bulk_create', 'mcp_api', 'unknown'], ['module_record_bulk_create', 'native', 'defty'],
  ] as const) {
    const id = await action(name, { module_id: 'com.example.none', collection_key: 'c', rows: [{ data: {} }], data: {} }, { source, tier: 'quick' });
    assert.equal((await facts(id)).proposer, proposer, `${name}, ${source}: the card`);
    await request(`/api/agent/actions/${id}/reject`, { method: 'POST', body: '{}' });
    assert.deepEqual(await signed(id), [proposer], `${name}, ${source}: rejected`);
  }
  // An approval cut off part way is signed by the recovery, from the row alone.
  const { finalizeApprovalOutcome } = await import('../src/lib/agent-action-execution-lease.js');
  for (const source of ['mcp', 'mcp_api', 'trigger']) {
    const id = await action('create_task', { title: 'Left part way' }, { source, tier: 'quick' });
    await q(`UPDATE agent_actions SET approval_status='approved', approved_by_user_id=$2, executed_at=now(), error='It stopped' WHERE id=$1`, [id, admin]);
    assert.equal(await finalizeApprovalOutcome({ actionId: id, orgId, receipt: 'legacy' }), true);
    assert.deepEqual(await signed(id), ['unknown'], `${source}: recovered`);
  }
});

test('a connected tool is read by what its connection says of it', skip, async () => {
  const level = async (name: string, connectionId: string | null, tier = 'full') => facts(await action(name, {}, { tier, connection: connectionId }));
  for (const tier of ['quick', 'full']) {
    assert.deepEqual(await level('mcp__books__send_invoice', connection.described, tier),
      { review_level: 'open', connected_tool: true, content_withheld: false, target: null, proposer: 'defty', requested_by_name: 'Asha', requested_by_viewer: true });
  }
  assert.equal((await level('mcp__books__void_invoice', connection.described)).review_level, 'confirm');
  assert.equal((await level('mcp__books__gone', connection.described)).review_level, 'confirm');
  assert.equal((await level('mcp__books__send_invoice', connection.bare)).review_level, 'confirm');
  assert.equal((await level('mcp__books__send_invoice', null)).review_level, 'confirm');
  // Switched off since: still on the kept list, but no agent has it any more.
  await q('INSERT INTO mcp_tool_overrides(id,org_id,mcp_connection_id,tool_name,is_disabled) VALUES($1,$2,$3,$4,true)',
    [randomUUID(), orgId, connection.described, 'send_invoice']);
  assert.equal((await level('mcp__books__send_invoice', connection.described)).review_level, 'confirm');
  await q('DELETE FROM mcp_tool_overrides WHERE org_id=$1 AND mcp_connection_id=$2', [orgId, connection.described]);
  // The live list said it deletes when it was held; the kept list is older.
  const held = await action('mcp__books__send_invoice', {}, { connection: connection.described });
  await q('UPDATE agent_actions SET before_state=$2::jsonb WHERE id=$1', [held, JSON.stringify(HELD_AS_DESTRUCTIVE)]);
  assert.equal((await facts(held)).review_level, 'confirm');
  // The same from chat, where the reply is stored with what it proposes.
  const proposed = await persistAgentReplyWithActions({
    orgId, spaceId: room.conversation, userId: asker, agentUserId: defty, content: 'I can send these.', metadata: {},
    pendingActions: [true, false].map((held_as_destructive) => ({
      action: 'mcp__books__send_invoice', params: { to: held_as_destructive ? 'a' : 'b' }, approval_tier: 'full' as const, tool_use_id: null,
      agent_employee_id: helper, mcp_connection_id: connection.described, held_as_destructive,
    })),
  });
  const levels = await Promise.all(proposed.actions.map(async (row) => [(row.params as { to: string }).to, (await facts(row.id)).review_level]));
  assert.deepEqual(levels.sort(), [['a', 'confirm'], ['b', 'open']]);
});

test('who proposed it: Defty for its own drafts, and nobody by name without proof', skip, async () => {
  const who = async (name: string, source: string) => (await facts(await action(name, { document_id: randomUUID(), title: 'x' }, { source }))).proposer;
  assert.equal(await who('create_task', 'mention'), 'defty');
  assert.equal(await who('post_message', 'action_compiler'), 'defty');
  assert.equal(await who('edit_document', 'document_edit_exception'), 'defty');
  assert.equal(await who('create_task', 'mcp_api'), 'unknown');
});

test('a draft is withheld from a reviewer who did not ask for it', skip, async () => {
  const id = await action('create_document', { title: `Pay review ${s}`, markdown: draftText });
  assert.equal((await facts(id)).content_withheld, false);
  assert.equal((await facts(id)).target?.name, 'My drive');
  // The asker leaves: the admin is the one left to decide.
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, asker]);
  try {
    assert.equal((await facts(id, admin)).content_withheld, true);
    for (const path of ['/api/agent/actions', '/api/agent/actions/pending', '/api/inbox', '/api/dashboard/agent-activity']) {
      const { json, body } = await request(path, {}, admin);
      assert.equal(body.includes(draftText) || body.includes(`Pay review ${s}`), false, `${path} keeps the draft's text`);
      const found = find(json, id);
      if (found) assert.equal(found.content_withheld, true, path);
    }
  } finally {
    await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, asker]);
  }
});

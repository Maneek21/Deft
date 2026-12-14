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
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { taskCreate } from '../src/lib/mcp-tools/writes.js';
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
const FACTS = ['review_level', 'connected_tool', 'content_withheld', 'target', 'proposer'] as const;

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
  for (const entry of Object.values(object)) { const found = find(entry, id); if (found) return found; }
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
    target: { kind: 'space', id: room.launch, name: 'beacon-2-launch' }, proposer: 'defty',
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

test('a reply names the room of the message it answers, and the thread it lands in', skip, async () => {
  const [first, reply] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id) VALUES($1,$3,$4,$5,'When do we launch?',NULL),($2,$3,$4,$5,'Thursday?',$1)`,
    [first, reply, orgId, room.launch, asker]);
  const thread = { kind: 'thread', id: first, name: 'beacon-2-launch', room_name: 'beacon-2-launch' };
  assert.deepEqual((await facts(await action('post_thread_reply', { parent_message_id: reply, content: 'Yes.' }))).target, thread);
  assert.deepEqual((await facts(await action('post_thread_reply', { parent_message_id: randomUUID(), content: 'Yes.' }))).target,
    { kind: 'thread', id: '', name: null, room_name: null }, 'a message nobody can find');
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

test("a connected agent's task names its default project, and lands there after the default changes", skip, async () => {
  const title = `Order the badges ${s}`;
  const queued = await taskCreate({ caller_employee_slug: `helper-${s}`, title },
    { org_id: orgId, employee_id: helper, employee_slug: `helper-${s}`, trust_level: 'conservative' });
  assert.equal(queued.isError ?? false, false, queued.content[0]?.text);
  const { rows: [row] } = await q(`SELECT id, params FROM agent_actions WHERE org_id=$1 AND action='task_create'`, [orgId]);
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

test('a connected tool is read by what its connection says of it', skip, async () => {
  const level = async (name: string, connectionId: string | null, tier = 'full') => facts(await action(name, {}, { tier, connection: connectionId }));
  for (const tier of ['quick', 'full']) {
    assert.deepEqual(await level('mcp__books__send_invoice', connection.described, tier),
      { review_level: 'open', connected_tool: true, content_withheld: false, target: null, proposer: 'defty' });
  }
  assert.equal((await level('mcp__books__void_invoice', connection.described)).review_level, 'confirm');
  assert.equal((await level('mcp__books__gone', connection.described)).review_level, 'confirm');
  assert.equal((await level('mcp__books__send_invoice', connection.bare)).review_level, 'confirm');
  assert.equal((await level('mcp__books__send_invoice', null)).review_level, 'confirm');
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

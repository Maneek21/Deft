/**
 * A pending approval gets its Needs-you item right after it is saved
 * (lib/speed-inbox-refresh.ts), not at the next count read. For real creation
 * paths, the items and reviewer assignments written at save are the ones the
 * Needs-you read would have created; nobody who cannot open an approval gets
 * anything; and a failed or rolled-back save changes nothing.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/speed-inbox-attention-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test, { after, before } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const run = randomUUID().replace(/-/g, '').slice(0, 10);
const orgId = `speed-org-${run}`;
const otherOrgId = `speed-other-org-${run}`;
const people = {
  owner: `speed-owner-${run}`,
  requester: `speed-requester-${run}`,
  bystander: `speed-bystander-${run}`,
  inactive: `speed-inactive-${run}`,
  guest: `speed-guest-${run}`,
  outsider: `speed-outsider-${run}`,
};
const roles: Record<keyof typeof people, string> = {
  owner: 'owner', requester: 'member', bystander: 'member', inactive: 'admin', guest: 'guest', outsider: 'owner',
};
/** None of these may review anything made here. */
const cannotReview = [people.bystander, people.inactive, people.guest, people.outsider];
const agentUserId = `speed-agent-${run}`;
const employeeId = `speed-employee-${run}`;
const slug = `speed-agent-${run}`;
const spaceId = `speed-space-${run}`;
const projectId = `speed-project-${run}`;
const prefix = `SP${run.slice(0, 5).toUpperCase()}`;
const apiToken = `spd${run}${randomUUID().replace(/-/g, '')}`;
let client: pg.Client | undefined;
let seeded = false;
let messageNumber = 0;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function message(authorId: string, content: string, space = spaceId): Promise<string> {
  const id = `speed-message-${run}-${messageNumber += 1}`;
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [id, orgId, space, authorId, content]);
  return id;
}

/**
 * Defty proposes a knowledge page for a private room only when it is a member
 * of that room, so the knowledge cases use a room of their own.
 */
const knowledgeSpaceId = `speed-knowledge-space-${run}`;
let knowledgeRoomMade: Promise<string> | undefined;
function knowledgeRoom(): Promise<string> {
  return knowledgeRoomMade ??= (async () => {
    const { ensureDeftyEmployee } = await import('../src/lib/ensure-defty-membership.js');
    const defty = await ensureDeftyEmployee(orgId);
    await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)",
      [knowledgeSpaceId, orgId, `speed-knowledge-${run}`, people.owner]);
    for (const user of [people.owner, people.requester, defty.userId]) {
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), knowledgeSpaceId, user]);
    }
    return knowledgeSpaceId;
  })();
}

const savedAs = async (actionId: string) => (await q(
  "SELECT action, params->>'page_id' AS page_id FROM agent_actions WHERE id=$1", [actionId],
)).rows[0];

function context(trust: ToolContext['trust_level'] = 'conservative'): ToolContext {
  return { org_id: orgId, employee_id: employeeId, employee_slug: slug, trust_level: trust, runtime_request_key: `speed-${randomUUID()}` };
}

function assertQueued(result: ToolResult) {
  assert.notEqual(result.isError, true, result.content[0]?.text);
}

const pendingIds = async (): Promise<string[]> => (await q(
  "SELECT id FROM agent_actions WHERE org_id=$1 AND approval_status='pending'", [orgId],
)).rows.map((row) => row.id);

/** The one approval `make` leaves pending. */
async function made(make: () => Promise<unknown>): Promise<string> {
  const before = new Set(await pendingIds());
  await make();
  const added = (await pendingIds()).filter((id) => !before.has(id));
  assert.equal(added.length, 1, 'the path saved one pending approval');
  return added[0]!;
}

/** Everything a reviewer of the action holds, in any organisation. */
async function raised(actionId: string) {
  return {
    items: (await q(`SELECT org_id,user_id,kind,lane,priority,state,dedupe_key,source_type,source_id,source_event_id,title,body,link,
        metadata,event_count,version,last_event_at
      FROM attention_items WHERE source_type='agent_action' AND source_id=$1 ORDER BY user_id`, [actionId])).rows,
    approvers: (await q('SELECT user_id,decision FROM agent_action_approvers WHERE action_id=$1 ORDER BY user_id', [actionId])).rows,
  };
}

async function forget(actionId: string) {
  await q(`DELETE FROM attention_events WHERE attention_item_id IN
    (SELECT id FROM attention_items WHERE source_type='agent_action' AND source_id=$1)`, [actionId]);
  await q("DELETE FROM attention_items WHERE source_type='agent_action' AND source_id=$1", [actionId]);
  await q('DELETE FROM agent_action_approvers WHERE action_id=$1', [actionId]);
}

/** What the Needs-you read does for every member of the organisation. */
async function readAll() {
  const { ensureAttentionBackfillForUser } = await import('../src/lib/attention.js');
  for (const name of Object.keys(people) as Array<keyof typeof people>) {
    if (name === 'outsider') continue;
    await ensureAttentionBackfillForUser({ orgId, userId: people[name], role: roles[name] });
  }
  await ensureAttentionBackfillForUser({ orgId: otherOrgId, userId: people.outsider, role: 'owner' });
}

/** Refuse new rows of this organisation in one table while `work` runs. */
async function refusingInserts(table: 'attention_items' | 'agent_actions', work: () => Promise<void>) {
  const constraint = `speed_refuse_${run}`;
  await q(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (org_id <> '${orgId}') NOT VALID`);
  try {
    await work();
  } finally {
    await q(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
  }
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3),($4,$5,$6)', [orgId, 'Speed inbox', orgId, otherOrgId, 'Speed inbox other', otherOrgId]);
  for (const [name, id] of Object.entries(people) as Array<[keyof typeof people, string]>) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, `Speed ${name} ${run}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), name === 'outsider' ? otherOrgId : orgId, id, roles[name], name !== 'inactive']);
  }
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Speed agent','agent',true)", [agentUserId, `${agentUserId}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, agentUserId]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [spaceId, orgId, `speed-${run}`, people.owner]);
  for (const user of [people.owner, people.requester, agentUserId]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, user]);
  }
  await q('INSERT INTO projects(id,org_id,name,prefix,lead_id,task_counter) VALUES($1,$2,$3,$4,$5,30)',
    [projectId, orgId, 'Speed launch', prefix, people.owner]);
  await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), projectId, spaceId]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,created_by)
    VALUES($1,$2,$3,21,'Pack the wholesale crate','todo','p2',$4)`, [`speed-task-${run}`, orgId, projectId, people.requester]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,project_ids,trust_level,max_daily_actions,created_by,is_active,is_byoa)
    VALUES($1,$2,$3,'Speed agent',$4,'project_manager','test',ARRAY[]::text[],'conservative',500,$5,true,true)`,
  [employeeId, orgId, agentUserId, slug, people.owner]);
  await q(`INSERT INTO api_keys(id,org_id,agent_employee_id,name,key_hash,key_prefix,permissions,created_by)
    VALUES($1,$2,$3,'Speed key',$4,$5,ARRAY['write']::text[],$6)`,
  [randomUUID(), orgId, employeeId, await bcrypt.hash(apiToken, 4), apiToken.slice(0, 12), people.owner]);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    const orgs = [orgId, otherOrgId];
    const drop = async (text: string, values: unknown[]) => {
      try { await q(text, values); } catch (error) { console.warn(`[speed-inbox] cleanup: ${(error as Error).message}`); }
    };
    await drop('DELETE FROM project_spaces WHERE project_id=$1', [projectId]);
    await drop('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=ANY($1::text[]))', [orgs]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers',
      'agent_actions', 'work_intents', 'audit_log', 'notifications', 'wiki_pages', 'task_activity', 'tasks', 'attachment_derivatives',
      'message_attachments', 'files', 'messages', 'api_keys', 'agent_employees', 'projects', 'spaces', 'org_members']) {
      await drop(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [orgs]);
    }
    await drop('DELETE FROM orgs WHERE id=ANY($1::text[])', [orgs]);
    await drop('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(people), agentUserId]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const paths: Array<[string, () => Promise<string>]> = [
  ['an agent task proposal', async () => {
    const { taskCreate } = await import('../src/lib/mcp-tools/writes.js');
    return made(async () => assertQueued(await taskCreate(
      { caller_employee_slug: slug, title: 'Speed: order the labels', project_id: projectId }, context())));
  }],
  ['an agent knowledge page proposal', async () => {
    const { wikiCreate } = await import('../src/lib/mcp-tools/wiki-create.js');
    return made(async () => assertQueued(await wikiCreate(
      { caller_employee_slug: slug, title: `Speed packing rule ${run}`, content: 'Pack cold goods last.', scope: 'org', type: 'concept' }, context())));
  }],
  ['an agent memory promotion', async () => {
    const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
    const pageSlug = `speed-memory-${run}`;
    await q(`INSERT INTO wiki_pages(id,org_id,user_id,agent_employee_id,title,slug,content,type,scope)
      VALUES($1,$2,$3,$4,'Speed memory',$5,'Buyer prefers mornings.','concept','user')`,
    [randomUUID(), orgId, agentUserId, employeeId, pageSlug]);
    return made(async () => assertQueued(await memoryUpdate(
      { caller_employee_slug: slug, slug: pageSlug, patch: { scope: 'org' } }, context())));
  }],
  ['a proposal through the API key route', async () => {
    const { mcpServerRoutes } = await import('../src/routes/mcp-server.js');
    const app = new Hono();
    app.route('/api/mcp', mcpServerRoutes);
    return made(async () => {
      const response = await app.request('/api/mcp/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
        body: JSON.stringify({ tool: 'deft_create_task', params: { title: 'Speed: call the courier', project_id: projectId } }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json() as { status: string }).status, 'pending_approval');
    });
  }],
  ['a document to send', async () => {
    const { documentSend } = await import('../src/lib/mcp-tools/document-send.js');
    const source = await message(people.owner, 'Write and share the launch report');
    return made(async () => assertQueued(await documentSend({
      caller_employee_slug: slug, source_message_id: source, filename: 'speed-report.md', mime_type: 'text/markdown',
      content: '# Report\n\nAll clear.\n', caption: 'Report ready', idempotency_key: `speed-report-${run}`,
    }, context('autonomous'))));
  }],
  ['a plan import', async () => {
    const { workspacePlanImport } = await import('../src/lib/mcp-tools/workspace-plan-import.js');
    const source = await message(people.owner, 'Import this spreadsheet into projects and tasks');
    const csv = 'Project,Project Prefix,Task,Priority\nSpeed Import,SPIM,Prepare the checklist,p2';
    const fileId = randomUUID();
    await q(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,detected_mime_type,size_bytes,storage_key,attachment_kind,
        processing_status,content_sha256,processed_at)
      VALUES($1,$2,$3,'plan.csv','text/csv','text/csv',$4,$5,'spreadsheet','ready',$6,now())`,
    [fileId, orgId, people.owner, Buffer.byteLength(csv), `${fileId}-plan.csv`, `sha256:${'c'.repeat(64)}`]);
    await q('INSERT INTO message_attachments(org_id,message_id,file_id,position) VALUES($1,$2,$3,0)', [orgId, source, fileId]);
    await q(`INSERT INTO attachment_derivatives(org_id,file_id,kind,mime_type,content,size_bytes)
      VALUES($1,$2,'text','text/plain',$3,$4)`, [orgId, fileId, csv, Buffer.byteLength(csv)]);
    return made(async () => assertQueued(await workspacePlanImport(
      { caller_employee_slug: slug, message_id: source, attachment_id: fileId }, context('autonomous'))));
  }],
  ['a task captured from chat', async () => {
    const { queueDeftyCreateTaskCapture } = await import('../src/lib/defty-capture.js');
    const content = 'We need to draft the supplier checklist for the autumn order.';
    const messageId = await message(people.requester, content);
    return made(async () => assert.equal((await queueDeftyCreateTaskCapture({
      orgId, sourceUserId: people.requester, spaceId, messageId, content, captureKind: 'task_candidate', extraction: 'deterministic',
    })).queued, true));
  }],
  ['a task update captured from chat', async () => {
    const { queueDeftyCreateTaskCapture } = await import('../src/lib/defty-capture.js');
    const content = `${prefix}-21 is in progress now.`;
    const messageId = await message(people.requester, content);
    return made(async () => assert.equal((await queueDeftyCreateTaskCapture({
      orgId, sourceUserId: people.requester, spaceId, messageId, content, captureKind: 'task_candidate', extraction: 'deterministic',
    })).queued, true));
  }],
  ['a knowledge page captured from chat', async () => {
    const { queueDeftyKnowledgeCapture } = await import('../src/lib/defty-capture.js');
    const content = 'Decision: the tasting moves to the north room.';
    const room = await knowledgeRoom();
    const messageId = await message(people.requester, content, room);
    const actionId = await made(async () => {
      const result = await queueDeftyKnowledgeCapture({
        orgId, sourceUserId: people.requester, spaceId: room, messageId, title: `Tasting room ${run}`, content,
        wikiType: 'decision', captureKind: 'decision_candidate', preferUpdate: false, autoApprove: false,
      });
      assert.deepEqual([result.queued, result.skippedReason], [true, undefined]);
    });
    assert.deepEqual(await savedAs(actionId), { action: 'wiki_create', page_id: null });
    return actionId;
  }],
  ['a knowledge page update captured from chat', async () => {
    const { queueDeftyKnowledgeCapture } = await import('../src/lib/defty-capture.js');
    const title = `Delivery schedule ${run}`;
    const room = await knowledgeRoom();
    const pageId = randomUUID();
    // A capture from a private room updates only that room's pages.
    await q(`INSERT INTO wiki_pages(id,org_id,user_id,title,slug,content,summary,type,scope,space_id)
      VALUES($1,$2,$3,$4,$5,'# Deliveries\n\nMondays.','Delivery days.','decision','space',$6)`,
    [pageId, orgId, people.requester, title, `speed-delivery-${run}`, room]);
    const content = 'Deliveries move to Fridays.';
    const messageId = await message(people.requester, content, room);
    const actionId = await made(async () => {
      const result = await queueDeftyKnowledgeCapture({
        orgId, sourceUserId: people.requester, spaceId: room, messageId, title, content,
        wikiType: 'decision', captureKind: 'decision_candidate', preferUpdate: true, autoApprove: false,
      });
      assert.deepEqual([result.queued, result.skippedReason], [true, undefined]);
    });
    assert.deepEqual(await savedAs(actionId), { action: 'wiki_update', page_id: pageId });
    return actionId;
  }],
  ['an agent request for approval', async () => {
    const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');
    return made(async () => assertQueued(await requestHumanApproval(
      { action: 'task_create', summary: 'Speed: book the hall', params: { title: 'Book the hall', project_id: projectId } }, context())));
  }],
  ['a retried capture', async () => {
    const { workIntentRoutes } = await import('../src/routes/work-intents.js');
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: people.requester, org_id: orgId, email: `${people.requester}@example.test`, role: 'member' } as never);
      await next();
    });
    app.route('/api/work-intents', workIntentRoutes);
    const source = await message(people.requester, 'Please book the van.');
    const [intentId, failedId] = [randomUUID(), randomUUID()];
    const params = { title: 'Book the van', project_id: projectId };
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source,message_id,error)
      VALUES($1,$2,$3,'task_create',$4,'quick','approved','defty_capture',$5,'Not made')`,
    [failedId, orgId, people.requester, JSON.stringify({ ...params, work_intent_id: intentId, source_message_id: source, source_space_id: spaceId, source_user_id: people.requester }), source]);
    await q(`INSERT INTO work_intents(id,org_id,space_id,source_message_id,source_user_id,kind,status,title,proposed_action,proposed_params,dedupe_key,converted_action_id)
      VALUES($1,$2,$3,$4,$5,'task_candidate','failed','Book the van','task_create',$6,$7,$8)`,
    [intentId, orgId, spaceId, source, people.requester, JSON.stringify(params), `speed-retry-${run}`, failedId]);
    return made(async () => {
      const response = await app.request(`/api/work-intents/${intentId}/retry`, { method: 'POST' });
      assert.equal(response.status, 200, await response.clone().text());
    });
  }],
];

for (const [name, path] of paths) {
  test(`raised at save is what the Needs-you read creates: ${name}`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const actionId = await path();
    const atSave = await raised(actionId);
    assert.ok(atSave.items.length > 0, 'an item exists before any count read');
    for (const item of atSave.items) {
      assert.equal(item.org_id, orgId);
      assert.equal(cannotReview.includes(item.user_id), false, 'nobody who cannot review it holds it');
      assert.equal(item.event_count, 1);
    }
    await readAll();
    assert.deepEqual(await raised(actionId), atSave, 'a later read changes nothing');
    await forget(actionId);
    await readAll();
    assert.deepEqual(await raised(actionId), { items: atSave.items, approvers: [] },
      'backfill recreates exactly the saved items without assigning reviewers');
    const [sent] = (await q('SELECT count(*)::int AS n FROM attention_deliveries WHERE org_id=ANY($1::text[])', [[orgId, otherOrgId]])).rows;
    assert.equal(sent.n, 0, 'no push is queued');
  });
}

/** A pending approval saved with nothing raised for it yet. */
async function savedAction(title: string): Promise<string> {
  const actionId = randomUUID();
  await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source)
    VALUES($1,$2,$3,'create_task',$4,'quick','pending','defty_capture')`,
  [actionId, orgId, people.requester, JSON.stringify({ title, source_user_id: people.requester, source_space_id: spaceId })]);
  return actionId;
}

const sourceEvents = async (actionId: string): Promise<string[]> => (await q(
  `SELECT user_id FROM attention_events WHERE source_event_id=$1 AND event_type='source_event' ORDER BY user_id`,
  [`approval-requested:${actionId}`],
)).rows.map((row) => row.user_id);

test('a raise racing the Needs-you read writes each item once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
  const { ensureAttentionBackfillForUser } = await import('../src/lib/attention.js');
  const read = () => ensureAttentionBackfillForUser({ orgId, userId: people.requester, role: 'member' });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const actionId = await savedAction(`Race ${attempt}`);
    await Promise.all([raiseApprovalAttention(orgId, actionId), read(), raiseApprovalAttention(orgId, actionId), read()]);
    const { items } = await raised(actionId);
    const recipients = items.map((item) => item.user_id);
    assert.ok(recipients.includes(people.requester));
    assert.equal(new Set(recipients).size, recipients.length, 'one item each');
    assert.deepEqual(recipients.filter((id) => cannotReview.includes(id)), []);
    assert.deepEqual(items.map((item) => [item.event_count, item.version]), items.map(() => [1, 1]), 'written once');
    assert.deepEqual(await sourceEvents(actionId), recipients, 'one event each');
  }
});

test('a raise that found nothing waits for the writer and then changes nothing; other actions do not wait', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
  const held = await savedAction('Held');
  const other = await savedAction('Other');
  // Stands for the first writer: it holds the action's lock while it writes an item its reviewer then snoozes.
  const writer = new pg.Client({ connectionString: url });
  await writer.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`approval-attention:${orgId}:${held}`]);
    let done = false;
    const late = raiseApprovalAttention(orgId, held).then(() => { done = true; });
    let waiting = 0;
    for (let tries = 0; tries < 200 && !waiting; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      waiting = (await q("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rows[0].n;
    }
    assert.ok(waiting > 0, 'the raise is waiting for the lock');
    await raiseApprovalAttention(orgId, other);
    assert.ok((await raised(other)).items.length > 0, 'another action is raised meanwhile');
    assert.equal(done, false);
    const itemId = randomUUID();
    await writer.query(`INSERT INTO attention_items(id,org_id,user_id,lane,kind,dedupe_key,source_type,source_id,source_event_id,title,state,snoozed_until,last_event_at)
      VALUES($1,$2,$3,'needs_you','approval',$4,'agent_action',$5,$6,'Review create task','snoozed',now() + interval '1 day',now())`,
    [itemId, orgId, people.requester, `approval:${held}`, held, `approval-requested:${held}`]);
    await writer.query(`INSERT INTO attention_events(id,org_id,attention_item_id,user_id,event_type,source_event_id)
      VALUES($1,$2,$3,$4,'source_event',$5)`, [randomUUID(), orgId, itemId, people.requester, `approval-requested:${held}`]);
    await writer.query('COMMIT');
    await late;
  } finally {
    await writer.end();
  }
  const { items } = await raised(held);
  assert.deepEqual(items.map((item) => [item.user_id, item.state, item.event_count, item.version]), [[people.requester, 'snoozed', 1, 1]]);
  assert.deepEqual(await sourceEvents(held), [people.requester]);
});

test('what a raise costs the write path', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const sent: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 20; i += 1) ids.push(await savedAction(`Cost ${i}`));
  const measure = async () => {
    const ms: number[] = [];
    const statements: string[][] = [];
    for (const id of ids) {
      sent.length = 0;
      const started = performance.now();
      await raiseApprovalAttention(orgId, id);
      ms.push(performance.now() - started);
      statements.push([...sent]);
    }
    ms.sort((a, b) => a - b);
    return { statements, p50: ms[9]!.toFixed(2), p95: ms[18]!.toFixed(2) };
  };
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this !== client) sent.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
    return original.apply(this, args);
  };
  try {
    const first = await measure();
    const again = await measure();
    // A writing raise locks in this order: the action's guard, its reviewers' accounts, the action row, then writes.
    for (const one of first.statements) {
      const at = [/pg_advisory_xact_lock/, /from "users".* for key share/i, /from "agent_actions".* for share/i, /insert into "attention_items"/i]
        .map((pattern) => {
          assert.ok(one.some((text) => pattern.test(text)), `sends ${pattern}`);
          return one.findIndex((text) => pattern.test(text));
        });
      assert.deepEqual(at, [...at].sort((a, b) => a - b));
      assert.equal(one.filter((text) => /for key share/i.test(text)).length, 1, 'one account lock statement per write');
      assert.equal(one.filter((text) => /for share/i.test(text)).length, 1, 'one action lock statement per write');
    }
    for (const one of again.statements) {
      assert.equal(one.some((text) => /pg_advisory_xact_lock|^begin|for (key )?share/i.test(text)), false, 'nothing to write: no transaction, no lock');
    }
    t.diagnostic(`first raise: ${first.statements[0]!.length} statements, ms p50 ${first.p50}, p95 ${first.p95}`);
    t.diagnostic(`nothing to write: ${again.statements[0]!.length} statements, ms p50 ${again.p50}, p95 ${again.p95}`);
  } finally {
    proto.query = original;
  }
});

test('a failed raise changes neither the saved approval nor the answer, and the next read recovers it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { taskCreate } = await import('../src/lib/mcp-tools/writes.js');
  const answer = async (title: string) => {
    let result: ToolResult | undefined;
    const actionId = await made(async () => {
      result = await taskCreate({ caller_employee_slug: slug, title, project_id: projectId }, context());
    });
    return { actionId, isError: result!.isError, text: result!.content[0]!.text!.replaceAll(actionId, 'ACTION') };
  };
  const usual = await answer('Speed: usual answer');
  let failed: Awaited<ReturnType<typeof answer>> | undefined;
  await refusingInserts('attention_items', async () => { failed = await answer('Speed: refused item'); });
  assert.equal(failed!.isError, usual.isError);
  assert.equal(failed!.text, usual.text);
  assert.deepEqual((await raised(failed!.actionId)).items, []);
  await readAll();
  assert.ok((await raised(failed!.actionId)).items.length > 0, 'the Needs-you read still creates it');
});

test('nothing is raised for a save that did not commit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
  const { queueDeftyCreateTaskCapture } = await import('../src/lib/defty-capture.js');
  const actionId = randomUUID();
  const writer = new pg.Client({ connectionString: url });
  await writer.connect();
  try {
    await writer.query('BEGIN');
    await writer.query(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source)
      VALUES($1,$2,$3,'create_task','{"title":"Held"}','quick','pending','defty_capture')`, [actionId, orgId, people.requester]);
    await raiseApprovalAttention(orgId, actionId);
    assert.deepEqual(await raised(actionId), { items: [], approvers: [] });
    await writer.query('ROLLBACK');
  } finally {
    await writer.end();
  }
  await raiseApprovalAttention(orgId, actionId);
  assert.deepEqual(await raised(actionId), { items: [], approvers: [] });

  const content = 'We need to renew the stall permit before spring.';
  const messageId = await message(people.requester, content);
  const count = async () => (await q('SELECT count(*)::int AS n FROM attention_items WHERE org_id=$1', [orgId])).rows[0].n;
  const before = await count();
  await refusingInserts('agent_actions', async () => {
    await assert.rejects(queueDeftyCreateTaskCapture({
      orgId, sourceUserId: people.requester, spaceId, messageId, content, captureKind: 'task_candidate', extraction: 'deterministic',
    }));
  });
  assert.equal(await count(), before);
  const [left] = (await q('SELECT count(*)::int AS n FROM work_intents WHERE source_message_id=$1', [messageId])).rows;
  assert.equal(left.n, 0, 'the capture rolled back whole');
});

/**
 * Holds the app's next statement that matches `pattern` and names `id`, before it is sent, until released: the
 * statements before it have run, in an open transaction if there is one.
 */
function holdStatement(pattern: RegExp, id: string, others: pg.Client[] = []) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  let release!: () => void;
  let reached!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  let held = false;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const config = typeof args[0] === 'string' ? { text: args[0], values: args[1] } : args[0] as { text?: string; values?: unknown };
    const values = JSON.stringify(config.values ?? args[1] ?? []);
    if (held || this === client || others.includes(this) || !pattern.test(config.text ?? '') || !values.includes(id)) {
      return original.apply(this, args);
    }
    held = true;
    reached();
    return until.then(() => original.apply(this, args));
  };
  return { arrived, release, restore: () => { release(); proto.query = original; } };
}

/** `arrived`, failing instead of hanging if `work` ends without sending the awaited statement. */
const reach = (arrived: Promise<void>, work: Promise<unknown>) => Promise.race([
  arrived, work.then(() => { throw new Error('finished without sending the held statement'); }),
]);

/** Another connection finds the row already locked, in a way that conflicts with `strength`. */
async function assertRowHeld(probe: pg.Client, table: 'agent_actions' | 'users', id: string, strength: 'NO KEY UPDATE' | 'UPDATE') {
  await assert.rejects(probe.query(`SELECT id FROM ${table} WHERE id=$1 FOR ${strength} NOWAIT`, [id]), { code: '55P03' });
}

/** The requester rejects through the route the card uses. */
async function reject(actionId: string): Promise<void> {
  const { agentRoutes } = await import('../src/routes/agent.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: people.requester, org_id: orgId, email: `${people.requester}@example.test`, role: 'member' } as never);
    await next();
  });
  app.route('/api/agent', agentRoutes);
  const response = await app.request(`/api/agent/actions/${actionId}/reject`, { method: 'POST' });
  assert.equal(response.status, 200, await response.clone().text());
}

const status = async (actionId: string): Promise<string> => (await q(
  'SELECT approval_status FROM agent_actions WHERE id=$1', [actionId],
)).rows[0].approval_status;

const openItems = async (actionId: string) => (await raised(actionId)).items.filter((item) => item.state !== 'resolved');

const deliveries = async (actionId: string): Promise<number> => (await q(
  `SELECT count(*)::int AS n FROM attention_deliveries d JOIN attention_items i ON i.id = d.attention_item_id
   WHERE i.source_type='agent_action' AND i.source_id=$1`, [actionId],
)).rows[0].n;

const raisers: Array<[string, (actionId: string) => Promise<unknown>]> = [
  ['a raise at save', async (actionId) => (await import('../src/lib/speed-inbox-refresh.js')).raiseApprovalAttention(orgId, actionId)],
  ['a Needs-you read', async () => (await import('../src/lib/attention.js'))
    .ensureAttentionBackfillForUser({ orgId, userId: people.requester, role: 'member' })],
];

for (const [name, raiseIt] of raisers) {
  test(`a rejection that wins leaves nothing behind: ${name}`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const actionId = await savedAction(`Rejected first, ${name}`);
    // The raise has seen the action pending with no event, and is about to write.
    const hold = holdStatement(/pg_advisory_xact_lock/, actionId);
    try {
      const raising = raiseIt(actionId);
      await reach(hold.arrived, raising);
      await reject(actionId);
      assert.equal(await status(actionId), 'rejected');
      hold.release();
      await raising;
    } finally {
      hold.restore();
    }
    assert.deepEqual((await raised(actionId)).items, [], 'no item');
    assert.deepEqual(await sourceEvents(actionId), [], 'no event');
    assert.equal(await deliveries(actionId), 0, 'no delivery');
  });

  test(`a rejection that arrives while the raise writes waits, then closes the item: ${name}`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const actionId = await savedAction(`Raised first, ${name}`);
    const probe = new pg.Client({ connectionString: url });
    await probe.connect();
    const hold = holdStatement(/insert into "attention_items"/i, actionId, [probe]);
    try {
      const raising = raiseIt(actionId);
      await reach(hold.arrived, raising);
      // Shared, not key-shared: the decision's update of the row has to wait.
      await assertRowHeld(probe, 'agent_actions', actionId, 'NO KEY UPDATE');
      const rejecting = reject(actionId);
      hold.release();
      await Promise.all([raising, rejecting]);
    } finally {
      hold.restore();
      await probe.end();
    }
    assert.equal(await status(actionId), 'rejected');
    assert.ok((await raised(actionId)).items.length > 0);
    assert.deepEqual(await openItems(actionId), [], 'no rejected action keeps an open item');
  });
}

/** What removing a member does to their pending action once their account row is held (closeLostRoomActionsInTx). */
async function cancelAsRemovalDoes(removal: pg.Client, actionId: string): Promise<void> {
  await removal.query('SELECT id FROM agent_actions WHERE id=$1 FOR UPDATE', [actionId]);
  await removal.query("UPDATE agent_actions SET approval_status='expired' WHERE id=$1 AND approval_status='pending'", [actionId]);
  await removal.query('COMMIT');
}
const lockAccount = 'SELECT id FROM users WHERE id=$1 FOR UPDATE';

test('a member removal that wins cancels the action and the raise writes nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const actionId = await savedAction('Removal first');
  const removal = new pg.Client({ connectionString: url });
  await removal.connect();
  // The raise has seen the action pending; the removal then holds the account before the raise asks for it.
  const hold = holdStatement(/from "users".* for key share/i, people.requester, [removal]);
  try {
    const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
    const raising = raiseApprovalAttention(orgId, actionId);
    await reach(hold.arrived, raising);
    await removal.query('BEGIN');
    await removal.query(lockAccount, [people.requester]);
    hold.release();
    await cancelAsRemovalDoes(removal, actionId);
    await raising;
  } finally {
    hold.restore();
    await removal.end();
  }
  assert.equal(await status(actionId), 'expired');
  assert.deepEqual((await raised(actionId)).items, []);
  assert.deepEqual(await sourceEvents(actionId), []);
  assert.equal(await deliveries(actionId), 0);
});

test('a member removal that arrives while the raise writes waits for it; neither deadlocks', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const actionId = await savedAction('Removal second');
  const removal = new pg.Client({ connectionString: url });
  const probe = new pg.Client({ connectionString: url });
  await removal.connect();
  await probe.connect();
  const hold = holdStatement(/insert into "attention_items"/i, actionId, [removal, probe]);
  try {
    const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
    const raising = raiseApprovalAttention(orgId, actionId);
    await reach(hold.arrived, raising);
    await assertRowHeld(probe, 'users', people.requester, 'UPDATE');
    await removal.query('BEGIN');
    const cancelled = removal.query(lockAccount, [people.requester]).then(() => cancelAsRemovalDoes(removal, actionId));
    hold.release();
    await Promise.all([raising, cancelled]);
  } finally {
    hold.restore();
    await removal.end();
    await probe.end();
  }
  assert.equal(await status(actionId), 'expired');
  // The raise won, so its item is there; closing it is the removal's own step after its commit, as for a decision.
  assert.equal((await raised(actionId)).items.length, 1);
  const { resolveAttentionBySource } = await import('../src/lib/attention.js');
  await resolveAttentionBySource({ orgId, sourceType: 'agent_action', sourceId: actionId, resolution: 'expired' });
  assert.deepEqual(await openItems(actionId), []);
});

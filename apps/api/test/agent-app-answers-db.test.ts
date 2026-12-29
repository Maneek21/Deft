/**
 * What an AI agent hears when it works in the apps: filters, totals, pages, order, refusals and closed apps
 * (lib/module-service.ts), how a proposal ended (lib/mcp-tools/modules.ts), and the log of a person's own keys
 * (lib/mcp-tools/human/domains/triage.ts). What the person who reviews its change is told is in
 * approval-record-facts-db.test.ts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DeftModuleManifest, ModuleRecordQueryRequest } from '@deft/shared/modules';
import { closeDb } from '../src/lib/db.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { NO_RECORD_CHANGES } from '../src/lib/agent-document-access.js';
import { approveAction, rejectAction } from '../src/lib/agent-approval-resolver.js';
import { maintainAttentionSystem } from '../src/lib/attention-maintenance.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { terminalizePendingModuleActions } from '../src/lib/module-action-terminalization.js';
import { humanActivityQuery, humanApprovalGet } from '../src/lib/mcp-tools/human.js';
import { MODULE_MCP_READ_TOOLS, MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { MODULE_OPERATION_DESCRIPTIONS } from '../src/lib/module-tool-descriptions.js';
import { createModuleRecord, employeeModuleActor, humanModuleActor, installModuleFromManifest, queryModuleRecords, updateModuleInstallation, updateModuleRecord } from '../src/lib/module-service.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropAppRecords } from './fixtures/app-records.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';

const options = { skip: !safeTestDatabaseUrl() };
const STAGES = Array.from({ length: 14 }, (_, index) => `stage_${index + 1}`);
const MANIFEST = {
  schema_version: '1', id: 'workspace.hiring', slug: 'hiring', version: '1.0.0', name: 'Hiring',
  collections: [{
    key: 'candidates', name: 'Candidates', singular_name: 'Candidate',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'note', label: 'Note', type: 'text', required: false },
      { key: 'next_on', label: 'Next step', type: 'date', required: false },
      { key: 'stage', label: 'Stage', type: 'single_select', required: false, options: STAGES.map((value) => ({ value, label: value })) },
      { key: 'owner', label: 'Owner', type: 'member', required: false },
      { key: 'panel', label: 'Panel', type: 'member', required: false, multiple: true },
      { key: 'role', label: 'Role', type: 'relation', target_collection: 'roles', required: false },
    ],
    search: { title_field: 'name', subtitle_fields: [], fields: ['name'] },
  }, {
    key: 'roles', name: 'Roles', singular_name: 'Role',
    fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
    search: { title_field: 'name', subtitle_fields: [], fields: ['name'] },
  }],
} as unknown as DeftModuleManifest;

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: ReturnType<typeof humanModuleActor>;
let ownerId = '', priya = '', former = '', digest = '', roleId = '';
let agent: { id: string; userId: string; name: string };
const ids: Record<string, string> = {};

const said = (result: ToolResult) => result.content[0]!.text;
const parsed = (result: ToolResult) => JSON.parse(said(result)) as Record<string, any>;
const context = (extra: Partial<ToolContext> = {}): ToolContext => ({
  org_id: ws.orgId, employee_id: agent.id, employee_slug: `${agent.name.toLowerCase()}-${agent.id}`, trust_level: 'conservative', ...extra,
});
const read = (tool: string, args: Record<string, unknown> = {}) => MODULE_MCP_READ_TOOLS[tool]!(args, context());
const write = (tool: string, args: Record<string, unknown>, extra: Partial<ToolContext> = {}) => MODULE_MCP_WRITE_TOOLS[tool]!(args, context(extra));
const query = (args: Partial<ModuleRecordQueryRequest> = {}) => read('module_record_query', { module_id: MANIFEST.id, collection_key: 'candidates', ...args });
const names = (result: ToolResult) => (assert.ok(!result.isError, said(result)), parsed(result).items as Array<{ data: { name: string } }>).map((item) => item.data.name);

async function record(collection: string, data: Record<string, unknown>, relations: Record<string, string[]> = {}) {
  return (await createModuleRecord(owner, {
    module_id: MANIFEST.id, collection_key: collection, data: data as never, relations, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  })).mutation.record_id;
}

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Hiring answers');
  ownerId = await ws.person('Olive Owner', 'owner');
  priya = await ws.person('Priya Nair');
  former = await ws.person('Fay Former');
  agent = await ws.agent('Otto', ownerId);
  await agentMayChangeRecords(ws.orgId, agent.id);
  await ws.run(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${agent.id}`);
  owner = humanModuleActor({ orgId: ws.orgId, userId: ownerId, role: 'owner', source: 'rest' });
  digest = (await installModuleFromManifest(owner, MANIFEST, { source: 'sideloaded' })).manifest_digest;
  await updateModuleInstallation(owner, 'hiring', { agent_access: 'write' });
  roleId = await record('roles', { name: 'Designer' });
  ids.ana = await record('candidates', { name: 'Ana', owner: priya, next_on: '2026-12-30', stage: 'stage_1', note: 'b' }, { role: [roleId] });
  ids.ben = await record('candidates', { name: 'Ben', owner: former, next_on: '2026-12-10', stage: 'stage_2', note: '' });
  ids.cleo = await record('candidates', { name: 'Cleo', panel: [priya], stage: 'stage_1', note: 'a' });
  ids.dan = await record('candidates', { name: 'Dan', next_on: '2026-12-20' });
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${former}`);
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM cross_references WHERE org_id = ${ws.orgId}`);
    await dropAppRecords(ws);
    await ws.drop();
  }
  await closeDb();
});

test('a person filter with a name is refused, not answered with "none"', options, async () => {
  for (const [filter, name] of [
    [{ field: 'owner', operator: 'eq', value: 'Priya' }, 'Priya'],
    [{ field: 'owner', operator: 'neq', value: 'Priya Nair' }, 'Priya Nair'],
    [{ field: 'owner', operator: 'in', value: [priya, 'Priya'] }, 'Priya'],
    [{ field: 'panel', operator: 'contains', value: 'Priya' }, 'Priya'],
    [{ field: 'panel', operator: 'eq', value: ['Priya'] }, 'Priya'],
  ] as const) {
    const answer = await query({ filters: [filter] as never });
    assert.equal(answer.isError, true, JSON.stringify(filter));
    assert.equal(parsed(answer).error, `${name} is not a member id; take it from member_list`);
  }
  // Somebody of another workspace is nobody here, in the same words.
  const stranger = randomUUID();
  assert.equal(parsed(await query({ filters: [{ field: 'owner', operator: 'eq', value: stranger }] })).error, `${stranger} is not a member id; take it from member_list`);
  assert.deepEqual(names(await query({ filters: [{ field: 'owner', operator: 'eq', value: priya }] })), ['Ana']);
  assert.deepEqual(names(await query({ filters: [{ field: 'panel', operator: 'contains', value: priya }] })), ['Cleo']);
  assert.deepEqual(names(await query({ filters: [{ field: 'panel', operator: 'in', value: [priya, ownerId] }] })), ['Cleo'], 'a field that holds several people');
  assert.deepEqual(names(await query({ filters: [{ field: 'owner', operator: 'eq', value: former }] })), ['Ben'], 'records may name somebody who left');
  assert.deepEqual(names(await query({ filters: [{ field: 'owner', operator: 'in', value: [ownerId] }] })), [], 'a member with no record is a true "none"');
  // The page and saved lists stay as they are.
  const page = await queryModuleRecords(owner, { module_id: MANIFEST.id, collection_key: 'candidates', filters: [{ field: 'owner', operator: 'eq', value: 'Priya' }], limit: 25 });
  assert.deepEqual([page.records.length, 'total' in page], [0, false]);
});

test('total counts the records that fit, on any page, with a search and filters', options, async () => {
  const first = parsed(await query({ limit: 1 }));
  assert.deepEqual([first.total, first.items.length], [4, 1]);
  assert.equal(parsed(await query({ limit: 1, cursor: first.next_cursor })).total, 4);
  assert.equal(parsed(await query({ limit: 1, filters: [{ field: 'stage', operator: 'eq', value: 'stage_1' }] })).total, 2);
  assert.equal(parsed(await query({ limit: 1, search: 'Cleo', filters: [{ field: 'stage', operator: 'eq', value: 'stage_1' }] })).total, 1);
  assert.equal(parsed(await query({ filters: [{ field: 'stage', operator: 'eq', value: 'stage_9' }] })).total, 0);
  assert.match(MODULE_OPERATION_DESCRIPTIONS.module_record_query, /"how many", send limit 1 and read total/);
});

test('without an order, an edit between two pages loses no record and repeats none', options, async () => {
  const first = parsed(await query({ limit: 2 }));
  assert.deepEqual(first.items.map((item: any) => item.data.name), ['Dan', 'Cleo'], 'newest created first');
  await updateModuleRecord(owner, { record_id: ids.ana!, patch: { note: 'edited' }, unset_fields: [], relations: {}, expected_revision: 1, expected_manifest_digest: digest });
  const second = parsed(await query({ limit: 2, cursor: first.next_cursor }));
  assert.deepEqual(second.items.map((item: any) => item.data.name), ['Ben', 'Ana']);
  const page = await queryModuleRecords(owner, { module_id: MANIFEST.id, collection_key: 'candidates', filters: [], limit: 25 });
  assert.equal(page.records[0]!.data.name, 'Ana', 'the page of the app still begins with the last change');
});

test('empty values come last in both directions, on the page and for agents', options, async () => {
  for (const [field, asc, desc] of [
    ['next_on', ['Ben', 'Dan', 'Ana', 'Cleo'], ['Ana', 'Dan', 'Ben', 'Cleo']],
    // Ben's note is an empty text, Dan has none.
    ['note', ['Cleo', 'Ana'], ['Ana', 'Cleo']],
  ] as const) {
    for (const [direction, expected] of [['asc', asc], ['desc', desc]] as const) {
      const input = { module_id: MANIFEST.id, collection_key: 'candidates', filters: [], limit: 25, sort: { field, direction } };
      const page = (await queryModuleRecords(owner, input)).records.map((item) => item.data.name);
      assert.deepEqual(page.slice(0, expected.length), expected, `${field} ${direction}`);
      assert.deepEqual(names(await query({ sort: { field, direction } })), page, 'the same for an agent');
    }
  }
});

test('a refusal says what to send instead', options, async () => {
  const create = (data: Record<string, unknown>) => write('module_record_create', {
    module_id: MANIFEST.id, collection_key: 'candidates', data, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
  const allowed = STAGES.slice(0, 12).join(', ');
  const choice = said(await create({ name: 'Eve', stage: 'Stage 1' }));
  assert.ok(choice.includes(`${allowed} and 2 more`), choice);
  assert.ok(!choice.includes('stage_13'), '12 at most');
  assert.ok(said(await query({ filters: [{ field: 'stage', operator: 'eq', value: 'Stage 1' }] })).includes(allowed));
  assert.ok(said(await query({ filters: [{ field: 'stage', operator: 'in', value: ['Stage 1'] }] })).includes(allowed));
  const update = (patch: Record<string, unknown>) => write('module_record_update', {
    record_id: ids.dan, patch, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
  assert.match(said(await update({ stage: null })), /unset_fields/);
  assert.match(said(await create({ name: 'Eve', role: roleId })), /input relations/);
  for (const name of ['Priya', 'Priya Nair']) {
    assert.match(said(await create({ name: 'Eve', owner: name })), /member id from member_list/i, `new record: ${name}`);
    assert.match(said(await update({ owner: name })), /member id from member_list/i, `change: ${name}`);
  }
  assert.match(said(await query({ filters: [{ field: 'role', operator: 'eq', value: roleId }] })), /module_record_incoming/);
  // A person on the page is not told of an agent's tool.
  await assert.rejects(createModuleRecord(owner, {
    module_id: MANIFEST.id, collection_key: 'candidates', data: { name: 'Eve', owner: 'Priya' }, relations: {}, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  }), (error: Error) => /isn't in this workspace/.test(error.message) && !/member_list/.test(error.message));
  // Neither when the value cannot be an id at all.
  await assert.rejects(createModuleRecord(owner, {
    module_id: MANIFEST.id, collection_key: 'candidates', data: { name: 'Eve', owner: 'Priya Nair' }, relations: {}, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  }), (error: Error & { details?: unknown }) => {
    const told = JSON.stringify(error.details);
    return /Must be a member ID, not a name/.test(told) && !/member_list/.test(told);
  });
});

test('module_list gives the time zone of the workspace and the day it is there', options, async () => {
  for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    await ws.run(sql`UPDATE orgs SET timezone = ${zone} WHERE id = ${ws.orgId}`);
    const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    const dayBefore = day();
    const listed = parsed(await read('module_list'));
    assert.equal(listed.time_zone, zone);
    assert.ok([dayBefore, day()].includes(listed.today), `${listed.today} in ${zone}`);
  }
  await ws.run(sql`UPDATE orgs SET timezone = 'UTC' WHERE id = ${ws.orgId}`);
  assert.match(MODULE_OPERATION_DESCRIPTIONS.module_record_query, /member id from member_list with eq or in/);
  assert.match(MODULE_OPERATION_DESCRIPTIONS.module_record_query, /neq leaves out records where the field is empty/);
  assert.match(MODULE_OPERATION_DESCRIPTIONS.module_record_query, /Times are in UTC/);
});

/** All that is said of a proposal that ended: not what the person wrote, nor what stood in the way. */
const REJECTED = /^A person rejected this change\. Nothing was changed\. Propose it again only when they ask for it, with a new idempotency_key\.$/;
const EXPIRED = /^Nobody approved this change in time, or it no longer could be made\. Nothing was changed\. To propose it again, read the record first and use a new idempotency_key\.$/;

test('the same call with the same key hears that its proposal was rejected or expired, and makes no second card', options, async () => {
  const cards = async () => Number((await ws.run(sql`SELECT count(*) AS n FROM agent_actions WHERE org_id = ${ws.orgId}`)).rows[0]!.n);
  const archive = { record_id: ids.dan, expected_revision: 1, expected_manifest_digest: digest };
  for (const [tool, args, changed] of [
    ['module_record_create', { module_id: MANIFEST.id, collection_key: 'candidates', data: { name: 'Fred' }, expected_manifest_digest: digest },
      { module_id: MANIFEST.id, collection_key: 'candidates', data: { name: 'Frida' }, expected_manifest_digest: digest }],
    ['module_record_update', { ...archive, patch: { note: 'x' } }, { ...archive, patch: { note: 'y' } }],
    ['module_record_archive', archive, null],
  ] as const) {
    const key = randomUUID();
    const queued = parsed(await write(tool, { ...args, idempotency_key: key }));
    assert.equal(queued.status, 'queued_for_approval', tool);
    assert.match(queued.message, /same call with the same idempotency_key tells how it ended/);
    assert.equal(parsed(await write(tool, { ...args, idempotency_key: key })).approval_id, queued.approval_id, 'still the one card');
    assert.equal((await rejectAction(queued.approval_id, ownerId, 'We keep it as it is')).status, 'rejected');
    const count = await cards();
    // With a trust level that runs it at once, too: a person has already said no.
    for (const trust_level of ['conservative', 'autonomous'] as const) {
      const again = await write(tool, { ...args, idempotency_key: key }, { trust_level });
      assert.equal(again.isError, true, said(again));
      const answer = parsed(again);
      assert.deepEqual([answer.code, answer.status, answer.approval_id, 'reason' in answer], ['PROPOSAL_REJECTED', 'rejected', queued.approval_id, false], tool);
      assert.doesNotMatch(said(again), /We keep it/, 'what the person wrote stays where it was asked');
    }
    assert.equal(await cards(), count, `${tool}: no second card`);
    if (changed) {
      const other = parsed(await write(tool, { ...changed, idempotency_key: key }));
      assert.equal(other.status, 'queued_for_approval', 'other content is a new proposal');
      await rejectAction(other.approval_id, ownerId);
      const first = parsed(await write(tool, { ...args, idempotency_key: key }));
      assert.equal(first.approval_id, queued.approval_id, 'the first one is still known behind the second');
      assert.equal(parsed(await write(tool, { ...changed, idempotency_key: key })).approval_id, other.approval_id);
    }
    const fresh = parsed(await write(tool, { ...args, idempotency_key: randomUUID() }));
    assert.equal(fresh.status, 'queued_for_approval', 'a new key is a new proposal');
  }
  const batch = { module_id: MANIFEST.id, collection_key: 'candidates', rows: [{ data: { name: 'Gus' } }], expected_manifest_digest: digest, idempotency_key: randomUUID() };
  await rejectAction(parsed(await write('module_record_bulk_create', batch)).approval_id, ownerId, 'Too many');
  assert.match(said(await write('module_record_bulk_create', batch)), REJECTED);
  const key = randomUUID();
  const args = { ...archive, patch: { note: 'late' }, idempotency_key: key };
  const waiting = parsed(await write('module_record_update', args));
  await terminalizePendingModuleActions({ orgId: ws.orgId, reason: 'Nobody decided in time', attentionResolution: 'expired' });
  const ended = parsed(await write('module_record_update', args));
  assert.deepEqual([ended.code, ended.approval_id, 'reason' in ended], ['PROPOSAL_EXPIRED', waiting.approval_id, false]);
  assert.match(ended.error, EXPIRED);
});

const batchOf = (...people: string[]) => ({
  module_id: MANIFEST.id, collection_key: 'candidates', rows: people.map((name) => ({ data: { name } })), expected_manifest_digest: digest, idempotency_key: randomUUID(),
});
const bulk = (args: Record<string, unknown>) => write('module_record_bulk_create', args);
const queuedAs = (result: ToolResult): string => {
  assert.equal(parsed(result).status, 'queued_for_approval', said(result));
  return parsed(result).approval_id;
};
const bulkCards = async () => Number((await ws.run(sql`SELECT count(*) AS n FROM agent_actions WHERE org_id = ${ws.orgId} AND action = 'module_record_bulk_create'`)).rows[0]!.n);

test('a batch under a used key: its own end is told, other content is new unless something waits or was approved', options, async () => {
  const first = batchOf('Hal');
  const other = { ...first, rows: [{ data: { name: 'Ida' } }] };
  const conflict = /Idempotency key was already used for a different batch/;
  const one = queuedAs(await bulk(first));
  assert.match(said(await bulk(other)), conflict, 'the first one waits');
  await rejectAction(one, ownerId, 'Too many');
  const two = queuedAs(await bulk(other));
  assert.notEqual(two, one);
  assert.match(said(await bulk(first)), conflict, 'now the other one waits');
  await rejectAction(two, ownerId, 'Not Ida');
  const count = await bulkCards();
  assert.match(said(await bulk(first)), REJECTED, 'known behind the second');
  assert.match(said(await bulk(other)), REJECTED);
  assert.equal(await bulkCards(), count, 'no new card');
});

test('a partly failed batch whose retry was rejected answers rejected and makes no third card', options, async () => {
  const batch = batchOf('Jo', 'Kim');
  const other = { ...batch, rows: [{ data: { name: 'Lee' } }] };
  await rejectAction(queuedAs(await bulk(other)), ownerId, 'Not Lee');
  const parent = queuedAs(await bulk(batch));
  await ws.run(sql`UPDATE agent_actions SET approval_status = 'approved', executed_at = now(), error = 'One row failed', result = '{"status":"partial_failed"}'::jsonb WHERE id = ${parent}`);
  const retry = queuedAs(await bulk(batch));
  assert.notEqual(retry, parent);
  await rejectAction(retry, ownerId, 'Leave it');
  const count = await bulkCards();
  assert.match(said(await bulk(batch)), REJECTED);
  assert.match(said(await bulk(other)), /Idempotency key was already used for a different batch/, 'the approved one still holds the key');
  assert.equal(await bulkCards(), count);
});

test('a batch that ended because its app was closed is known by its key, with the action it retries', options, async () => {
  for (const [closed, open] of [
    [{ agent_access: 'read' }, { agent_access: 'write' }],
    [{ enabled: false }, { enabled: true }],
  ] as const) {
    const batch = batchOf('Max');
    const parent = queuedAs(await bulk(batch));
    await ws.run(sql`UPDATE agent_actions SET approval_status = 'approved', executed_at = now(), result = '{"status":"partial_failed"}'::jsonb WHERE id = ${parent}`);
    const retry = queuedAs(await bulk(batch));
    await updateModuleInstallation(owner, 'hiring', closed);
    await updateModuleInstallation(owner, 'hiring', open);
    const count = await bulkCards();
    const again = await bulk(batch);
    assert.equal(again.isError, true, said(again));
    assert.match(said(again), EXPIRED);
    assert.equal(await bulkCards(), count, 'no new card');
    const [row] = (await ws.run(sql`SELECT approval_status, params FROM agent_actions WHERE id = ${retry}`)).rows as Array<{ approval_status: string; params: Record<string, unknown> }>;
    assert.deepEqual([row!.approval_status, row!.params.__deft_bulk_retry_of_action_id, 'rows' in row!.params], ['expired', parent, false]);
  }
});

test('what the queue noted is never the reason why a batch ended', options, async () => {
  const batch = batchOf('Ned');
  const parent = queuedAs(await bulk(batch));
  await rejectAction(parent, ownerId);
  assert.match(said(await bulk(batch)), REJECTED, 'the note of a first proposal');
  for (const note of ['Bulk create already requires human approval', "Approval policy changed to 'full'; action queued for fresh review"]) {
    await ws.run(sql`UPDATE agent_actions SET error = ${note} WHERE id = ${parent}`);
    assert.match(said(await bulk(batch)), REJECTED, note);
  }
  const partly = batchOf('Oda');
  await ws.run(sql`UPDATE agent_actions SET approval_status = 'approved', executed_at = now(), result = '{"status":"partial_failed"}'::jsonb WHERE id = ${queuedAs(await bulk(partly))}`);
  await rejectAction(queuedAs(await bulk(partly)), ownerId);
  assert.match(said(await bulk(partly)), REJECTED, 'the note of a retry');
});

test('a rejected link to a task is not proposed again under its key', options, async () => {
  const taskId = await ws.task(agent.userId, { assigneeId: agent.userId });
  const args = { resource_id: `module_record:${ids.ana}`, task_identifier: taskId, idempotency_key: randomUUID() };
  const scopes = { scopes: ['read:modules', 'write:modules', 'write:tasks'] };
  const queued = await write('module_record_task_link', args, scopes);
  assert.notEqual(queued.isError, true, said(queued));
  assert.equal((await rejectAction(parsed(queued).approval_id, ownerId, 'Not this one')).status, 'rejected');
  const again = await write('module_record_task_link', args, scopes);
  assert.equal(again.isError, true);
  assert.match(said(again), REJECTED);
  const links = await ws.run(sql`SELECT count(*)::int AS n FROM agent_actions WHERE org_id = ${ws.orgId} AND action = 'module_record_task_link'`);
  assert.equal(links.rows[0]!.n, 1);
});

/** Decides a card through the route of the web page, as the owner. */
async function onTheWeb(actionId: string, decision: 'approve' | 'reject') {
  const sid = randomUUID();
  await ws.run(sql`INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at) VALUES (${sid}, ${ownerId}, ${ws.orgId}, 'synthetic', now() + interval '1 hour')`);
  const web = new Hono();
  web.use('*', async (c, next) => {
    c.set('user', { id: ownerId, email: `${ownerId}@test.invalid`, org_id: ws.orgId, role: 'owner', sid } as never);
    await next();
  });
  web.route('/api/agent', agentRoutes);
  const response = await web.request(`/api/agent/actions/${actionId}/${decision}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(decision === 'reject' ? { reason: 'Not these' } : {}),
  });
  assert.equal(response.status, 200, await response.clone().text());
  await ws.run(sql`DELETE FROM web_sessions WHERE id = ${sid}`);
}

/** The owner's own AI connection, through the route it calls. */
async function ownConnection() {
  const token = (await issuePersonalMcpToken({ orgId: ws.orgId, userId: ownerId, name: 'Own connection', scopes: ['write:modules'], createdBy: ownerId })).raw;
  const mcp = new Hono();
  mcp.route('/api/mcp/v1', mcpServerV1Routes);
  return async (tool: string, args: Record<string, unknown>) => (await (await mcp.request('/api/mcp/v1/tools/call', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: tool, arguments: args }),
  })).json()) as ToolResult;
}

type Asked = { card: string | null; said: string };
const cardsOf = async (action: string) => Number((await ws.run(sql`SELECT count(*) AS n FROM agent_actions WHERE org_id = ${ws.orgId} AND action = ${action}`)).rows[0]!.n);
const paramsOf = async (id: string) => (await ws.run(sql`SELECT params FROM agent_actions WHERE id = ${id}`)).rows[0]!.params as Record<string, any>;
const heldRecords = async () => Number((await ws.run(sql`SELECT count(*) AS n FROM module_records WHERE org_id = ${ws.orgId}`)).rows[0]!.n);
/** What is left of a card that ended: digests, never the key, the rows or a value. */
async function assertDigestsOnly(id: string, key: string, value: string) {
  const params = await paramsOf(id);
  for (const name of ['idempotency_digest', 'input_digest']) assert.match(String(params[name]), /^sha256:[a-f0-9]{64}$/, name);
  assert.ok(!('idempotency_key' in params) && !('rows' in params), JSON.stringify(params));
  assert.ok(!JSON.stringify(params).includes(key) && !JSON.stringify(params).includes(value), 'neither the key nor a value');
}
const expireCards = async (id: string) => {
  await ws.run(sql`UPDATE agent_actions SET created_at = now() - interval '2 days' WHERE id = ${id}`);
  await maintainAttentionSystem();
};
const byDefty = (action: string, args: Record<string, unknown>) => executeActionDirect(action, args, ws.orgId, ownerId, null, 'full', { source: 'background' });
/** Defty's card in a chat. */
async function deftyCardInChat(action: string, args: Record<string, unknown>) {
  const { actions } = await persistAgentReplyWithActions({
    orgId: ws.orgId, spaceId: await ws.room('dm', [ownerId, agent.userId]), userId: ownerId, agentUserId: agent.userId, content: 'Shall I?', metadata: {},
    pendingActions: [{ action, params: args, approval_tier: 'full' }] as never,
  });
  return actions[0]!.id;
}

/** The three who can propose a batch, each asking in its own way. */
async function batchCallers(): Promise<Array<[string, (args: Record<string, unknown>) => Promise<Asked>]>> {
  const mine = await ownConnection();
  return [
    ['an agent employee', async (args) => {
      const answer = await bulk(args);
      return { card: answer.isError ? null : parsed(answer).approval_id, said: said(answer) };
    }],
    ['Defty', async (args) => {
      const answer = await byDefty('module_record_bulk_create', args);
      return { card: answer.requiresApproval ? answer.actionId : null, said: answer.error ?? '' };
    }],
    ['a person\'s own connection', async (args) => {
      const answer = await mine('module_record_bulk_create', args);
      return { card: answer.isError ? null : parsed(answer).action_id, said: said(answer) };
    }],
  ];
}

test('a batch rejected on the web or expired is known by its key, whoever proposed it', options, async () => {
  for (const [who, ask] of await batchCallers()) {
    for (const [end, told] of [[(id: string) => onTheWeb(id, 'reject'), REJECTED], [expireCards, EXPIRED]] as const) {
      const batch = batchOf('Tess', 'Umar');
      const first = (await ask(batch)).card;
      assert.ok(first, who);
      const principal = (await paramsOf(first)).__deft_human_mcp_principal;
      const before = [await bulkCards(), await heldRecords()];
      await end(first);
      const again = await ask(batch);
      assert.deepEqual([again.card, await bulkCards(), await heldRecords()], [null, ...before], `${who}: no second card, no record`);
      assert.match(again.said, told, who);
      await assertDigestsOnly(first, batch.idempotency_key, 'Tess');
      assert.deepEqual((await paramsOf(first)).__deft_human_mcp_principal, principal, `${who}: whose import it was stays`);

      // Other content under the key is a new proposal, and the first one is still known behind it.
      const other = (await ask({ ...batch, rows: [{ data: { name: 'Vera' } }] })).card;
      assert.ok(other && other !== first, `${who}: other content`);
      await onTheWeb(other, 'reject');
      assert.equal((await ask(batch)).card, null, `${who}: still known`);
      const fresh = (await ask({ ...batch, idempotency_key: randomUUID() })).card;
      assert.ok(fresh && fresh !== first, `${who}: a new key is a new proposal`);
      await onTheWeb(fresh, 'reject');
    }
    const batch = batchOf('Wim', 'Xena');
    const card = (await ask(batch)).card!;
    const records = await heldRecords();
    await onTheWeb(card, 'approve');
    const count = await bulkCards();
    const answered = await ask(batch);
    assert.match(answered.said, /"created":2|^$/, `${who}: answered as done`);
    assert.deepEqual([await bulkCards(), await heldRecords()], [count, records + 2], `${who}: approved once, made once`);
  }
});

const turnOffAndOn = async () => {
  await updateModuleInstallation(owner, 'hiring', { enabled: false });
  await updateModuleInstallation(owner, 'hiring', { enabled: true });
};

test('a batch that ended because its app was turned off is known by its key, whoever proposed it', options, async () => {
  for (const [who, ask] of await batchCallers()) {
    for (const retried of [false, true]) {
      const batch = batchOf('Yara', 'Zoe');
      const first = (await ask(batch)).card;
      assert.ok(first, who);
      if (retried) await ws.run(sql`UPDATE agent_actions SET approval_status = 'approved', executed_at = now(), result = '{"status":"partial_failed"}'::jsonb WHERE id = ${first}`);
      const waiting = retried ? (await ask(batch)).card : first;
      assert.ok(waiting && (waiting !== first) === retried, who);
      const principal = (await paramsOf(waiting)).__deft_human_mcp_principal;
      const before = [await bulkCards(), await heldRecords()];
      await turnOffAndOn();
      const again = await ask(batch);
      assert.deepEqual([again.card, await bulkCards(), await heldRecords()], [null, ...before], `${who}: no second card, no record`);
      assert.match(again.said, EXPIRED, who);
      await assertDigestsOnly(waiting, batch.idempotency_key, 'Yara');
      const kept = await paramsOf(waiting);
      assert.deepEqual([kept.__deft_human_mcp_principal, kept.__deft_bulk_retry_of_action_id], [principal, retried ? first : undefined], `${who}: whose import it was and what it retries stay`);
    }
    // One that was approved and not carried out yet stays as it is.
    const approved = (await ask(batchOf('Abe'))).card!;
    await ws.run(sql`UPDATE agent_actions SET approval_status = 'approved' WHERE id = ${approved}`);
    const row = async () => (await ws.run(sql`SELECT approval_status, executed_at, error, params FROM agent_actions WHERE id = ${approved}`)).rows[0];
    const untouched = await row();
    await turnOffAndOn();
    assert.deepEqual(await row(), untouched, who);
  }
});

test('a card whose rows and key are gone already is still known by its key when it is dismissed or its app is turned off', options, async () => {
  for (const [who, ask] of await batchCallers()) {
    for (const [end, told] of [[(id: string) => onTheWeb(id, 'reject'), REJECTED], [turnOffAndOn, EXPIRED]] as const) {
      const batch = batchOf('Bo');
      const first = (await ask(batch)).card!;
      await ws.run(sql`UPDATE agent_actions SET params = params - 'rows' - 'idempotency_key' WHERE id = ${first}`);
      const { input_digest } = await paramsOf(first);
      const count = await bulkCards();
      await end(first);
      const again = await ask(batch);
      assert.deepEqual([again.card, await bulkCards()], [null, count], `${who}: no second card`);
      assert.match(again.said, told, who);
      await assertDigestsOnly(first, batch.idempotency_key, 'Bo');
      assert.equal((await paramsOf(first)).input_digest, input_digest, `${who}: the digest of its rows stays`);
    }
  }
});

test('the same key at Defty and at two connections of one person: none meets the card of another', options, async () => {
  const [, defty, one] = await batchCallers();
  const two = (await batchCallers())[2]!;
  // First with the same content, then each with its own.
  for (const same of [true, false]) {
    const batch = batchOf('Cy');
    // Defty asks last, while both connections wait under the key.
    const asked = [one!, two, defty!].map(([, ask], index) => {
      const args = same ? batch : { ...batch, rows: [{ data: { name: `Cy ${index}` } }] };
      return () => ask(args);
    });
    const cards: Array<string | null> = [];
    for (const ask of asked) cards.push((await ask()).card);
    assert.ok(cards.every(Boolean) && new Set(cards).size === 3, `${same ? 'same' : 'other'} content: ${JSON.stringify(cards)}`);
    for (const [index, ask] of asked.entries()) assert.equal((await ask()).card, cards[index], 'each hears of its own card');
    // One ends; the others still wait.
    await onTheWeb(cards[0]!, 'reject');
    assert.match((await asked[0]!()).said, REJECTED);
    assert.deepEqual([(await asked[1]!()).card, (await asked[2]!()).card], [cards[1], cards[2]]);
    await onTheWeb(cards[2]!, 'reject');
    assert.match((await asked[2]!()).said, REJECTED);
    assert.equal((await asked[1]!()).card, cards[1]);
    await onTheWeb(cards[1]!, 'reject');
  }
});

test('a link to a task that was rejected on the web or expired is known by its key', options, async () => {
  const scopes = { scopes: ['read:modules', 'write:modules', 'write:tasks'] };
  const tool = 'module_record_task_link';
  const employee = async (args: Record<string, unknown>): Promise<Asked> => {
    const answer = await write(tool, args, scopes);
    return { card: answer.isError ? null : parsed(answer).approval_id, said: said(answer) };
  };
  // Defty proposes a link in a chat; what it does by itself later is the same call without a card.
  for (const [who, propose, repeat] of [
    ['an agent employee', async (args: Record<string, unknown>) => (await employee(args)).card, employee],
    ['Defty', (args: Record<string, unknown>) => deftyCardInChat(tool, args), async (args: Record<string, unknown>) => {
      const answer = await byDefty(tool, args);
      return { card: answer.success ? answer.actionId : null, said: answer.error ?? '' };
    }],
  ] as const) {
    for (const [end, told] of [[(id: string) => onTheWeb(id, 'reject'), REJECTED], [expireCards, EXPIRED]] as const) {
      const [taskId, otherTask] = [await ws.task(agent.userId, { assigneeId: agent.userId }), await ws.task(agent.userId, { assigneeId: agent.userId })];
      const args = { resource_id: `module_record:${ids.ana}`, task_identifier: taskId, idempotency_key: randomUUID() };
      const links = async () => Number((await ws.run(sql`SELECT count(*) AS n FROM cross_references WHERE org_id = ${ws.orgId} AND (source_id = ${taskId} OR target_id = ${taskId})`)).rows[0]!.n);
      const first = await propose(args);
      assert.ok(first, who);
      const count = await cardsOf(tool);
      await end(first);
      const again = await repeat(args);
      assert.deepEqual([again.card, await cardsOf(tool), await links()], [null, count, 0], `${who}: no second card, no link`);
      assert.match(again.said, told, who);
      await assertDigestsOnly(first, args.idempotency_key, 'no such value');
      const other = await propose({ ...args, task_identifier: otherTask });
      assert.ok(other && other !== first, `${who}: other content is a new proposal`);
      await onTheWeb(other, 'reject');
      assert.match((await repeat(args)).said, told, `${who}: still known`);
      const renewed = { ...args, idempotency_key: randomUUID() };
      const fresh = await propose(renewed);
      assert.ok(fresh && fresh !== first, `${who}: a new key is a new proposal`);
      await onTheWeb(fresh, 'approve');
      const cards = await cardsOf(tool);
      assert.match((await repeat(renewed)).said, /"created":true|^$/, `${who}: answered as done`);
      assert.deepEqual([await links(), await cardsOf(tool)], [1, cards], `${who}: approved once, linked once`);
    }
  }
});

/** All that a person gets of a card: on the web in its lists and by itself, its receipt, and through their own AI connection. */
async function shown(person: string, role: 'owner' | 'member', id: string) {
  const web = new Hono();
  web.use('*', async (c, next) => {
    c.set('user', { id: person, email: `${person}@test.invalid`, org_id: ws.orgId, role } as never);
    await next();
  });
  web.route('/api/agent', agentRoutes);
  const get = async (path: string) => (await (await web.request(`/api/agent/actions${path}`)).json()) as any;
  const rows = [await get(''), await get('/recent?limit=100')].flatMap((body) => (Array.isArray(body) ? body : body.actions ?? body.items ?? []) as Array<{ id: string }>);
  const one = await get(`/${id}`);
  const through = await humanApprovalGet({ action_id: id }, { org_id: ws.orgId, user_id: person, role, scopes: ['read:workspace'] } as never);
  // 'none': they are not told of it; 'held': they read that there is one; 'read': what it says.
  return { state: one.code === 'NOT_FOUND' ? 'none' : one.content_redacted === true ? 'held' : 'read', all: JSON.stringify([rows.filter((row) => row.id === id), one, await get(`/${id}/receipt`), through]) };
}

test('nobody reads more of a card that ended than while it waited', options, async () => {
  const room = await ws.room('private', [ownerId, priya, agent.userId]);
  const scopes = { scopes: ['read:modules', 'write:modules', 'write:tasks'] };
  const task = await ws.task(agent.userId, { assigneeId: agent.userId });
  const kinds: Array<[string, () => { args: Record<string, unknown>; words: string[] }]> = [
    ['module_record_bulk_create', () => ({ args: batchOf('Zelda', 'Yusuf'), words: ['Zelda', 'Yusuf'] })],
    ['module_record_task_link', () => ({ args: { resource_id: `module_record:${ids.ana}`, task_identifier: task, idempotency_key: randomUUID() }, words: [] })],
  ];
  for (const [tool, make] of kinds) for (const [who, propose] of [
    ['an agent employee', async (args: Record<string, unknown>) => parsed(await write(tool, args, scopes)).approval_id as string],
    ['Defty', (args: Record<string, unknown>) => deftyCardInChat(tool, args)],
  ] as const) for (const [how, end] of [['rejected', (id: string) => onTheWeb(id, 'reject')], ['expired', expireCards]] as const) {
    const name = `${tool} of ${who}, ${how}`;
    const { args, words } = make();
    const card = await propose(args);
    assert.ok(card, name);
    // Priya sits where it was asked.
    await ws.run(sql`UPDATE agent_actions SET message_id = ${await ws.say(room, ownerId, 'Please')} WHERE id = ${card}`);
    const people = [[ownerId, 'owner'], [priya, 'member']] as const;
    const before = await Promise.all(people.map(([person, role]) => shown(person, role, card)));
    for (const word of words) assert.ok(before[0]!.all.includes(word), `${name}: the owner reads ${word} while it waits`);
    if (who === 'an agent employee') {
      assert.notEqual(before[1]!.state, 'read', `${name}: at most Priya reads that there is one`);
      for (const word of words) assert.ok(!before[1]!.all.includes(word), `${name}: and not ${word}`);
    }
    await end(card);
    const held = await paramsOf(card);
    const after = await Promise.all(people.map(([person, role]) => shown(person, role, card)));
    for (const [index, [, role]] of people.entries()) {
      for (const word of [...words, args.idempotency_key as string]) assert.ok(!after[index]!.all.includes(word), `${name}: ${role} reads ${word} after it`);
    }
    for (const digestOf of ['idempotency_digest', 'input_digest']) {
      assert.match(String(held[digestOf]), /^sha256:/, `${name}: ${digestOf} is kept`);
      assert.ok(!after[1]!.all.includes(held[digestOf]), `${name}: Priya reads its ${digestOf}`);
    }
    assert.equal(before[0]!.state, 'read', `${name}: the owner reads it while it waits`);
    if (before[1]!.state !== 'read') assert.equal(after[1]!.state, before[1]!.state, `${name}: for Priya nothing changes`);
  }
});

test('with No access, a record that exists and one that does not get the same answer', options, async () => {
  const none = randomUUID();
  const calls = (id: string): Array<[string, () => Promise<ToolResult>]> => [
    ['get', () => read('module_record_get', { record_id: id })],
    ['incoming', () => read('module_record_incoming', { record_id: id, collection_key: 'candidates', field_key: 'role' })],
    ['latest', () => read('module_record_latest_related', { record_id: id })],
    ['task links', () => read('module_record_task_links', { resource_id: `module_record:${id}` })],
    ...(['conservative', 'autonomous'] as const).flatMap((trust_level): Array<[string, () => Promise<ToolResult>]> => [
      [`update ${trust_level}`, () => write('module_record_update', { record_id: id, patch: { note: 'x' }, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() }, { trust_level })],
      [`archive ${trust_level}`, () => write('module_record_archive', { record_id: id, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() }, { trust_level })],
    ]),
  ];
  const taskId = await ws.task(agent.userId, { assigneeId: agent.userId });
  const link = (id: string) => write('module_record_task_link', { resource_id: `module_record:${id}`, task_identifier: taskId, idempotency_key: randomUUID() });
  for (const enabled of [true, false]) {
    await updateModuleInstallation(owner, 'hiring', { agent_access: 'none', enabled });
    const real = calls(ids.dan!), missing = calls(none);
    for (const [index, [name, call]] of real.entries()) {
      const answer = await call();
      assert.equal(answer.isError, true, name);
      assert.equal(said(answer), said(await missing[index]![1]()), `${name}, app ${enabled ? 'on' : 'off'}`);
    }
    assert.equal(said(await link(ids.dan!)), said(await link(none)), `task link, app ${enabled ? 'on' : 'off'}`);
  }
  await updateModuleInstallation(owner, 'hiring', { enabled: true });
  assert.match(said(await query()), /Agent access is not turned on for this app/, 'asked by the app, the text stays clear');
  await updateModuleInstallation(owner, 'hiring', { agent_access: 'write' });
});

test('a key without the right to change records is told where to switch it on', options, async () => {
  const answer = await write('module_record_archive', { record_id: ids.dan, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() }, { scopes: ['read:modules'] });
  assert.equal(answer.isError, true);
  assert.match(said(answer), /^Missing MCP scope: write:modules\..*"Can change records in apps".*Developer/);
});

test('the right to change records is asked again when the change is made', options, async () => {
  const setScopes = (scopes: string) => ws.run(sql`UPDATE mcp_tokens SET scopes = ${scopes}::text[] WHERE agent_employee_id = ${agent.id}`);
  const rowOf = async (id: string) => (await ws.run(sql`SELECT approval_status, error, params, executed_at FROM agent_actions WHERE id = ${id}`)).rows[0] as Record<string, any>;
  const task = await ws.task(agent.userId, { assigneeId: agent.userId });
  const create = () => createModuleRecord(employeeModuleActor({ orgId: ws.orgId, employeeId: agent.id, trustLevel: 'autonomous', source: 'mcp' }),
    { module_id: MANIFEST.id, collection_key: 'candidates', data: { name: 'Pia' }, relations: {}, expected_manifest_digest: digest, idempotency_key: randomUUID() });
  const made = async (name: string) => Number((await ws.run(sql`SELECT count(*) AS n FROM module_records WHERE org_id = ${ws.orgId} AND search_title = ${name}`)).rows[0]!.n);

  // With the right, a batch that waited is carried out as before.
  assert.equal((await approveAction(queuedAs(await bulk(batchOf('Quin', 'Rae'))), ownerId)).status, 'approved');
  assert.deepEqual([await made('Quin'), await made('Rae')], [1, 1]);

  // Taken away while proposals wait: they end, nothing changes, and the reviewer is told why.
  const waiting = [
    queuedAs(await write('module_record_update', { record_id: ids.dan, patch: { note: 'changed' }, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() })),
    queuedAs(await write('module_record_task_link', { resource_id: `module_record:${ids.dan}`, task_identifier: task, idempotency_key: randomUUID() })),
    queuedAs(await bulk(batchOf('Sam'))),
  ];
  await setScopes('{read:modules}');
  for (const id of waiting) {
    assert.deepEqual(await approveAction(id, ownerId), { status: 'error', code: 'INVALID_STATE', message: NO_RECORD_CHANGES, employeeRefusal: true });
    const { approval_status, error, params, executed_at } = await rowOf(id);
    assert.deepEqual([approval_status, error, 'patch' in params || 'rows' in params], ['expired', NO_RECORD_CHANGES, false], 'as when its tool is switched off');
    assert.ok(executed_at);
  }
  assert.equal(await made('Sam'), 0);
  // What does not come through the agent's tool, such as a step of a plan.
  const step = await executeActionDirect('module_record_update', { record_id: ids.dan, patch: { note: 'changed' }, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() },
    ws.orgId, agent.userId, null, 'auto', { agentEmployeeId: agent.id, source: 'plan' }).then(({ success, error }) => ({ success, error }), (error: Error) => ({ success: false, error: error.message }));
  assert.deepEqual(step, { success: false, error: NO_RECORD_CHANGES });
  assert.equal((parsed(await read('module_record_get', { record_id: ids.dan })).record as { data: { note?: string } }).data.note, undefined);
  await assert.rejects(create(), { code: 'MODULE_SCOPE_REQUIRED', message: NO_RECORD_CHANGES });

  // A key from before keys had rows of their own has no list of rights, and works as it did until it ends.
  const keys = (await ws.run(sql`DELETE FROM mcp_tokens WHERE agent_employee_id = ${agent.id} RETURNING token_hash`)).rows;
  await assert.rejects(create(), { message: NO_RECORD_CHANGES }, 'no key at all');
  await ws.run(sql`UPDATE agent_employees SET mcp_token_hash = ${keys[0]!.token_hash} WHERE id = ${agent.id}`);
  await create();
  await agentMayChangeRecords(ws.orgId, agent.id);
  await ws.run(sql`UPDATE mcp_tokens SET token_hash = ${keys[0]!.token_hash}, scopes = '{read:modules}' WHERE agent_employee_id = ${agent.id}`);
  await assert.rejects(create(), { message: NO_RECORD_CHANGES }, 'the same key with a row: its list decides');
  // Defty's own row has no key and is not asked.
  const { slug } = (await ws.run(sql`SELECT slug FROM agent_employees WHERE id = ${agent.id}`)).rows[0]!;
  await ws.run(sql`UPDATE agent_employees SET slug = 'defty-system', runtime_kind = 'defty_system', is_byoa = false WHERE id = ${agent.id}`);
  await create();
  await ws.run(sql`UPDATE agent_employees SET slug = ${slug}, runtime_kind = 'custom_mcp', is_byoa = true, mcp_token_hash = NULL WHERE id = ${agent.id}`);
  assert.equal(await made('Pia'), 2);
  await setScopes('{read:modules,write:modules}');
});

test('the log of a key that may not read apps holds no ids of app records', options, async () => {
  const link = { edge_id: randomUUID(), resource_id: `module_record:${ids.ana}`, task_id: randomUUID() };
  for (const [event, metadata] of [
    ['mcp_tool_call', { tool_name: 'module_record_get', success: true, target_id: ids.ana, token_id: 'token-1', surface: 'jsonrpc' }],
    ['mcp_idempotency_result', { tool_name: 'module_record_task_link', idempotency_digest: 'd', input_digest: 'i', mutation_result: link }],
    // A tool of an installed app: the app chose its name.
    ['mcp_tool_call', { tool_name: 'find_candidate', success: true, target_id: ids.ben }],
    ['mcp_tool_call', { tool_name: 'task_get', success: true, target_id: 'task-1' }],
  ] as const) {
    await ws.run(sql`INSERT INTO oauth_audit_events (id, org_id, user_id, client_id, event, metadata, created_at)
      VALUES (${randomUUID()}, ${ws.orgId}, ${ownerId}, 'personal-token:other', ${event}, ${JSON.stringify(metadata)}::jsonb, now())`);
  }
  const log = async (scopes: string[]) => said(await humanActivityQuery({ limit: 10 }, { org_id: ws.orgId, user_id: ownerId, role: 'owner', scopes, client_id: 'c', token_id: 't' } as never));
  const closed = await log(['read:workspace']);
  for (const secret of [ids.ana!, ids.ben!, link.edge_id, link.task_id]) assert.ok(!closed.includes(secret), secret);
  assert.match(closed, /module_record_get/, 'that a call happened stays');
  assert.match(closed, /find_candidate/);
  assert.match(closed, /task-1/, 'other calls stay whole');
  const open = await log(['read:workspace', 'read:modules']);
  for (const known of [ids.ana!, ids.ben!, link.task_id]) assert.ok(open.includes(known), 'a key that reads apps sees them as before');
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import {
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
} from '../src/lib/module-service.js';
import { agentRoutes } from '../src/routes/agent.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgId = randomUUID();
const ownerId = randomUUID();
const bobId = randomUUID();
const inRoomAdminId = randomUUID();
const outsideAdminId = randomUUID();
const agentUserId = randomUUID();
const employeeId = randomUUID();
const employeeSlug = `modmsg-${suffix}`;
const privateRoomId = randomUUID();
const roles: Record<string, string> = {
  [ownerId]: 'owner',
  [bobId]: 'member',
  [inRoomAdminId]: 'admin',
  [outsideAdminId]: 'admin',
};

let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let moduleId = '';
let manifestDigest = '';

function appFor(viewerId: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewerId, org_id: orgId, email: `${viewerId}@test.local`, role: roles[viewerId] } as any);
    await next();
  });
  hono.route('/api/agent', agentRoutes);
  return hono;
}

async function addressed(authorId: string) {
  const messageId = randomUUID();
  await client!.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)`,
    [messageId, orgId, privateRoomId, authorId, `log asset ${messageId.slice(0, 6)}`],
  );
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    data: { messageId, spaceId: privateRoomId, orgId, employeeId, isDM: false },
  } as any);
  const ev = (await client!.query<{ id: string }>(
    `SELECT id FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2 AND idempotency_key = $3`,
    [orgId, employeeId, `message:${messageId}:employee:${employeeId}`],
  )).rows[0];
  assert.ok(ev, 'delivery event recorded');
  return { messageId, eventId: ev.id };
}

function ctxFor(trust: 'conservative' | 'standard' | 'autonomous', channelEventId?: string): ToolContext {
  return {
    org_id: orgId,
    employee_id: employeeId,
    employee_slug: employeeSlug,
    trust_level: trust,
    scopes: ['read:modules', 'write:modules'],
    ...(channelEventId ? { channel_event_id: channelEventId } : {}),
  };
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (err) { unavailable = String(err); return; }

  await client.query(`INSERT INTO orgs (id, name, slug, trust_level) VALUES ($1, 'Module auto exec msg', $2, 'autonomous')`, [orgId, `modmsg-${suffix}`]);
  await client.query(
    `INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
      ($1, $2, 'Owner', 'human', false, true),
      ($3, $4, 'Bob', 'human', false, true),
      ($5, $6, 'InRoom Admin', 'human', false, true),
      ($7, $8, 'Outside Admin', 'human', false, true),
      ($9, $10, 'Mod Agent', 'agent', true, true)`,
    [
      ownerId, `owner-${suffix}@test.local`,
      bobId, `bob-${suffix}@test.local`,
      inRoomAdminId, `inadmin-${suffix}@test.local`,
      outsideAdminId, `outadmin-${suffix}@test.local`,
      agentUserId, `agent-${suffix}@test.local`,
    ],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
      ($1, $2, $3, 'owner', true),
      ($4, $2, $5, 'member', true),
      ($6, $2, $7, 'admin', true),
      ($8, $2, $9, 'admin', true),
      ($10, $2, $11, 'member', true)`,
    [
      randomUUID(), orgId, ownerId,
      randomUUID(), bobId,
      randomUUID(), inRoomAdminId,
      randomUUID(), outsideAdminId,
      randomUUID(), agentUserId,
    ],
  );
  await client.query(
    `INSERT INTO agent_employees (
       id, org_id, user_id, name, slug, role, system_prompt, project_ids,
       trust_level, max_daily_actions, created_by, is_active, is_byoa
     ) VALUES ($1, $2, $3, 'Mod Agent', $4, 'project_manager', 'test', ARRAY[]::text[], 'autonomous', 50, $5, true, true)`,
    [employeeId, orgId, agentUserId, employeeSlug, ownerId],
  );
  await agentMayChangeRecords(orgId, employeeId);
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [privateRoomId, orgId, `modmsg-room-${suffix}`, bobId],
  );
  await client.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5), ($6, $2, $7)`,
    [randomUUID(), privateRoomId, bobId, randomUUID(), inRoomAdminId, randomUUID(), agentUserId],
  );

  const slug = `modmsg-assets-${suffix.slice(0, 10)}`;
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(actor, {
    schema_version: '1',
    id: `test.deft.${slug}`,
    slug,
    version: '1.0.0',
    name: 'Assets',
    collections: [{
      key: 'assets',
      name: 'Assets',
      singular_name: 'Asset',
      fields: [{ key: 'serial', label: 'Serial', type: 'text', required: true }],
      search: { title_field: 'serial', fields: ['serial'] },
      views: [{ key: 'all', name: 'All assets', type: 'table', fields: ['serial'] }],
    }],
  } as any, { source: 'sideloaded' });
  await updateModuleInstallation(actor, slug, { agent_access: 'write' });
  moduleId = installation.module_id;
  manifestDigest = installation.manifest_digest;
});

after(async () => {
  if (client) {
    for (const table of [
      'attention_events', 'attention_items', 'action_receipts', 'module_mutation_receipts',
      'agent_mcp_call_audit', 'module_record_relations', 'module_records', 'module_versions',
      'module_installations', 'agent_action_approvers', 'agent_actions', 'agent_channel_events', 'mcp_tokens', 'messages',
    ]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]).catch(() => undefined);
    }
    await client.query(`DELETE FROM space_members WHERE space_id = $1`, [privateRoomId]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM agent_employees WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[ownerId, bobId, inRoomAdminId, outsideAdminId, agentUserId]]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await client.end();
  }
  await closeDb();
});

test('a record made at once while handling a message keeps that message and has the readers of its room', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }

  const fromBob = await addressed(bobId);
  const res = await MODULE_MCP_WRITE_TOOLS.module_record_create!({
    caller_employee_slug: employeeSlug,
    module_id: moduleId,
    collection_key: 'assets',
    data: { serial: `AUTO-DELIV-${suffix}` },
    expected_manifest_digest: manifestDigest,
    idempotency_key: `auto-deliv-${randomUUID()}`,
    source_message_id: fromBob.messageId,
  }, ctxFor('autonomous', fromBob.eventId));
  assert.notEqual(res.isError, true, res.content[0]?.text);

  const row = (await client!.query(
    `SELECT id, approval_status, executed_at, message_id, channel_event_id
     FROM agent_actions
     WHERE org_id = $1 AND action = 'module_record_create' AND channel_event_id = $2`,
    [orgId, fromBob.eventId],
  )).rows[0];
  assert.ok(row, 'auto-executed action row recorded');
  assert.equal(row.approval_status, 'approved');
  assert.ok(row.executed_at);
  assert.equal(row.message_id, fromBob.messageId, 'keeps message_id on auto-executed write handling that delivery');

  const bobView = await appFor(bobId).request(`/api/agent/actions/${row.id}`);
  assert.equal(bobView.status, 200);
  assert.equal((await bobView.json()).message_id, fromBob.messageId);

  const inAdminView = await appFor(inRoomAdminId).request(`/api/agent/actions/${row.id}`);
  assert.equal(inAdminView.status, 200);
  assert.equal((await inAdminView.json()).message_id, fromBob.messageId);

  const outAdminView = await appFor(outsideAdminId).request(`/api/agent/actions/${row.id}`);
  assert.equal(outAdminView.status, 404);
});

test('a record made at once outside of a message keeps none', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }

  const fromBob = await addressed(bobId);
  const key = `auto-nodeliv-${randomUUID()}`;
  const res = await MODULE_MCP_WRITE_TOOLS.module_record_create!({
    caller_employee_slug: employeeSlug,
    module_id: moduleId,
    collection_key: 'assets',
    data: { serial: `AUTO-NODELIV-${suffix}` },
    expected_manifest_digest: manifestDigest,
    idempotency_key: key,
    source_message_id: fromBob.messageId,
  }, ctxFor('autonomous'));
  assert.notEqual(res.isError, true, res.content[0]?.text);

  const row = (await client!.query(
    `SELECT approval_status, executed_at, message_id
     FROM agent_actions
     WHERE org_id = $1 AND action = 'module_record_create' AND channel_event_id IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  )).rows[0];
  assert.ok(row);
  assert.equal(row.approval_status, 'approved');
  assert.ok(row.executed_at);
  assert.equal(row.message_id, null);
});

test('a record that waits for an approval after all keeps the message it names', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }

  const fromBob = await addressed(bobId);
  await client!.query(`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = $1`, [employeeId]);
  try {
    const res = await MODULE_MCP_WRITE_TOOLS.module_record_create!({
      caller_employee_slug: employeeSlug,
      module_id: moduleId,
      collection_key: 'assets',
      data: { serial: `DOWNGRADE-${suffix}` },
      expected_manifest_digest: manifestDigest,
      idempotency_key: `downgrade-${randomUUID()}`,
      source_message_id: fromBob.messageId,
    }, ctxFor('autonomous'));
    assert.notEqual(res.isError, true, res.content[0]?.text);
    const body = JSON.parse(res.content[0]!.text!);
    assert.equal(body.status, 'queued_for_approval');
    const row = (await client!.query(
      `SELECT approval_status, message_id FROM agent_actions WHERE id = $1`,
      [body.approval_id],
    )).rows[0];
    assert.equal(row.approval_status, 'pending');
    assert.equal(row.message_id, fromBob.messageId);
  } finally {
    await client!.query(`UPDATE agent_employees SET trust_level = 'autonomous' WHERE id = $1`, [employeeId]);
  }
});

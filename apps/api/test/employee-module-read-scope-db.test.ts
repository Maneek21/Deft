// An agent employee key with its own token row reads Apps only when it holds
// read:modules, as it writes them only with write:modules. Keys are issued
// with read:modules, so issued keys read as before; a key from before token
// rows (agent_employees.mcp_token_hash only) carries no scopes and also reads
// as before. Checked on the tool and through the MCP endpoint.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test as nodeTest } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';

import { createModuleRecord, humanModuleActor, installBundledModule, updateModuleInstallation } from '../src/lib/module-service.js';
import { MODULE_MCP_READ_TOOLS } from '../src/lib/mcp-tools/modules.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { closeDb } from '../src/lib/db.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const test = url ? nodeTest : nodeTest.skip;
const suffix = randomUUID();
const ORG_ID = `employee-app-read-org-${suffix}`;
const OWNER_ID = `employee-app-read-owner-${suffix}`;
const EMPLOYEE_USER_ID = `employee-app-read-agent-${suffix}`;
const EMPLOYEE_ID = `employee-app-read-employee-${suffix}`;
const EMPLOYEE_SLUG = `app-read-${suffix.slice(0, 12)}`;
const CONTACT = `Mara Quill ${suffix.slice(0, 8)}`;

let recordId = '';
let issued: { raw: string; tokenId: string; scopes: readonly string[] };

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function cleanup(): Promise<void> {
  await withClient(async (client) => {
    for (const table of ['cross_references', 'tasks', 'projects', 'attention_items', 'action_receipts', 'module_mutation_receipts', 'agent_actions', 'agent_mcp_call_audit',
      'mcp_tokens', 'module_records', 'module_versions', 'module_installations', 'audit_log', 'agent_employees', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_ID]);
    }
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, EMPLOYEE_USER_ID]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
}

const text = (result: ToolResult) => result.content.map((c) => c.text).join('');

/** Each App read tool with arguments that would read the seeded contact. */
function readCalls(): Array<[string, Record<string, unknown>]> {
  return [
    ['module_list', {}],
    ['module_schema_get', { module_id: 'com.deft.contacts' }],
    ['module_record_search', { query: CONTACT }],
    ['module_record_query', { module_id: 'com.deft.contacts', collection_key: 'contacts' }],
    ['module_record_get', { record_id: recordId }],
    ['module_record_incoming', { record_id: recordId }],
    ['module_record_latest_related', { record_id: recordId }],
    ['module_record_task_links', { record_id: recordId }],
  ];
}

function employeeContext(scopes: string[] | undefined, tokenId: string | undefined): ToolContext {
  return {
    org_id: ORG_ID,
    employee_id: EMPLOYEE_ID,
    employee_slug: EMPLOYEE_SLUG,
    trust_level: 'standard',
    ...(tokenId ? { token_id: tokenId } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

before(async () => {
  if (!url) return;
  await cleanup().catch(() => undefined);
  await withClient(async (client) => {
    await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [ORG_ID, 'Quill Freight', `quill-${suffix.slice(0, 12)}`]);
    await client.query(
      `INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, 'Ines Ward', true), ($3, $4, 'Ledger', true)`,
      [OWNER_ID, `ines-${suffix}@example.test`, EMPLOYEE_USER_ID, `ledger-${suffix}@example.test`],
    );
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'owner', true)`,
      [randomUUID(), ORG_ID, OWNER_ID]);
    await client.query(
      `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         max_daily_actions, daily_action_count, is_byoa, is_active, created_by)
       VALUES ($1, $2, $3, 'Ledger', $4, 'custom', 'Made-up agent.', 'standard', 50, 0, true, true, $5)`,
      [EMPLOYEE_ID, ORG_ID, EMPLOYEE_USER_ID, EMPLOYEE_SLUG, OWNER_ID],
    );
  });
  const owner = humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  const installation = await installBundledModule(owner, 'contacts');
  await updateModuleInstallation(owner, 'contacts', { agent_access: 'read' });
  const created = await createModuleRecord(owner, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: CONTACT },
    relations: {},
    expected_manifest_digest: installation.manifest_digest,
    idempotency_key: `seed-${suffix}`,
  });
  recordId = created.record!.id;
  issued = await issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: EMPLOYEE_ID, bcryptRounds: 4 });
});

after(async () => {
  if (url) await cleanup();
  await closeDb();
});

test('an issued employee key carries read:modules and reads Apps as before', async () => {
  assert.ok(issued.scopes.includes('read:modules'));
  const ctx = employeeContext([...issued.scopes], issued.tokenId);
  // The tools that need no relation fields; module_record_task_links also needs read:tasks.
  const plain = new Set(['module_list', 'module_schema_get', 'module_record_search', 'module_record_query', 'module_record_get']);
  for (const [name, args] of readCalls().filter(([name]) => plain.has(name))) {
    const result = await MODULE_MCP_READ_TOOLS[name]!({ caller_employee_slug: EMPLOYEE_SLUG, ...args }, ctx);
    assert.notEqual(result.isError, true, `${name}: ${text(result)}`);
  }
  const got = await MODULE_MCP_READ_TOOLS.module_record_get!({ caller_employee_slug: EMPLOYEE_SLUG, record_id: recordId }, ctx);
  assert.match(text(got), new RegExp(CONTACT));
});

test('a key with its own token row and no read:modules gets no App read, and the answer names the scope', async () => {
  for (const scopes of [[], ['read:tasks'], ['write:modules'], ['read:apps', 'invoke:apps'], ['read:workspace', 'read:wiki', 'read:tasks']]) {
    const ctx = employeeContext(scopes, issued.tokenId);
    for (const [name, args] of readCalls()) {
      const result = await MODULE_MCP_READ_TOOLS[name]!({ caller_employee_slug: EMPLOYEE_SLUG, ...args }, ctx);
      assert.equal(result.isError, true, `${name} with ${JSON.stringify(scopes)}: ${text(result)}`);
      assert.match(text(result), /read:modules/, `${name} with ${JSON.stringify(scopes)}`);
      assert.doesNotMatch(text(result), new RegExp(CONTACT));
    }
  }
});

test('through the MCP endpoint, the key reads with read:modules and is refused once its row loses it', async () => {
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await app.request('/api/mcp/v1/tools/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${issued.raw}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: { caller_employee_slug: EMPLOYEE_SLUG, ...args } }),
    });
    assert.equal(response.status, 200);
    return await response.json() as ToolResult;
  };
  const allowed = await call('module_record_get', { record_id: recordId });
  assert.notEqual(allowed.isError, true, text(allowed));
  assert.match(text(allowed), new RegExp(CONTACT));
  await withClient((client) => client.query(
    `UPDATE mcp_tokens SET scopes = array_remove(scopes, 'read:modules') WHERE id = $1 AND org_id = $2`, [issued.tokenId, ORG_ID]));
  try {
    for (const [name, args] of [['module_list', {}], ['module_record_get', { record_id: recordId }], ['module_record_search', { query: CONTACT }]] as const) {
      const refused = await call(name, args);
      assert.equal(refused.isError, true, `${name}: ${text(refused)}`);
      assert.match(text(refused), /read:modules/);
      assert.doesNotMatch(text(refused), new RegExp(CONTACT));
    }
  } finally {
    await withClient((client) => client.query(
      `UPDATE mcp_tokens SET scopes = array_append(scopes, 'read:modules') WHERE id = $1 AND org_id = $2`, [issued.tokenId, ORG_ID]));
  }
});

test('a key from before token rows, and an in-process call, read Apps as before', async () => {
  // In-process callers pass no scopes; a key with no token row passes [].
  for (const ctx of [employeeContext(undefined, undefined), employeeContext([], undefined)]) {
    const got = await MODULE_MCP_READ_TOOLS.module_record_get!({ caller_employee_slug: EMPLOYEE_SLUG, record_id: recordId }, ctx);
    assert.notEqual(got.isError, true, text(got));
    assert.match(text(got), new RegExp(CONTACT));
  }
  // Through the endpoint: a bearer that matches only agent_employees.mcp_token_hash.
  const legacy = `legacy-${randomUUID()}-${randomUUID()}`;
  const previous = await withClient(async (client) => {
    const row = await client.query('SELECT mcp_token_hash FROM agent_employees WHERE id = $1', [EMPLOYEE_ID]);
    await client.query('UPDATE agent_employees SET mcp_token_hash = $1 WHERE id = $2 AND org_id = $3',
      [await bcrypt.hash(legacy, 4), EMPLOYEE_ID, ORG_ID]);
    return row.rows[0].mcp_token_hash as string | null;
  });
  try {
    const app = new Hono();
    app.route('/api/mcp/v1', mcpServerV1Routes);
    const response = await app.request('/api/mcp/v1/tools/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${legacy}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'module_record_get', arguments: { caller_employee_slug: EMPLOYEE_SLUG, record_id: recordId } }),
    });
    assert.equal(response.status, 200);
    const result = await response.json() as ToolResult;
    assert.notEqual(result.isError, true, text(result));
    assert.match(text(result), new RegExp(CONTACT));
  } finally {
    await withClient((client) => client.query('UPDATE agent_employees SET mcp_token_hash = $1 WHERE id = $2', [previous, EMPLOYEE_ID]));
  }
});

test('a linked task must be visible to all readers before pagination and citations', async () => {
  const allowedProject = randomUUID();
  const resource_id = `module_record:${recordId}`;
  await withClient(async client => {
    for (const [prefix, project] of [['HID', randomUUID()], ['VIS', allowedProject]] as const) {
      const task = randomUUID();
      await client.query(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $3)`, [project, ORG_ID, prefix]);
      await client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, $4, $5)`,
        [task, ORG_ID, project, `linked-${prefix}`, OWNER_ID]);
      await client.query(`INSERT INTO cross_references (id, org_id, source_type, source_id, target_type, target_id, created_by)
        VALUES ($1, $2, 'module_record', $3, 'task', $4, $5)`, [`${prefix}-${suffix}`, ORG_ID, resource_id, task, OWNER_ID]);
    }
  });
  const ctx = employeeContext(['read:modules', 'read:tasks'], issued.tokenId);
  const read = () => MODULE_MCP_READ_TOOLS.module_record_task_links!({ resource_id, limit: 1 }, ctx);
  assert.match(text(await read()), /linked-HID/);
  ctx.room = { lookups: 'members', audience: { orgId: ORG_ID, conversationId: 'room', askerId: EMPLOYEE_USER_ID,
    readerIds: [EMPLOYEE_USER_ID, OWNER_ID], narrowReaderIds: [], shared: true, agentProjectScopes: [[allowedProject]] } };
  const result = await read();
  assert.match(text(result), /linked-VIS/);
  assert.doesNotMatch(text(result), /linked-HID/);
  assert.equal(JSON.parse(result.content[0]!.text).next_offset, null);
});

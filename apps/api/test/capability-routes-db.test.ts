import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { mcpClientManager, type MCPToolDiscovery } from '@deft/mcp';
import { agentEmployees, mcpConnections, mcpToolOverrides } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import {
  getExecutableMcpConnection,
  getMCPToolsForAgent,
  parseMCPToolName,
} from '../src/lib/mcp-tools.js';
import { mcpConnectionRoutes } from '../src/routes/mcp-connections.js';

const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';
const OTHER_ORG_ID = '760b7a2b-a4ce-4b75-897c-c86d8e5d8047';
const USER_ID = 'd4f985f6-6c37-4102-a7e8-32e22cfbe962';
const CONNECTION_ID = `phase2-capability-route-${process.pid}`;

const app = new Hono();
let requestOrgId = ORG_ID;
app.use('*', async (c, next) => {
  c.set('user', {
    id: USER_ID,
    email: 'maneek@test.com',
    org_id: requestOrgId,
    role: 'owner',
  });
  return next();
});
app.route('/api/mcp-connections', mcpConnectionRoutes);

const discovered: MCPToolDiscovery = {
  tools: [{
    name: 'mcp__phase2-route__read_status',
    originalName: 'read_status',
    description: 'Read status',
    inputSchema: { type: 'object', properties: {} },
    connectionId: CONNECTION_ID,
    connectionSlug: 'phase2-route',
    isWrite: false,
    approvalTier: 'auto-execute',
    annotations: { readOnlyHint: true },
    rawTool: {
      name: 'read_status',
      description: 'Read status',
      inputSchema: { type: 'object', properties: {} },
    },
  }],
  providerTools: [{
    name: 'read_status',
    description: 'Read status',
    inputSchema: { type: 'object', properties: {} },
  }],
};

before(async () => {
  await db.insert(mcpConnections).values({
    id: CONNECTION_ID,
    org_id: ORG_ID,
    name: 'Phase 2 Route Provider',
    slug: 'phase2-route',
    server_url: 'https://phase2-route.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    default_trust_tier: 'full',
    created_by: USER_ID,
  }).onConflictDoNothing();
});

after(async () => {
  await db.delete(mcpConnections).where(eq(mcpConnections.id, CONNECTION_ID));
});

test('admin test mode preserves response and compatibility-cache writes', async (t) => {
  const original = mcpClientManager.testToolDiscovery;
  let calls = 0;
  mcpClientManager.testToolDiscovery = async (config) => {
    calls++;
    assert.equal(config.connectionId, CONNECTION_ID);
    assert.equal(config.orgId, ORG_ID);
    return discovered;
  };
  t.after(() => { mcpClientManager.testToolDiscovery = original; });

  const response = await app.request(`/api/mcp-connections/${CONNECTION_ID}/test`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    success: true,
    tools_count: 1,
    tools: discovered.tools,
  });
  assert.equal(calls, 1);

  const [stored] = await db.select().from(mcpConnections)
    .where(eq(mcpConnections.id, CONNECTION_ID)).limit(1);
  assert.deepEqual(stored?.tools_cache, discovered.tools);
  assert.ok(stored?.tools_cached_at);
  assert.ok(stored?.last_connected_at);
  assert.equal(stored?.connection_error, null);
});

test('admin refresh mode preserves response and compatibility-cache writes', async (t) => {
  const original = mcpClientManager.discoverToolDiscovery;
  let calls = 0;
  mcpClientManager.discoverToolDiscovery = async (config, receivedOverrides) => {
    calls++;
    assert.equal(config.connectionId, CONNECTION_ID);
    assert.deepEqual(receivedOverrides, []);
    return discovered;
  };
  t.after(() => { mcpClientManager.discoverToolDiscovery = original; });

  const response = await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    success: true,
    tools_count: 1,
    tools: discovered.tools,
  });
  assert.equal(calls, 1);

  const [stored] = await db.select().from(mcpConnections)
    .where(eq(mcpConnections.id, CONNECTION_ID)).limit(1);
  assert.deepEqual(stored?.tools_cache, discovered.tools);
  assert.ok(stored?.tools_cached_at);
  assert.ok(stored?.last_connected_at);
  assert.equal(stored?.connection_error, null);
});

test('admin discovery failure retains the 502/error persistence contract', async (t) => {
  const original = mcpClientManager.discoverToolDiscovery;
  mcpClientManager.discoverToolDiscovery = async () => {
    throw new Error('phase2 provider unavailable');
  };
  t.after(() => { mcpClientManager.discoverToolDiscovery = original; });

  const response = await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    success: false,
    error: 'phase2 provider unavailable',
  });

  const [stored] = await db.select({ connection_error: mcpConnections.connection_error })
    .from(mcpConnections).where(eq(mcpConnections.id, CONNECTION_ID)).limit(1);
  assert.equal(stored?.connection_error, 'phase2 provider unavailable');
});

test('admin discovery cannot resolve another organization provider', async (t) => {
  const original = mcpClientManager.testToolDiscovery;
  let calls = 0;
  mcpClientManager.testToolDiscovery = async () => {
    calls++;
    return discovered;
  };
  t.after(() => { mcpClientManager.testToolDiscovery = original; });
  requestOrgId = OTHER_ORG_ID;
  t.after(() => { requestOrgId = ORG_ID; });

  const response = await app.request(`/api/mcp-connections/${CONNECTION_ID}/test`, { method: 'POST' });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Connection not found', code: 'NOT_FOUND' });
  assert.equal(calls, 0);
});

function jsonRequest(path: string, method: 'POST' | 'PUT', body: unknown) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('one-field tool override PUT keeps the other setting, honours explicit null and false, and refuses empty body', async (t) => {
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  t.after(async () => {
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
  });

  // First write with only the switch
  const disableRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    is_disabled: true,
  });
  assert.equal(disableRes.status, 201);
  const disabledRow = await disableRes.json() as any;
  assert.equal(disabledRow.tool_name, 'read_status');
  assert.equal(disabledRow.is_disabled, true);
  assert.equal(disabledRow.trust_tier_override, null);

  // Changing approval keeps the tool switched off
  const tierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    trust_tier_override: 'quick',
  });
  assert.equal(tierRes.status, 200);
  const tieredRow = await tierRes.json() as any;
  assert.equal(tieredRow.is_disabled, true);
  assert.equal(tieredRow.trust_tier_override, 'quick');

  // Switching the tool back on (explicit false) keeps the approval setting
  const enableRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    is_disabled: false,
  });
  assert.equal(enableRes.status, 200);
  const enabledRow = await enableRes.json() as any;
  assert.equal(enabledRow.is_disabled, false);
  assert.equal(enabledRow.trust_tier_override, 'quick');

  // Explicit null resets approval to the default while keeping the switch
  await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    is_disabled: true,
  });
  const resetTierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    trust_tier_override: null,
  });
  assert.equal(resetTierRes.status, 200);
  const resetRow = await resetTierRes.json() as any;
  assert.equal(resetRow.is_disabled, true);
  assert.equal(resetRow.trust_tier_override, null);

  // Empty body changes nothing on an existing or missing override
  const emptyExisting = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {});
  assert.equal(emptyExisting.status, 400);
  assert.equal((await emptyExisting.json() as any).code, 'VALIDATION_ERROR');

  const emptyMissing = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/untouched_tool`, 'PUT', {});
  assert.equal(emptyMissing.status, 400);
  assert.equal((await emptyMissing.json() as any).code, 'VALIDATION_ERROR');

  const [stillDisabled] = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    eq(mcpToolOverrides.tool_name, 'read_status'),
  ));
  assert.equal(stillDisabled?.is_disabled, true);
  assert.equal(stillDisabled?.trust_tier_override, null);

  const untouchedRows = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    eq(mcpToolOverrides.tool_name, 'untouched_tool'),
  ));
  assert.equal(untouchedRows.length, 0);

  // First write with only approval defaults is_disabled to false
  const firstTierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/tier_first_tool`, 'PUT', {
    trust_tier_override: 'auto',
  });
  assert.equal(firstTierRes.status, 201);
  const firstTierRow = await firstTierRes.json() as any;
  assert.equal(firstTierRow.trust_tier_override, 'auto');
  assert.equal(firstTierRow.is_disabled, false);
});

test('legacy double override rows merge strictly on GET /:id and collapse to one row on PUT', async (t) => {
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  t.after(async () => {
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
  });

  // Insert looser short-name row first and stricter prefixed row second
  await db.insert(mcpToolOverrides).values([
    {
      org_id: ORG_ID,
      mcp_connection_id: CONNECTION_ID,
      tool_name: 'legacy_alpha',
      trust_tier_override: 'auto',
      is_disabled: false,
    },
    {
      org_id: ORG_ID,
      mcp_connection_id: CONNECTION_ID,
      tool_name: 'mcp__phase2-route__legacy_alpha',
      trust_tier_override: 'full',
      is_disabled: true,
    },
    {
      org_id: ORG_ID,
      mcp_connection_id: CONNECTION_ID,
      tool_name: 'legacy_beta',
      trust_tier_override: 'quick',
      is_disabled: false,
    },
    {
      org_id: ORG_ID,
      mcp_connection_id: CONNECTION_ID,
      tool_name: 'mcp__phase2-route__legacy_beta',
      trust_tier_override: null,
      is_disabled: true,
    },
  ]);

  // GET /:id merges duplicates with the stricter policy so Settings never sees the looser row
  const detailRes = await app.request(`/api/mcp-connections/${CONNECTION_ID}`, { method: 'GET' });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json() as { tool_overrides: Array<{ tool_name: string; trust_tier_override: string | null; is_disabled: boolean }> };
  const alphaOverrides = detail.tool_overrides.filter((o) => o.tool_name === 'legacy_alpha');
  assert.equal(alphaOverrides.length, 1);
  assert.equal(alphaOverrides[0]?.trust_tier_override, 'full');
  assert.equal(alphaOverrides[0]?.is_disabled, true);

  // One-field switch PUT keeps stricter merged approval and collapses to one row
  const alphaPut = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/legacy_alpha`, 'PUT', {
    is_disabled: false,
  });
  assert.equal(alphaPut.status, 200);
  const alphaSaved = await alphaPut.json() as any;
  assert.equal(alphaSaved.tool_name, 'legacy_alpha');
  assert.equal(alphaSaved.trust_tier_override, 'full');
  assert.equal(alphaSaved.is_disabled, false);

  // One-field approval PUT keeps merged disabled=true and collapses to one row
  const betaPut = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/legacy_beta`, 'PUT', {
    trust_tier_override: 'auto',
  });
  assert.equal(betaPut.status, 200);
  const betaSaved = await betaPut.json() as any;
  assert.equal(betaSaved.tool_name, 'legacy_beta');
  assert.equal(betaSaved.trust_tier_override, 'auto');
  assert.equal(betaSaved.is_disabled, true);

  const remaining = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  assert.equal(remaining.length, 2);
  assert.deepEqual(
    remaining.map((r) => ({
      tool_name: r.tool_name,
      trust_tier_override: r.trust_tier_override,
      is_disabled: r.is_disabled,
    })).sort((a, b) => a.tool_name.localeCompare(b.tool_name)),
    [
      { tool_name: 'legacy_alpha', trust_tier_override: 'full', is_disabled: false },
      { tool_name: 'legacy_beta', trust_tier_override: 'auto', is_disabled: true },
    ],
  );
});

test('concurrent one-field PUTs on a tool with no row preserve both settings', async (t) => {
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  t.after(async () => {
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
  });

  for (const toolName of ['concurrent_tool_a', 'concurrent_tool_b', 'concurrent_tool_c']) {
    const [tierRes, switchRes] = await Promise.all([
      jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/${toolName}`, 'PUT', {
        trust_tier_override: 'quick',
      }),
      jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/${toolName}`, 'PUT', {
        is_disabled: true,
      }),
    ]);

    assert.deepEqual([tierRes.status, switchRes.status].sort((a, b) => a - b), [200, 201]);

    const rows = await db.select().from(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
      eq(mcpToolOverrides.tool_name, toolName),
    ));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.trust_tier_override, 'quick');
    assert.equal(rows[0]?.is_disabled, true);
  }
});

test('refresh keeps switched-off tools in tools_cache while hiding and blocking them for agents until re-enabled', async (t) => {
  const employeeId = `phase2-capability-employee-${process.pid}`;
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Route Tool Tester',
    slug: `route-tool-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [CONNECTION_ID],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  let listToolsCalls = 0;
  mcpClientManager.connect = (async () => ({
    listTools: async () => {
      listToolsCalls++;
      return {
        tools: [
          {
            name: 'read_status',
            description: 'Read status',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'purge_items',
            description: 'Purge items',
            inputSchema: { type: 'object', properties: {} },
            annotations: { destructiveHint: true },
          },
        ],
      };
    },
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(CONNECTION_ID);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(CONNECTION_ID);
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
  });

  // Switch off purge_items, then refresh tools
  const disableRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/purge_items`, 'PUT', {
    is_disabled: true,
  });
  assert.equal(disableRes.status, 201);
  const tierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/read_status`, 'PUT', {
    trust_tier_override: 'quick',
  });
  assert.equal(tierRes.status, 201);

  const refreshRes = await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' });
  assert.equal(refreshRes.status, 200);
  const refreshBody = await refreshRes.json() as { tools_count: number; tools: Array<{ originalName: string; approvalTier: string }> };
  assert.equal(refreshBody.tools_count, 2);
  // The approval chosen for a tool goes into the list agents' tools are read from.
  assert.equal(refreshBody.tools.find((tool) => tool.originalName === 'read_status')?.approvalTier, 'quick-approve');
  assert.deepEqual(
    refreshBody.tools.map((tool) => tool.originalName).sort(),
    ['purge_items', 'read_status'],
  );

  // Stored tools_cache retains the disabled tool so Settings can switch it back on
  const [stored] = await db.select({ tools_cache: mcpConnections.tools_cache })
    .from(mcpConnections).where(and(
      eq(mcpConnections.org_id, ORG_ID),
      eq(mcpConnections.id, CONNECTION_ID),
    )).limit(1);
  const cachedNames = ((stored?.tools_cache as Array<{ originalName: string }> | null) ?? [])
    .map((tool) => tool.originalName)
    .sort();
  assert.deepEqual(cachedNames, ['purge_items', 'read_status']);

  // Warm toolCache: agent discovery does not offer purge_items and execution refuses it
  const warmTools = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.equal(listToolsCalls, 1);
  assert.deepEqual(warmTools.map((tool) => tool.originalName), ['read_status']);
  const warmExec = await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'purge_items', employeeId);
  assert.equal(warmExec.connection, null);
  assert.equal(warmExec.reason, 'operation_unavailable');

  // Cold toolCache: agent discovery still omits purge_items and execution refuses it
  await mcpClientManager.disconnect(CONNECTION_ID);
  const coldTools = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.equal(listToolsCalls, 2);
  assert.deepEqual(coldTools.map((tool) => tool.originalName), ['read_status']);
  const coldExec = await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'purge_items', employeeId);
  assert.equal(coldExec.connection, null);
  assert.equal(coldExec.reason, 'operation_unavailable');

  // Switching purge_items back on restores it for agents
  const enableRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/purge_items`, 'PUT', {
    is_disabled: false,
  });
  assert.equal(enableRes.status, 200);
  const restoredTools = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(
    restoredTools.map((tool) => tool.originalName).sort(),
    ['purge_items', 'read_status'],
  );
  const restoredExec = await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'purge_items', employeeId);
  assert.equal(restoredExec.connection?.id, CONNECTION_ID);
});

test('non-Latin connection names get distinct non-empty slugs and blank names return 400', async (t) => {
  const createdIds: string[] = [];
  await db.delete(mcpConnections).where(and(
    eq(mcpConnections.org_id, ORG_ID),
    inArray(mcpConnections.name, ['日本語ツール', '別のツール', '新しい名前']),
  ));
  t.after(async () => {
    if (createdIds.length > 0) {
      await db.delete(mcpConnections).where(and(
        eq(mcpConnections.org_id, ORG_ID),
        inArray(mcpConnections.id, createdIds),
      ));
    }
  });

  // Spaces-only name is refused
  const blankRes = await jsonRequest('/api/mcp-connections', 'POST', {
    name: '   ',
    transport: 'streamable-http',
    server_url: 'https://script-blank.example.test/mcp',
  });
  assert.equal(blankRes.status, 400);
  assert.equal((await blankRes.json() as any).code, 'VALIDATION_ERROR');

  // Two distinct non-Latin names both succeed with distinct, parseable slugs
  const firstRes = await jsonRequest('/api/mcp-connections', 'POST', {
    name: '日本語ツール',
    transport: 'streamable-http',
    server_url: 'https://script-a.example.test/mcp',
  });
  assert.equal(firstRes.status, 201);
  const first = await firstRes.json() as { id: string; name: string; slug: string };
  createdIds.push(first.id);
  assert.equal(first.name, '日本語ツール');
  assert.match(first.slug, /^[a-z0-9][a-z0-9-]*$/);
  assert.deepEqual(parseMCPToolName(`mcp__${first.slug}__ping`), {
    connectionSlug: first.slug,
    toolName: 'ping',
  });

  const secondRes = await jsonRequest('/api/mcp-connections', 'POST', {
    name: '別のツール',
    transport: 'streamable-http',
    server_url: 'https://script-b.example.test/mcp',
  });
  assert.equal(secondRes.status, 201);
  const second = await secondRes.json() as { id: string; name: string; slug: string };
  createdIds.push(second.id);
  assert.equal(second.name, '別のツール');
  assert.match(second.slug, /^[a-z0-9][a-z0-9-]*$/);
  assert.notEqual(second.slug, first.slug);

  // Renaming keeps the created slug stable and still refuses blank names
  const blankRename = await jsonRequest(`/api/mcp-connections/${first.id}`, 'PUT', { name: ' \t ' });
  assert.equal(blankRename.status, 400);
  const renameRes = await jsonRequest(`/api/mcp-connections/${first.id}`, 'PUT', { name: '新しい名前' });
  assert.equal(renameRes.status, 200);
  const renamed = await renameRes.json() as { name: string; slug: string };
  assert.equal(renamed.name, '新しい名前');
  assert.equal(renamed.slug, first.slug);
});

test('tools whose own name starts with mcp__ switch and set approval independently of plain siblings', async (t) => {
  const employeeId = `prefixed-tool-employee-${process.pid}`;
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Prefixed Tool Tester',
    slug: `prefixed-tool-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [CONNECTION_ID],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: 'mcp__odd__tool', description: 'Prefixed tool', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool', description: 'Plain tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(CONNECTION_ID);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(CONNECTION_ID);
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
  });

  const refreshRes = await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' });
  assert.equal(refreshRes.status, 200);

  // Switch off mcp__odd__tool through the route: saved prefixed, answered and listed plain-to-connection
  const disableOddRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    is_disabled: true,
  });
  assert.equal(disableOddRes.status, 201);
  const disabledOdd = await disableOddRes.json() as { tool_name: string; is_disabled: boolean; trust_tier_override: string | null };
  assert.equal(disabledOdd.tool_name, 'mcp__odd__tool');
  assert.equal(disabledOdd.is_disabled, true);

  const storedAfterDisable = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  assert.equal(storedAfterDisable.length, 1);
  assert.equal(storedAfterDisable[0]?.tool_name, 'mcp__phase2-route__mcp__odd__tool');
  assert.equal(storedAfterDisable[0]?.is_disabled, true);

  const detailRes = await app.request(`/api/mcp-connections/${CONNECTION_ID}`, { method: 'GET' });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json() as { tool_overrides: Array<{ tool_name: string; is_disabled: boolean; trust_tier_override: string | null }> };
  assert.deepEqual(
    detail.tool_overrides.map((o) => ({ tool_name: o.tool_name, is_disabled: o.is_disabled })),
    [{ tool_name: 'mcp__odd__tool', is_disabled: true }],
  );

  // mcp__odd__tool is hidden and refused while plain tool stays offered and allowed
  const offeredAfterOddOff = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfterOddOff.map((tool) => tool.originalName), ['tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'mcp__odd__tool', employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).connection?.id, CONNECTION_ID);

  // Approval setting on mcp__odd__tool is carried by the offered tool once switched back on
  const tierOddRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    trust_tier_override: 'quick',
  });
  assert.equal(tierOddRes.status, 200);
  const tieredOdd = await tierOddRes.json() as { tool_name: string; is_disabled: boolean; trust_tier_override: string | null };
  assert.equal(tieredOdd.tool_name, 'mcp__odd__tool');
  assert.equal(tieredOdd.is_disabled, true);
  assert.equal(tieredOdd.trust_tier_override, 'quick');

  const enableOddRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    is_disabled: false,
  });
  assert.equal(enableOddRes.status, 200);
  const offeredWithTier = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.equal(offeredWithTier.find((tool) => tool.originalName === 'mcp__odd__tool')?.approvalTier, 'quick-approve');
  assert.equal(offeredWithTier.find((tool) => tool.originalName === 'mcp__odd__tool')?.approvalTierMapped, 'quick');
  assert.equal(offeredWithTier.find((tool) => tool.originalName === 'tool')?.approvalTier, 'full-review');

  // The other way round: switching off plain tool keeps mcp__odd__tool on
  const disablePlainRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/tool`, 'PUT', {
    is_disabled: true,
  });
  assert.equal(disablePlainRes.status, 201);
  assert.equal((await disablePlainRes.json() as { tool_name: string }).tool_name, 'tool');
  const offeredAfterPlainOff = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfterPlainOff.map((tool) => tool.originalName), ['mcp__odd__tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'mcp__odd__tool', employeeId)).connection?.id, CONNECTION_ID);

  // Switch off mcp__odd__tool too, then switch plain tool back on: mcp__odd__tool stays off
  await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', { name_is_original: true, is_disabled: true });
  await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/tool`, 'PUT', { is_disabled: false });
  const offeredAfterPlainOn = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfterPlainOn.map((tool) => tool.originalName), ['tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).connection?.id, CONNECTION_ID);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'mcp__odd__tool', employeeId)).reason, 'operation_unavailable');

  // A hand-made full name reaches the same mcp__odd__tool row as the page's name
  const fullNameRes = await jsonRequest(
    `/api/mcp-connections/${CONNECTION_ID}/tools/mcp__phase2-route__mcp__odd__tool`,
    'PUT',
    { is_disabled: false },
  );
  assert.equal(fullNameRes.status, 200);
  const fullNameSaved = await fullNameRes.json() as { tool_name: string; is_disabled: boolean; trust_tier_override: string | null };
  assert.equal(fullNameSaved.tool_name, 'mcp__odd__tool');
  assert.equal(fullNameSaved.is_disabled, false);
  assert.equal(fullNameSaved.trust_tier_override, 'quick');

  const finalRows = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  assert.deepEqual(
    finalRows.map((r) => r.tool_name).sort(),
    ['mcp__phase2-route__mcp__odd__tool', 'tool'],
  );
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'mcp__odd__tool', employeeId)).connection?.id, CONNECTION_ID);
});

test('connection whose slug matches the tool prefix keeps mcp__odd__tool and tool separate', async (t) => {
  const oddConnectionId = `odd-slug-conn-${process.pid}`;
  const employeeId = `odd-slug-employee-${process.pid}`;
  const slug = `odd-${process.pid}`;
  const own = `mcp__${slug}__tool`;
  await db.insert(mcpConnections).values({
    id: oddConnectionId,
    org_id: ORG_ID,
    name: 'Odd Prefix Provider',
    slug,
    server_url: 'https://odd-prefix.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    default_trust_tier: 'full',
    created_by: USER_ID,
  });
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Odd Slug Tester',
    slug: `odd-slug-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [oddConnectionId],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: own, description: 'Prefixed tool', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool', description: 'Plain tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(oddConnectionId);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(oddConnectionId);
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
    await db.delete(mcpConnections).where(and(
      eq(mcpConnections.org_id, ORG_ID),
      eq(mcpConnections.id, oddConnectionId),
    ));
  });

  const refreshRes = await app.request(`/api/mcp-connections/${oddConnectionId}/refresh-tools`, { method: 'POST' });
  assert.equal(refreshRes.status, 200);

  const disableRes = await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/${own}`, 'PUT', {
    name_is_original: true,
    is_disabled: true,
  });
  assert.equal(disableRes.status, 201);
  assert.equal((await disableRes.json() as { tool_name: string }).tool_name, own);

  const stored = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, oddConnectionId),
  ));
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.tool_name, `mcp__${slug}__${own}`);

  const offered = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offered.map((tool) => tool.originalName), ['tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).connection?.id, oddConnectionId);

  // Approval setting applies to the prefixed tool only; hand-made full name reaches the same row
  await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/${own}`, 'PUT', {
    name_is_original: true,
    trust_tier_override: 'auto',
    is_disabled: false,
  });
  const offeredWithTier = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.equal(offeredWithTier.find((tool) => tool.originalName === own)?.approvalTier, 'auto-execute');
  assert.equal(offeredWithTier.find((tool) => tool.originalName === 'tool')?.approvalTier, 'full-review');

  const fullDisableRes = await jsonRequest(
    `/api/mcp-connections/${oddConnectionId}/tools/mcp__${slug}__${own}`,
    'PUT',
    { is_disabled: true },
  );
  assert.equal(fullDisableRes.status, 200);
  assert.equal((await fullDisableRes.json() as { tool_name: string }).tool_name, own);
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['tool']);

  // Switching plain tool off and back on does not switch the prefixed one on
  await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/tool`, 'PUT', { is_disabled: true });
  await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/tool`, 'PUT', { is_disabled: false });
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).reason, 'operation_unavailable');

  // Without the mark the name could mean either tool: neither is changed
  const unclear = await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/${own}`, 'PUT', { is_disabled: false });
  assert.equal(unclear.status, 409);
  assert.equal((await unclear.json() as { code: string }).code, 'AMBIGUOUS_TOOL_NAME');
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['tool']);

  // The mark decides, not the kept tool list: an old page cannot reach the other tool
  await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/tool`, 'PUT', { is_disabled: true });
  await db.update(mcpConnections).set({ tools_cache: [] }).where(eq(mcpConnections.id, oddConnectionId));
  const marked = await jsonRequest(`/api/mcp-connections/${oddConnectionId}/tools/${own}`, 'PUT', { name_is_original: true, is_disabled: false });
  assert.equal(marked.status, 200);
  assert.equal((await marked.json() as { tool_name: string }).tool_name, own);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');
});

test('switching off a prefixed tool on one connection leaves the same tool on another connection enabled', async (t) => {
  const connAId = `twin-conn-a-${process.pid}`;
  const connBId = `twin-conn-b-${process.pid}`;
  const slugA = `twin-a-${process.pid}`;
  const slugB = `twin-b-${process.pid}`;
  const employeeId = `twin-tool-employee-${process.pid}`;

  await db.insert(mcpConnections).values([
    {
      id: connAId,
      org_id: ORG_ID,
      name: 'Twin A',
      slug: slugA,
      server_url: 'https://twin-a.example.test/mcp',
      transport: 'streamable-http',
      auth_type: 'none',
      is_active: true,
      default_trust_tier: 'full',
      created_by: USER_ID,
    },
    {
      id: connBId,
      org_id: ORG_ID,
      name: 'Twin B',
      slug: slugB,
      server_url: 'https://twin-b.example.test/mcp',
      transport: 'streamable-http',
      auth_type: 'none',
      is_active: true,
      default_trust_tier: 'full',
      created_by: USER_ID,
    },
  ]);
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Twin Tool Tester',
    slug: `twin-tool-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [connAId, connBId],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: 'mcp__odd__tool', description: 'Shared prefixed tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(connAId);
    await mcpClientManager.disconnect(connBId);
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
    await db.delete(mcpConnections).where(and(
      eq(mcpConnections.org_id, ORG_ID),
      inArray(mcpConnections.id, [connAId, connBId]),
    ));
  });

  assert.equal((await app.request(`/api/mcp-connections/${connAId}/refresh-tools`, { method: 'POST' })).status, 200);
  assert.equal((await app.request(`/api/mcp-connections/${connBId}/refresh-tools`, { method: 'POST' })).status, 200);
  assert.equal(
    (await jsonRequest(`/api/mcp-connections/${connAId}/tools/mcp__odd__tool`, 'PUT', { name_is_original: true, is_disabled: true })).status,
    201,
  );

  const offered = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offered.map((tool) => tool.connectionSlug), [slugB]);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slugA, 'mcp__odd__tool', employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slugB, 'mcp__odd__tool', employeeId)).connection?.id, connBId);
});

test('old earlier-slug disabled override keeps blocking and collapses to one row after page edit', async (t) => {
  const employeeId = `legacy-slug-employee-${process.pid}`;
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Legacy Slug Tester',
    slug: `legacy-slug-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [CONNECTION_ID],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: 'delete_contact', description: 'Delete contact', inputSchema: { type: 'object', properties: {} } },
        { name: 'read_status', description: 'Read status', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(CONNECTION_ID);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(CONNECTION_ID);
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
  });

  assert.equal((await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' })).status, 200);
  await db.insert(mcpToolOverrides).values({
    org_id: ORG_ID,
    mcp_connection_id: CONNECTION_ID,
    tool_name: 'mcp__earlier-slug__delete_contact',
    is_disabled: true,
  });

  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['read_status']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'delete_contact', employeeId)).reason, 'operation_unavailable');

  const updateRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/delete_contact`, 'PUT', {
    trust_tier_override: 'quick',
  });
  assert.equal(updateRes.status, 200);
  const updated = await updateRes.json() as { tool_name: string; is_disabled: boolean; trust_tier_override: string | null };
  assert.equal(updated.tool_name, 'delete_contact');
  assert.equal(updated.is_disabled, true);
  assert.equal(updated.trust_tier_override, 'quick');

  const rows = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.tool_name, 'delete_contact');
  assert.equal(rows[0]?.is_disabled, true);

  // A full name with an earlier slug still switches off the tool it names
  const earlierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__earlier-slug__read_status`, 'PUT', { is_disabled: true });
  assert.equal(earlierRes.status, 201);
  assert.equal((await earlierRes.json() as { tool_name: string }).tool_name, 'read_status');
  assert.deepEqual(await getMCPToolsForAgent(ORG_ID, employeeId), []);
});

test('old plain tool row stays off and untouched when mcp__odd__tool settings change through the page', async (t) => {
  const employeeId = `old-plain-employee-${process.pid}`;
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Old Plain Row Tester',
    slug: `old-plain-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [CONNECTION_ID],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: 'mcp__odd__tool', description: 'Prefixed tool', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool', description: 'Plain tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(CONNECTION_ID);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(CONNECTION_ID);
    await db.delete(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, ORG_ID),
      eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
    ));
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
  });

  assert.equal((await app.request(`/api/mcp-connections/${CONNECTION_ID}/refresh-tools`, { method: 'POST' })).status, 200);
  const [oldToolRow] = await db.insert(mcpToolOverrides).values({
    org_id: ORG_ID,
    mcp_connection_id: CONNECTION_ID,
    tool_name: 'tool',
    trust_tier_override: null,
    is_disabled: true,
  }).returning();
  assert.ok(oldToolRow);

  // Plain tool is off while mcp__odd__tool is offered and allowed
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['mcp__odd__tool']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'mcp__odd__tool', employeeId)).connection?.id, CONNECTION_ID);

  // Save switch off, approval setting, and switch on for mcp__odd__tool through the page
  const offRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    is_disabled: true,
  });
  assert.equal(offRes.status, 201);
  assert.deepEqual(await getMCPToolsForAgent(ORG_ID, employeeId), []);
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).reason, 'operation_unavailable');

  const tierRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    trust_tier_override: 'quick',
  });
  assert.equal(tierRes.status, 200);

  const onRes = await jsonRequest(`/api/mcp-connections/${CONNECTION_ID}/tools/mcp__odd__tool`, 'PUT', {
    name_is_original: true,
    is_disabled: false,
  });
  assert.equal(onRes.status, 200);

  // Plain tool stays off; mcp__odd__tool is offered with its own approval setting
  const offeredAfter = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfter.map((tool) => tool.originalName), ['mcp__odd__tool']);
  assert.equal(offeredAfter[0]?.approvalTier, 'quick-approve');
  assert.equal((await getExecutableMcpConnection(ORG_ID, 'phase2-route', 'tool', employeeId)).reason, 'operation_unavailable');

  // Old plain tool row is untouched and mcp__odd__tool has its own row in the prefixed saved form
  const rows = await db.select().from(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, CONNECTION_ID),
  ));
  assert.equal(rows.length, 2);
  const plainRow = rows.find((row) => row.tool_name === 'tool');
  const prefixedRow = rows.find((row) => row.tool_name === 'mcp__phase2-route__mcp__odd__tool');
  assert.equal(plainRow?.id, oldToolRow.id);
  assert.equal(plainRow?.is_disabled, true);
  assert.equal(plainRow?.trust_tier_override, null);
  assert.ok(prefixedRow);
  assert.notEqual(prefixedRow.id, oldToolRow.id);
  assert.equal(prefixedRow.is_disabled, false);
  assert.equal(prefixedRow.trust_tier_override, 'quick');
});

test('enabled_tools allowlist agrees with switch writes, approval-only updates, discovery, and execution', async (t) => {
  const connId = `allowlist-conn-${process.pid}`;
  const employeeId = `allowlist-employee-${process.pid}`;
  const slug = `allow-${process.pid}`;
  const own = `mcp__${slug}__tool`;
  await db.insert(mcpConnections).values({
    id: connId,
    org_id: ORG_ID,
    name: 'Allowlist Provider',
    slug,
    server_url: 'https://allowlist.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    default_trust_tier: 'full',
    enabled_tools: ['read_only'],
    created_by: USER_ID,
  });
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Allowlist Tester',
    slug: `allowlist-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [connId],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  const originalConnect = mcpClientManager.connect;
  mcpClientManager.connect = (async () => ({
    listTools: async () => ({
      tools: [
        { name: 'read_only', description: 'Read only', inputSchema: { type: 'object', properties: {} } },
        { name: own, description: 'Prefixed sibling', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool', description: 'Plain sibling', inputSchema: { type: 'object', properties: {} } },
        { name: 'extra', description: 'Extra tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }),
    close: async () => {},
  })) as unknown as typeof mcpClientManager.connect;

  await mcpClientManager.disconnect(connId);
  t.after(async () => {
    mcpClientManager.connect = originalConnect;
    await mcpClientManager.disconnect(connId);
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
    await db.delete(mcpConnections).where(and(
      eq(mcpConnections.org_id, ORG_ID),
      eq(mcpConnections.id, connId),
    ));
  });

  assert.equal((await app.request(`/api/mcp-connections/${connId}/refresh-tools`, { method: 'POST' })).status, 200);

  // Only the allowlisted tool starts enabled in discovery and execution
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['read_only']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'read_only', employeeId)).connection?.id, connId);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');

  // Approval-only update on an excluded tool must not switch it or its sibling on
  const tierOnlyRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', {
    name_is_original: true,
    trust_tier_override: 'quick',
  });
  assert.equal(tierOnlyRes.status, 201);
  const afterTierDetail = await (await app.request(`/api/mcp-connections/${connId}`, { method: 'GET' })).json() as {
    enabled_tools: string[] | null;
    tool_overrides: Array<{ tool_name: string; is_disabled: boolean; trust_tier_override: string | null }>;
  };
  assert.deepEqual(afterTierDetail.enabled_tools, ['read_only']);
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['read_only']);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');

  // Unrelated connection update must not switch excluded tools on
  assert.equal((await jsonRequest(`/api/mcp-connections/${connId}`, 'PUT', { name: 'Allowlist Renamed' })).status, 200);
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), ['read_only']);

  // Explicitly enabling mcp__<slug>__tool adds its unambiguous stored form to enabled_tools without enabling plain tool
  const enableOwnRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', {
    name_is_original: true,
    is_disabled: false,
  });
  assert.equal(enableOwnRes.status, 200);
  const afterEnableDetail = await (await app.request(`/api/mcp-connections/${connId}`, { method: 'GET' })).json() as {
    enabled_tools: string[] | null;
    tool_overrides: Array<{ tool_name: string; is_disabled: boolean; trust_tier_override: string | null }>;
  };
  assert.deepEqual(afterEnableDetail.enabled_tools, ['read_only', `mcp__${slug}__${own}`]);
  const offeredAfterEnable = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfterEnable.map((tool) => tool.originalName).sort(), [own, 'read_only'].sort());
  assert.equal(offeredAfterEnable.find((tool) => tool.originalName === own)?.approvalTier, 'quick-approve');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).connection?.id, connId);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');

  // Switching off an allowlisted tool disables it and keeps it off across unrelated connection updates
  assert.equal((await jsonRequest(`/api/mcp-connections/${connId}/tools/read_only`, 'PUT', {
    name_is_original: true,
    is_disabled: true,
  })).status, 201);
  assert.equal((await jsonRequest(`/api/mcp-connections/${connId}`, 'PUT', { default_trust_tier: 'auto' })).status, 200);
  assert.deepEqual((await getMCPToolsForAgent(ORG_ID, employeeId)).map((tool) => tool.originalName), [own]);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'read_only', employeeId)).reason, 'operation_unavailable');

  // Concurrent explicit enables on an allowlist connection preserve both additions
  const [enableToolRes, enableExtraRes] = await Promise.all([
    jsonRequest(`/api/mcp-connections/${connId}/tools/tool`, 'PUT', { name_is_original: true, is_disabled: false }),
    jsonRequest(`/api/mcp-connections/${connId}/tools/extra`, 'PUT', { name_is_original: true, is_disabled: false }),
  ]);
  assert.equal(enableToolRes.status, 201);
  assert.equal(enableExtraRes.status, 201);
  const offeredAfterConcurrent = await getMCPToolsForAgent(ORG_ID, employeeId);
  assert.deepEqual(offeredAfterConcurrent.map((tool) => tool.originalName).sort(), ['extra', own, 'tool'].sort());
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).connection?.id, connId);
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'extra', employeeId)).connection?.id, connId);
});

test('older unmarked prefixed writes refuse when cache is empty or stale instead of changing the other tool', async (t) => {
  const connId = `stale-cache-conn-${process.pid}`;
  const employeeId = `stale-cache-employee-${process.pid}`;
  const slug = `stale-${process.pid}`;
  const own = `mcp__${slug}__tool`;
  await db.insert(mcpConnections).values({
    id: connId,
    org_id: ORG_ID,
    name: 'Stale Cache Provider',
    slug,
    server_url: 'https://stale-cache.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    default_trust_tier: 'full',
    created_by: USER_ID,
  });
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: ORG_ID,
    user_id: USER_ID,
    name: 'Stale Cache Tester',
    slug: `stale-cache-tester-${process.pid}`,
    role: 'custom',
    system_prompt: 'Test employee',
    mcp_connection_ids: [connId],
    disabled_tools: [],
    trust_level: 'standard',
    is_active: true,
    is_deleted: false,
    created_by: USER_ID,
  }).onConflictDoNothing();

  t.after(async () => {
    await mcpClientManager.disconnect(connId);
    await db.delete(agentEmployees).where(and(
      eq(agentEmployees.org_id, ORG_ID),
      eq(agentEmployees.id, employeeId),
    ));
    await db.delete(mcpConnections).where(and(
      eq(mcpConnections.org_id, ORG_ID),
      eq(mcpConnections.id, connId),
    ));
  });

  // Disable plain tool while cache is empty
  assert.equal((await jsonRequest(`/api/mcp-connections/${connId}/tools/tool`, 'PUT', { is_disabled: true })).status, 201);

  // Empty cache (null and []): unmarked prefixed write must refuse instead of enabling plain tool
  for (const cache of [null, []]) {
    await db.update(mcpConnections).set({ tools_cache: cache }).where(eq(mcpConnections.id, connId));
    const res = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', { is_disabled: false });
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { code: string }).code, 'AMBIGUOUS_TOOL_NAME');
    assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');
  }

  // Stale cache that does not list plain tool: unmarked prefixed write must refuse
  await db.update(mcpConnections)
    .set({ tools_cache: [{ name: `mcp__${slug}__other`, originalName: 'other' }] as any })
    .where(eq(mcpConnections.id, connId));
  const missingToolRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', { is_disabled: false });
  assert.equal(missingToolRes.status, 409);
  assert.equal((await missingToolRes.json() as { code: string }).code, 'AMBIGUOUS_TOOL_NAME');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');

  // A stale list can know only the plain sibling. An old request must not
  // enable it or alter its approval, even when both fields are sent together.
  await db.update(mcpConnections)
    .set({ tools_cache: [{ name: own, originalName: 'tool' }] as any })
    .where(eq(mcpConnections.id, connId));
  for (const update of [
    { is_disabled: false }, { trust_tier_override: 'auto' },
    { is_disabled: true, trust_tier_override: 'auto' },
  ]) {
    const refused = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', update);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), {
      code: 'AMBIGUOUS_TOOL_NAME', error: 'Refresh the list of tools and choose again.',
    });
  }
  const unchanged = await db.select({
    name: mcpToolOverrides.tool_name, off: mcpToolOverrides.is_disabled, tier: mcpToolOverrides.trust_tier_override,
  }).from(mcpToolOverrides).where(eq(mcpToolOverrides.mcp_connection_id, connId));
  assert.deepEqual(unchanged, [{ name: 'tool', off: true, tier: null }]);

  // Stale cache listing only plain tool while an override already exists for own: must refuse
  assert.equal((await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', {
    name_is_original: true,
    is_disabled: true,
  })).status, 201);
  await db.update(mcpConnections)
    .set({ tools_cache: [{ name: own, originalName: 'tool' }] as any })
    .where(eq(mcpConnections.id, connId));
  const staleWithOverrideRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', { is_disabled: false });
  assert.equal(staleWithOverrideRes.status, 409);
  assert.equal((await staleWithOverrideRes.json() as { code: string }).code, 'AMBIGUOUS_TOOL_NAME');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, own, employeeId)).reason, 'operation_unavailable');

  // Stale cache listing only plain tool while enabled_tools already names own: must refuse
  await db.delete(mcpToolOverrides).where(and(
    eq(mcpToolOverrides.org_id, ORG_ID),
    eq(mcpToolOverrides.mcp_connection_id, connId),
    eq(mcpToolOverrides.tool_name, `mcp__${slug}__${own}`),
  ));
  await db.update(mcpConnections)
    .set({ enabled_tools: [`mcp__${slug}__${own}`] })
    .where(eq(mcpConnections.id, connId));
  const staleWithAllowlistRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/${own}`, 'PUT', { is_disabled: false });
  assert.equal(staleWithAllowlistRes.status, 409);
  assert.equal((await staleWithAllowlistRes.json() as { code: string }).code, 'AMBIGUOUS_TOOL_NAME');
  assert.equal((await getExecutableMcpConnection(ORG_ID, slug, 'tool', employeeId)).reason, 'operation_unavailable');

  // Legacy cached tool without originalName still resolves unambiguously when no prefixed sibling exists
  await db.update(mcpConnections)
    .set({ enabled_tools: null, tools_cache: [{ name: `mcp__${slug}__legacy_only` }] as any })
    .where(eq(mcpConnections.id, connId));
  const legacyRes = await jsonRequest(`/api/mcp-connections/${connId}/tools/mcp__${slug}__legacy_only`, 'PUT', { is_disabled: true });
  assert.equal(legacyRes.status, 201);
  assert.equal((await legacyRes.json() as { tool_name: string }).tool_name, 'legacy_only');
});

test('whole connection saves require exact names for ambiguous lists and refuse the whole change', async (t) => {
  const name = `List tools ${process.pid}`;
  const slug = `list-tools-${process.pid}`;
  const own = `mcp__${slug}__tool`;
  const request = { name, server_url: 'https://list-tools.example.test/mcp' };
  const list = ['other', own];
  const expected = { code: 'AMBIGUOUS_TOOL_NAME', error: 'Refresh the list of tools and choose again.' };
  const where = and(eq(mcpConnections.org_id, ORG_ID), eq(mcpConnections.slug, slug));
  t.after(async () => { await db.delete(mcpConnections).where(where); });
  const refused = await jsonRequest('/api/mcp-connections', 'POST', { ...request, enabled_tools: list });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), expected);
  assert.equal((await db.select({ id: mcpConnections.id }).from(mcpConnections).where(where)).length, 0);

  const create = await jsonRequest('/api/mcp-connections', 'POST', {
    ...request, enabled_tools: list, enabled_tools_are_original: true,
  });
  assert.equal(create.status, 201);
  const row = await create.json() as { id: string; enabled_tools: string[] };
  const encoded = ['other', `mcp__${slug}__${own}`];
  assert.deepEqual(row.enabled_tools, encoded);
  const path = `/api/mcp-connections/${row.id}`;
  const change = await jsonRequest(path, 'PUT', {
    name: 'Unwanted rename', default_trust_tier: 'auto', is_active: false, enabled_tools: [own],
  });
  assert.equal(change.status, 409);
  assert.deepEqual(await change.json(), expected);
  const read = await db.select({
    name: mcpConnections.name, tier: mcpConnections.default_trust_tier,
    active: mcpConnections.is_active, list: mcpConnections.enabled_tools,
  }).from(mcpConnections).where(where);
  assert.deepEqual(read, [{ name, tier: 'full', active: true, list: encoded }]);
  for (const plain of [['other', 'tool'], [], null]) {
    const saved = await jsonRequest(path, 'PUT', { enabled_tools: plain });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json() as { enabled_tools: unknown }).enabled_tools, plain);
  }
  const exact = await jsonRequest(path, 'PUT', { enabled_tools: [own], enabled_tools_are_original: true });
  assert.equal(exact.status, 200);
  assert.deepEqual((await exact.json() as { enabled_tools: string[] }).enabled_tools, encoded.slice(1));
});

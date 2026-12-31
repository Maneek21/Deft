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

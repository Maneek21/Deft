import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { oauthAuditEvents } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import {
  HERMES_MCP_ENDPOINT_PATH,
  mcpResultProfileForPath,
  mcpServerV1Routes,
  presentMcpToolResult,
} from '../src/routes/mcp-server-v1.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import type { AppIntegrationToolDeclaration } from '../../../packages/app-kit/src/app-integration-tools.js';

after(async () => {
  await closeDb();
});

function sqlTextIncludes(query: unknown, needle: string): boolean {
  if (!query || typeof query !== 'object') return false;
  if ('value' in query && Array.isArray((query as { value: unknown[] }).value)) {
    if ((query as { value: unknown[] }).value.some((v) => typeof v === 'string' && v.includes(needle))) return true;
  }
  if ('queryChunks' in query && Array.isArray((query as { queryChunks: unknown[] }).queryChunks)) {
    return (query as { queryChunks: unknown[] }).queryChunks.some((chunk) => sqlTextIncludes(chunk, needle));
  }
  return false;
}

const MODERN_PROTOCOL_VERSION = '2026-07-28';

function createApp() {
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  app.route(HERMES_MCP_ENDPOINT_PATH, mcpServerV1Routes);
  app.get('/outside-mcp', (c) => c.json({ ok: true }));
  return app;
}

function modernParams(
  params: Record<string, unknown> = {},
  options: {
    protocolVersion?: string;
    includeClientInfo?: boolean;
    includeClientCapabilities?: boolean;
  } = {},
) {
  const protocolVersion = options.protocolVersion ?? MODERN_PROTOCOL_VERSION;
  return {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': protocolVersion,
      ...(options.includeClientInfo === false
        ? {}
        : {
            'io.modelcontextprotocol/clientInfo': {
              name: 'deft-compat-test',
              version: '1.0.0',
            },
          }),
      ...(options.includeClientCapabilities === false
        ? {}
        : { 'io.modelcontextprotocol/clientCapabilities': {} }),
    },
  };
}

async function postJson(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return createApp().request('/api/mcp/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function modernPost(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    protocolVersion?: string;
    headers?: Record<string, string | undefined>;
    includeClientInfo?: boolean;
    includeClientCapabilities?: boolean;
  } = {},
) {
  const protocolVersion = options.protocolVersion ?? MODERN_PROTOCOL_VERSION;
  const headers: Record<string, string> = {
    'MCP-Protocol-Version': protocolVersion,
    'Mcp-Method': method,
  };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) delete headers[name];
    else headers[name] = value;
  }
  return postJson(
    {
      jsonrpc: '2.0',
      id: 'modern-1',
      method,
      params: modernParams(params, {
        protocolVersion,
        includeClientInfo: options.includeClientInfo,
        includeClientCapabilities: options.includeClientCapabilities,
      }),
    },
    headers,
  );
}

test('MCP Origin validation rejects untrusted browser origins without affecting other routes', async () => {
  const app = createApp();
  const rejected = await app.request('/api/mcp/v1/initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example' },
    body: '{}',
  });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json() as any).error.code, 'invalid_origin');

  const allowed = await app.request('/api/mcp/v1/initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' },
    body: '{}',
  });
  assert.equal(allowed.status, 200);

  const outside = await app.request('/outside-mcp', {
    headers: { Origin: 'https://attacker.example' },
  });
  assert.equal(outside.status, 200);
});

test('Hermes result presentation contains Deft failures without changing canonical MCP results', () => {
  const rejected = {
    content: [{ type: 'text' as const, text: 'task_update requires task_id' }],
    isError: true,
  };

  assert.equal(mcpResultProfileForPath('/api/mcp/v1'), 'canonical');
  assert.equal(mcpResultProfileForPath(HERMES_MCP_ENDPOINT_PATH), 'hermes');
  assert.equal(
    mcpResultProfileForPath(`${HERMES_MCP_ENDPOINT_PATH}/tools/call`),
    'hermes',
  );
  assert.equal(
    mcpResultProfileForPath('/api/mcp/hermes/v10'),
    'canonical',
  );

  assert.equal(presentMcpToolResult(rejected, 'canonical'), rejected);
  const presented = presentMcpToolResult(rejected, 'hermes') as any;
  assert.equal(presented.isError, undefined);
  assert.equal(Object.hasOwn(presented, 'error'), false);
  assert.match(presented.content[0].text, /^DEFT_TOOL_FAILED:/);
  assert.deepEqual(presented.structuredContent, {
    schema: 'deft.tool_outcome.v1',
    deft_status: 'failed',
    code: 'DEFT_TOOL_FAILED',
    message: 'task_update requires task_id',
    retryable: false,
    outcome_confirmed: false,
  });

  const succeeded = {
    content: [{ type: 'text' as const, text: '{"ok":true}' }],
    isError: false,
  };
  assert.equal(presentMcpToolResult(succeeded, 'hermes'), succeeded);
});

test('Hermes compatibility endpoint exposes the same MCP initialize contract', async () => {
  const response = await createApp().request(HERMES_MCP_ENDPOINT_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'hermes-init',
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'stock-hermes', version: '0.20.5' },
        capabilities: {},
      },
    }),
  });

  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.result.serverInfo.name, 'deft-mcp');
  assert.equal(body.result.protocolVersion, '2025-11-25');
});

test('single-endpoint MCP rejects non-JSON request media types', async () => {
  const response = await createApp().request('/api/mcp/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(response.status, 415);
  assert.equal((await response.json() as any).error.code, 'unsupported_media_type');
});

test('legacy JSON-RPC initialize negotiates a supported legacy version without modern fields', async () => {
  const response = await postJson({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'legacy-test', version: '1.0.0' },
      capabilities: {},
    },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.result.protocolVersion, '2025-11-25');
  assert.equal(body.result.serverInfo.name, 'deft-mcp');
  assert.equal(body.result.resultType, undefined);
  assert.equal(body.result._meta, undefined);
});

test('legacy initialize counter-offers the newest supported legacy version', async () => {
  const response = await postJson({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2023-01-01', capabilities: {}, clientInfo: {} },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).result.protocolVersion, '2025-11-25');
});

test('legacy notifications/initialized remains a response-free accepted notification', async () => {
  const response = await postJson({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});

test('an older client whose connection tool adds the routing headers is answered as before', async () => {
  const send = (method: string, headers: Record<string, string>, params?: Record<string, unknown>) => postJson(
    { jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: 4 }), method, ...(params ? { params } : {}) }, headers,
  );
  const initialize = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'older-client', version: '1.0.0' } };

  const started = await send('initialize', { 'Mcp-Method': 'initialize' }, initialize);
  assert.equal(started.status, 200);
  const { result } = await started.json() as any;
  assert.equal(result.protocolVersion, '2025-11-25');
  assert.equal(result.resultType, undefined);
  assert.equal((await send('notifications/initialized', { 'Mcp-Method': 'notifications/initialized', 'MCP-Protocol-Version': '2025-11-25' })).status, 202);

  // Tools need a key, so an answer about the key is an answer to the request itself.
  const call = { name: 'platform_context', arguments: {} };
  for (const [method, headers, params] of [
    ['tools/list', { 'Mcp-Method': 'tools/list' }, {}],
    ['tools/call', { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'platform_context' }, call],
  ] as const) {
    assert.equal((await send(method, { ...headers, 'MCP-Protocol-Version': '2025-11-25' }, params)).status, 401, method);
  }

  // A header that names another request is refused for an older client too.
  for (const [method, headers, params] of [
    ['initialize', { 'Mcp-Method': 'tools/list' }, initialize],
    ['tools/call', { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'task_query' }, call],
  ] as const) {
    const refused = await send(method, { ...headers }, params);
    assert.equal(refused.status, 400, method);
    assert.equal((await refused.json() as any).error.code, -32020);
  }
});

test('server/discover advertises modern support and stamps complete private metadata', async () => {
  const response = await modernPost('server/discover');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.result.resultType, 'complete');
  assert.deepEqual(body.result.supportedVersions, [MODERN_PROTOCOL_VERSION]);
  assert.deepEqual(body.result.capabilities, { tools: {} });
  assert.equal(body.result.ttlMs, 0);
  assert.equal(body.result.cacheScope, 'private');
  assert.equal(body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'deft-mcp');
  assert.equal(body.result._meta['io.modelcontextprotocol/serverInfo'].version, '1.0.0');
});

test('modern clientInfo is optional but clientCapabilities remains required', async () => {
  const withoutInfo = await modernPost('server/discover', {}, { includeClientInfo: false });
  assert.equal(withoutInfo.status, 200);

  const withoutCapabilities = await modernPost('server/discover', {}, {
    includeClientCapabilities: false,
  });
  assert.equal(withoutCapabilities.status, 400);
  assert.equal((await withoutCapabilities.json() as any).error.code, -32602);
});

test('modern requests require a protocol header matching request metadata', async () => {
  const missingHeader = await modernPost('server/discover', {}, {
    headers: { 'MCP-Protocol-Version': undefined },
  });
  assert.equal(missingHeader.status, 400);
  assert.equal((await missingHeader.json() as any).error.code, -32020);

  const mismatch = await postJson(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'server/discover',
      params: modernParams({}, { protocolVersion: MODERN_PROTOCOL_VERSION }),
    },
    {
      'MCP-Protocol-Version': '2026-01-01',
      'Mcp-Method': 'server/discover',
    },
  );
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json() as any).error.code, -32020);
});

test('modern requests reject mismatched routing headers with HeaderMismatch', async () => {
  const methodMismatch = await modernPost('server/discover', {}, {
    headers: { 'Mcp-Method': 'tools/list' },
  });
  assert.equal(methodMismatch.status, 400);
  assert.equal((await methodMismatch.json() as any).error.code, -32020);

  const missingName = await modernPost(
    'tools/call',
    { name: 'platform_context', arguments: {} },
  );
  assert.equal(missingName.status, 400);
  assert.equal((await missingName.json() as any).error.code, -32020);

  const nameMismatch = await modernPost(
    'tools/call',
    { name: 'platform_context', arguments: {} },
    { headers: { 'Mcp-Name': 'task_query' } },
  );
  assert.equal(nameMismatch.status, 400);
  assert.equal((await nameMismatch.json() as any).error.code, -32020);
});

test('unsupported modern protocol versions return the standardized downgrade data', async () => {
  const response = await modernPost('server/discover', {}, {
    protocolVersion: '2027-01-01',
  });
  assert.equal(response.status, 400);
  const body = await response.json() as any;
  assert.equal(body.error.code, -32022);
  assert.equal(body.error.data.requested, '2027-01-01');
  assert.deepEqual(body.error.data.supported, [MODERN_PROTOCOL_VERSION]);
});

test('modern MCP executes a listed installed tool once with one audit and preserves errors and unknown-tool refusals', async (t) => {
  const ws = await createAgentAccessWorkspace('Modern installed MCP tools');
  const owner = await ws.person('Nora', 'owner');
  const token = await issuePersonalMcpToken({
    orgId: ws.orgId,
    userId: owner,
    createdBy: owner,
    name: 'Modern client',
    scopes: ['read:workspace', 'read:tasks'],
  });

  const declaration: AppIntegrationToolDeclaration = {
    key: 'ledger_note_save',
    description: 'Save a note in a connected ledger account',
    operation: 'draft',
    mode: 'data',
    store_key: 'ledger',
    resource_key: 'notes',
    runtime_requirement_key: 'provider',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['account', 'note'],
    },
    account_input_key: 'account',
    data_operations: ['record_save'],
    input_pins: [],
    visibility: 'delegated_tools',
  };

  const installOne = randomUUID();
  const installTwo = randomUUID();
  const versionId = randomUUID();
  const snapshotId = randomUUID();
  const rowFor = (installationId: string) => ({
    installation_id: installationId,
    account_ref: 'acct-1',
    store_key: 'ledger',
    operations: ['draft'],
    manifest: { integration_tools: [declaration] },
  });

  let grantRows: Array<Record<string, unknown>> = [rowFor(installOne)];
  let discoveryQueries = 0;
  let runtimeCalls = 0;
  let runtimeMode: 'ok' | 'fail' = 'ok';

  const realExecute = db.execute.bind(db);
  t.mock.method(db, 'execute', (async (query: Parameters<typeof db.execute>[0]) => {
    if (sqlTextIncludes(query, 'app_integration_principal_grants')) {
      discoveryQueries += 1;
      return { rows: grantRows };
    }
    return realExecute(query);
  }) as typeof db.execute);

  const gatewayMock = mock.module(new URL('../src/lib/app-integration-runtime-gateway.ts', import.meta.url).href, {
    namedExports: {
      getAppIntegrationDataGateway: () => ({
        toolAccount: async () => ({
          scope: { org_id: ws.orgId, app_version_id: versionId, grant_snapshot_id: snapshotId },
        }),
      }),
    },
  });
  const runtimeMock = mock.module(new URL('../src/lib/app-integration-tool-runtime.ts', import.meta.url).href, {
    namedExports: {
      currentToolDeclaration: async () => declaration,
      executeIntegrationTool: async (_actor: unknown, request: unknown) => {
        runtimeCalls += 1;
        if (runtimeMode === 'fail') throw new Error('APP_INTEGRATION_TOOL_ACCESS_DENIED');
        return { saved: true, request_id: (request as { request_id: string }).request_id };
      },
    },
  });

  const seenAuditIds = new Set<string>();
  const nextAudit = async () => {
    const rows = await db.select({ id: oauthAuditEvents.id, metadata: oauthAuditEvents.metadata })
      .from(oauthAuditEvents)
      .where(and(eq(oauthAuditEvents.org_id, ws.orgId), eq(oauthAuditEvents.event, 'mcp_tool_call')));
    const added = rows.filter((row) => !seenAuditIds.has(row.id));
    assert.equal(added.length, 1, `expected 1 new audit row, got ${added.length}`);
    seenAuditIds.add(added[0]!.id);
    return added[0]!.metadata;
  };
  const auth = { Authorization: `Bearer ${token.raw}` };

  try {
    // 1. Modern tools/list advertises the granted installed tool.
    const listedRes = await modernPost('tools/list', {}, { headers: auth });
    assert.equal(listedRes.status, 200);
    const listedBody = await listedRes.json() as any;
    assert.equal(listedBody.result.resultType, 'complete');
    assert.ok(listedBody.result.tools.some((tool: any) => tool.name === 'ledger_note_save'));

    // 2. Modern tools/call runs the listed tool once, returns complete result, and audits once.
    discoveryQueries = 0;
    runtimeCalls = 0;
    runtimeMode = 'ok';
    const okRes = await modernPost(
      'tools/call',
      { name: 'ledger_note_save', arguments: { account: 'acct-1', note: 'first' } },
      { headers: { ...auth, 'Mcp-Name': 'ledger_note_save' } },
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json() as any;
    assert.equal(okBody.error, undefined);
    assert.equal(okBody.result.resultType, 'complete');
    assert.notEqual(okBody.result.isError, true);
    assert.equal(JSON.parse(okBody.result.content[0].text).saved, true);
    assert.equal(runtimeCalls, 1);
    assert.equal(discoveryQueries, 1);
    let audit = await nextAudit();
    assert.equal(audit.tool_name, 'ledger_note_save');
    assert.equal(audit.success, true);

    // 3. A matched installed tool failure stays a tool error (never -32602).
    discoveryQueries = 0;
    runtimeCalls = 0;
    runtimeMode = 'fail';
    const errRes = await modernPost(
      'tools/call',
      { name: 'ledger_note_save', arguments: { account: 'acct-1', note: 'fails' } },
      { headers: { ...auth, 'Mcp-Name': 'ledger_note_save' } },
    );
    assert.equal(errRes.status, 200);
    const errBody = await errRes.json() as any;
    assert.equal(errBody.error, undefined);
    assert.equal(errBody.result.resultType, 'complete');
    assert.equal(errBody.result.isError, true);
    assert.equal(errBody.result.content[0].text, 'APP_INSTALLED_TOOL_UNAVAILABLE');
    assert.equal(runtimeCalls, 1);
    assert.equal(discoveryQueries, 1);
    audit = await nextAudit();
    assert.equal(audit.tool_name, 'ledger_note_save');
    assert.equal(audit.success, false);

    // 4. An unknown tool name returns -32602, runs no App operation, and audits once.
    discoveryQueries = 0;
    runtimeCalls = 0;
    runtimeMode = 'ok';
    const unknownRes = await modernPost(
      'tools/call',
      { name: 'no_such_tool', arguments: {} },
      { headers: { ...auth, 'Mcp-Name': 'no_such_tool' } },
    );
    assert.equal(unknownRes.status, 200);
    const unknownBody = await unknownRes.json() as any;
    assert.equal(unknownBody.error?.code, -32602);
    assert.equal(unknownBody.error?.message, 'Unknown tool: no_such_tool');
    assert.equal(unknownBody.error?.data?.name, 'no_such_tool');
    assert.equal(runtimeCalls, 0);
    assert.equal(discoveryQueries, 1);
    audit = await nextAudit();
    assert.equal(audit.tool_name, 'no_such_tool');
    assert.equal(audit.success, false);

    // 5. Revoked grant between list and call, or ambiguous installations, reads like unknown.
    grantRows = [];
    runtimeCalls = 0;
    const revokedRes = await modernPost(
      'tools/call',
      { name: 'ledger_note_save', arguments: { account: 'acct-1', note: 'revoked' } },
      { headers: { ...auth, 'Mcp-Name': 'ledger_note_save' } },
    );
    assert.equal(revokedRes.status, 200);
    assert.equal((await revokedRes.json() as any).error?.code, -32602);
    assert.equal(runtimeCalls, 0);
    audit = await nextAudit();
    assert.equal(audit.success, false);

    grantRows = [rowFor(installOne), rowFor(installTwo)];
    runtimeCalls = 0;
    const ambiguousRes = await modernPost(
      'tools/call',
      { name: 'ledger_note_save', arguments: { account: 'acct-1', note: 'ambiguous' } },
      { headers: { ...auth, 'Mcp-Name': 'ledger_note_save' } },
    );
    assert.equal(ambiguousRes.status, 200);
    assert.equal((await ambiguousRes.json() as any).error?.code, -32602);
    assert.equal(runtimeCalls, 0);
    audit = await nextAudit();
    assert.equal(audit.success, false);

    // 6. Legacy JSON-RPC and /tools/call keep their existing responses unchanged.
    grantRows = [rowFor(installOne)];
    runtimeMode = 'ok';
    runtimeCalls = 0;
    const legacyOkRes = await postJson(
      { jsonrpc: '2.0', id: 'legacy-ok', method: 'tools/call', params: { name: 'ledger_note_save', arguments: { account: 'acct-1', note: 'legacy' } } },
      auth,
    );
    assert.equal(legacyOkRes.status, 200);
    const legacyOkBody = await legacyOkRes.json() as any;
    assert.equal(legacyOkBody.result.resultType, undefined);
    assert.equal(JSON.parse(legacyOkBody.result.content[0].text).saved, true);
    assert.equal(runtimeCalls, 1);

    const legacyUnknownRes = await postJson(
      { jsonrpc: '2.0', id: 'legacy-unknown', method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
      auth,
    );
    assert.equal(legacyUnknownRes.status, 200);
    const legacyUnknownBody = await legacyUnknownRes.json() as any;
    assert.equal(legacyUnknownBody.error, undefined);
    assert.equal(legacyUnknownBody.result.isError, true);
    assert.equal(legacyUnknownBody.result.content[0].text, 'APP_INSTALLED_TOOL_UNAVAILABLE');

    const subPathUnknownRes = await createApp().request('/api/mcp/v1/tools/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ name: 'no_such_tool', arguments: {} }),
    });
    assert.equal(subPathUnknownRes.status, 200);
    const subPathUnknownBody = await subPathUnknownRes.json() as any;
    assert.equal(subPathUnknownBody.isError, true);
    assert.equal(subPathUnknownBody.content[0].text, 'APP_INSTALLED_TOOL_UNAVAILABLE');
  } finally {
    runtimeMock.restore();
    gatewayMock.restore();
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, ws.orgId));
    await ws.drop();
  }
});

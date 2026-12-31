import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { mcpTokens, oauthAuditEvents, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const MODERN_PROTOCOL_VERSION = '2026-07-28';

const executedCalls: Array<{ name: string; input: unknown }> = [];
const INSTALLED_TOOL_NAME = 'ag_bugfix_app_save_note';

const actualDiscovery = await import('../src/lib/app-installed-tool-discovery.js');
mock.module(new URL('../src/lib/app-installed-tool-discovery.ts', import.meta.url).href, {
  namedExports: {
    ...actualDiscovery,
    installedToolSchemas: async () => [
      {
        name: INSTALLED_TOOL_NAME,
        description: 'Save a test personal App note',
        inputSchema: {
          type: 'object',
          properties: { note: { type: 'string' } },
          required: ['note'],
        },
        annotations: { readOnlyHint: false },
      },
    ],
    executeInstalledTool: async (name: string, input: unknown) => {
      executedCalls.push({ name, input });
      if (name !== INSTALLED_TOOL_NAME) throw new Error('APP_INSTALLED_TOOL_UNAVAILABLE');
      return { saved: true, input };
    },
  },
});

const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');

const TEST_ID = randomUUID();
const ORG_ID = `ag-h14-org-${TEST_ID}`;
const USER_ID = `ag-h14-user-${TEST_ID}`;
let personalToken = '';
let personalTokenId = '';

const app = new Hono();
app.route('/api/mcp/v1', mcpServerV1Routes);

function modernRequest(id: string, method: string, params: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  return app.request('/api/mcp/v1', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${personalToken}`,
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
      'Mcp-Method': method,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'ag-bugfix-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
}

before(async () => {
  if (options.skip) return;
  await db.insert(orgs).values({
    id: ORG_ID,
    name: 'AG Bugfix H14 Org',
    slug: `ag-h14-${TEST_ID.slice(0, 8)}`,
  });
  await db.insert(users).values({
    id: USER_ID,
    email: `ag-h14-${TEST_ID}@test.local`,
    name: 'AG H14 Alice',
    email_verified: true,
  });
  await db.insert(orgMembers).values({
    id: `ag-h14-member-${TEST_ID}`,
    org_id: ORG_ID,
    user_id: USER_ID,
    role: 'owner',
    is_active: true,
  });
  const issued = await issuePersonalMcpToken({
    orgId: ORG_ID,
    userId: USER_ID,
    name: 'AG H14 Personal Token',
    scopes: ['read:workspace', 'write:tasks'],
    createdBy: USER_ID,
  });
  personalToken = issued.raw;
  personalTokenId = issued.tokenId;
});

after(async () => {
  if (!options.skip) {
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, ORG_ID));
    await db.delete(mcpTokens).where(eq(mcpTokens.org_id, ORG_ID));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, ORG_ID));
    await db.delete(users).where(eq(users.id, USER_ID));
    await db.delete(orgs).where(eq(orgs.id, ORG_ID));
  }
  await closeDb();
});

test('H-14: modern 2026-07-28 MCP executes installed personal App tool without -32602 and rejects unknown tools before execution/audit', options, async () => {
  executedCalls.length = 0;

  // 1. Modern tools/list advertises the installed personal App tool.
  const listRes = await modernRequest('h14-list', 'tools/list', {});
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json() as any;
  assert.equal(listBody.error, undefined);
  assert.ok(
    listBody.result.tools.some((t: any) => t.name === INSTALLED_TOOL_NAME),
    'installed personal App tool should be advertised in modern tools/list',
  );

  // 2. Modern tools/call on the installed personal App tool succeeds with resultType: complete (not -32602).
  const okRes = await modernRequest(
    'h14-call-ok',
    'tools/call',
    { name: INSTALLED_TOOL_NAME, arguments: { note: 'hello-modern' } },
    { 'Mcp-Name': INSTALLED_TOOL_NAME },
  );
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as any;
  assert.equal(okBody.error, undefined, `expected success, got error: ${JSON.stringify(okBody.error)}`);
  assert.equal(okBody.result.resultType, 'complete');
  assert.equal(okBody.result.isError, false);
  assert.equal(executedCalls.length, 1);
  assert.deepEqual(executedCalls[0], { name: INSTALLED_TOOL_NAME, input: { note: 'hello-modern' } });
  const okPayload = JSON.parse(okBody.result.content[0].text);
  assert.deepEqual(okPayload, { saved: true, input: { note: 'hello-modern' } });

  // 3. Modern tools/call on a genuinely unknown tool returns -32602 BEFORE invoking executeInstalledTool,
  //    and audits success: false (never success: true).
  const unknownName = 'ag_bugfix_totally_unknown_tool';
  const badRes = await modernRequest(
    'h14-call-unknown',
    'tools/call',
    { name: unknownName, arguments: { nope: true } },
    { 'Mcp-Name': unknownName },
  );
  assert.equal(badRes.status, 200);
  const badBody = await badRes.json() as any;
  assert.equal(badBody.error?.code, -32602);
  assert.equal(badBody.error?.data?.name, unknownName);
  assert.equal(executedCalls.length, 1, 'unknown tool must never invoke executeInstalledTool');

  const audits = await db
    .select({ event: oauthAuditEvents.event, metadata: oauthAuditEvents.metadata })
    .from(oauthAuditEvents)
    .where(and(eq(oauthAuditEvents.org_id, ORG_ID), eq(oauthAuditEvents.event, 'mcp_tool_call')));

  const okAudit = audits.find((a) => (a.metadata as any)?.tool_name === INSTALLED_TOOL_NAME);
  assert.ok(okAudit, 'expected audit event for installed personal App tool');
  assert.equal((okAudit!.metadata as any).success, true);
  assert.equal((okAudit!.metadata as any).token_id, personalTokenId);

  const badAudit = audits.find((a) => (a.metadata as any)?.tool_name === unknownName);
  assert.ok(badAudit, 'expected audit event for rejected unknown tool');
  assert.equal((badAudit!.metadata as any).success, false);
});

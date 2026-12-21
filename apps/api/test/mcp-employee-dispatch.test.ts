import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { errorResult, textResult, type RoomReads, type ToolContext, type ToolResult } from '../src/lib/mcp-tools/types.js';
import type { ResolvedMcpPrincipal } from '../src/lib/mcp-token.js';

const agent: ResolvedMcpPrincipal = {
  kind: 'agent', org_id: 'org', token_id: 'token', scopes: [],
  gateway_employees: [{
    employee_id: 'employee', slug: 'robin', trust_level: 'standard',
    disabled_tools: [], unhealthy: false, unhealthy_reason: null,
  }],
};
const stoppedMessage = 'This agent was stopped.';
let stopped: string | null;
let room: RoomReads;
let charges: number;
const calls: ToolContext[] = [];

beforeEach(() => {
  stopped = null;
  charges = 0;
  calls.length = 0;
  room = {
    lookups: 'members',
    audience: {
      orgId: 'org', conversationId: 'room', askerId: 'owner', shared: true,
      readerIds: ['owner', 'reader'], narrowReaderIds: [], agentProjectScopes: [],
    },
  };
});

// Mount both transports with the real catalog and room policy. Substitute
// the authenticated employee, current readers, data lookups and write sinks.
function replace(path: string, namedExports: Record<string, unknown>) {
  mock.module(new URL('../src/lib/' + path + '.ts', import.meta.url).href, { namedExports });
}
replace('db', {
  ...await import('../src/lib/db.js'),
  db: { insert: () => ({ values: async () => {} }), execute: async () => ({ rows: [] }) },
});
replace('mcp-token', { ...await import('../src/lib/mcp-token.js'), resolveMcpPrincipal: async () => agent });
replace('defty-audience', {
  ...await import('../src/lib/defty-audience.js'),
  documentsVisibleToAudience: async () => new Set(),
});
replace('mcp-tools/attachments', { ...await import('../src/lib/mcp-tools/attachments.js'), canReadTask: async () => false });
replace('mcp-tools/room-reads', { ...await import('../src/lib/mcp-tools/room-reads.js'), loadRoomReads: async () => room });
replace('agent-tool-policy', {
  ...await import('../src/lib/agent-tool-policy.js'),
  stoppedAgentRefusal: async () => stopped,
  consumeAgentDailyActionBudget: async () => { charges++; return { allowed: true }; },
});
replace('agent-channel', {
  ...await import('../src/lib/agent-channel.js'),
  getActiveAgentChannelRuntimeCorrelation: async () => null,
});
replace('mcp-tools/stopped-request-guard', { guardStoppedRequestMcpCall: async () => ({}) });
const { ALL_TOOLS } = await import('../src/lib/mcp-tools/index.js');
const { ROOM_LOOKUP_REFUSAL, ROOM_GUEST_REFUSAL } = await import('../src/lib/mcp-tools/room-reads.js');
const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');

for (const name of ['request_external_decision', 'module_record_create', 'document_comment', 'record_progress']) {
  mock.method(ALL_TOOLS, name, async (args: Record<string, unknown>, ctx: ToolContext) => {
    calls.push(ctx);
    return args.idempotency_key === 'saved' ? textResult({ replayed: true }) : errorResult('No saved result');
  });
}

async function call(name: string, args: Record<string, unknown>) {
  const response = await mcpServerV1Routes.request('/', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json() as { result: ToolResult };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.result;
}

for (const [name, lookups, target, refusal] of [
  ['request_external_decision', 'members', {}, ROOM_LOOKUP_REFUSAL],
  ['module_record_create', 'none', {}, ROOM_GUEST_REFUSAL],
  ['document_comment', 'members', { document_id: 'hidden' }, 'Document not found'],
  ['record_progress', 'members', { task_id: 'hidden' }, 'Task not found'],
] as const) {
  test(name + ' checks current readers before a stopped employee can replay a result', async () => {
    room = { ...room, lookups };
    const args = { ...target, idempotency_key: 'saved' };
    const healthy = await call(name, args);
    assert.equal(healthy.isError, true);
    assert.equal(healthy.content[0]?.text, refusal);
    stopped = stoppedMessage;
    assert.deepEqual(await call(name, args), healthy);
    assert.equal(calls.length, 0);
    assert.equal(charges, 0);
  });
}

test('a stopped employee can only read an existing result in an allowed room, without a charge', async () => {
  room = { ...room, lookups: 'all', audience: { ...room.audience, shared: false, readerIds: ['owner'] } };
  stopped = stoppedMessage;
  const name = 'request_external_decision';
  assert.equal((await call(name, {})).content[0]?.text, stoppedMessage);
  assert.equal(calls.length, 0);
  assert.equal((await call(name, { idempotency_key: 'new' })).content[0]?.text, stoppedMessage);
  const result = await call(name, { idempotency_key: 'saved' });
  assert.deepEqual(JSON.parse(result.content[0]!.text), { replayed: true });
  assert.equal(calls.length, 2);
  for (const ctx of calls) {
    assert.equal(ctx.room, room);
    assert.equal(ctx.replayOnly, stoppedMessage);
  }
  assert.equal(charges, 0);
});

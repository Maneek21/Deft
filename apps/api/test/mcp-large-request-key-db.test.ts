import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { agentEmployees, agentMcpCallAudit, mcpTokens, oauthAuditEvents, orgMembers } from '@deft/db/schema';
import bcrypt from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken, issueScopedEmployeeMcpToken, mcpTokenVerificationCacheForTests } from '../src/lib/mcp-token.js';
import { createMcpRateLimiter } from '../src/middleware/rate-limit.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

assert.ok(safeTestDatabaseUrl(), 'Requires a disposable DEFT_TEST_DATABASE_URL');

const app = new Hono();
const paths = ['/api/mcp/v1', '/api/mcp/hermes/v1'] as const;
for (const path of paths) app.route(path, mcpServerV1Routes);
const limit = 64 * 1024;
const call = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'member_list', arguments: {} } });
const large = call.padEnd(limit + 1);
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let home: Workspace;
let other: Workspace;
let owner: string;
let employeeId: string;
let otherOwner: string;

before(async () => {
  home = await createAgentAccessWorkspace('MCP requests');
  other = await createAgentAccessWorkspace('Other MCP requests');
  owner = await home.person('Maya', 'owner');
  employeeId = (await home.agent('Robin', owner)).id;
  otherOwner = await other.person('Iris', 'owner');
});

after(async () => {
  for (const workspace of [home, other]) {
    if (!workspace) continue;
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, workspace.orgId));
    await workspace.drop();
  }
  await closeDb();
});

function personal(orgId: string, userId: string) {
  return issuePersonalMcpToken({ orgId, userId, createdBy: userId, name: 'Roster', scopes: ['read:workspace'] });
}

function employee() {
  return issueScopedEmployeeMcpToken({ orgId: home.orgId, employeeId, resourceScopes: ['read:workspace'], bcryptRounds: 4 });
}

async function revoke(tokenId: string) {
  const [row] = await db.update(mcpTokens).set({ revoked_at: new Date() })
    .where(and(eq(mcpTokens.org_id, home.orgId), eq(mcpTokens.id, tokenId)))
    .returning({ used: mcpTokens.last_used_at });
  return row?.used;
}

async function post(path: string, key: string | undefined, body: string | ReadableStream<Uint8Array>, length?: number) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (key) headers.set('authorization', `Bearer ${key}`);
  if (length !== undefined) headers.set('content-length', String(length));
  const response = await app.request(path, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
  const json = await response.json() as {
    id?: number | null;
    error?: { code: number | string; message: string; data?: unknown };
    result?: { isError?: boolean; content: unknown[] };
  };
  return {
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
    retry: response.headers.get('retry-after'),
    json,
  };
}

async function refused(key: string | undefined, status = 401) {
  for (const path of paths) {
    const small = await post(path, key, call);
    assert.equal(small.status, status);
    assert.equal(small.json.id, 7);
    assert.equal(small.json.error?.code, status === 401 ? -32001 : -32002);
    if (status === 401) assert.ok(small.challenge);
    assert.deepEqual(await post(path, key, call.padEnd(limit)), small);
    assert.deepEqual(await post(path, key, large), { ...small, json: { ...small.json, id: null } });
  }
}

test('MCP missing key retains the challenge unless the declared size exceeds the transport limit', async () => {
  for (const path of paths) {
    const oversized = await post(path, undefined, call, 32 * 1024 * 1024 + 1);
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.error?.code, 'request_too_large');
    assert.equal(oversized.challenge, null);
  }
  await refused(undefined);
});
test('MCP unknown key retains the challenge and omits the large request id', () => refused(randomUUID()));

test('MCP checks a revoked employee key before reading a large call', async () => {
  const key = await employee();
  await revoke(key.tokenId);
  await refused(key.raw);
});

test('MCP checks a revoked personal key before reading a large call', async () => {
  const key = await personal(home.orgId, owner);
  await revoke(key.tokenId);
  await refused(key.raw);
});

test('MCP checks active membership before reading a large call', async () => {
  const member = await home.person('Alex');
  const key = await personal(home.orgId, member);
  await db.update(orgMembers).set({ is_active: false })
    .where(and(eq(orgMembers.org_id, home.orgId), eq(orgMembers.user_id, member)));
  await refused(key.raw, 403);
});

function declaredCall(onRead: () => Promise<void>) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      await onRead();
      controller.enqueue(new TextEncoder().encode(large));
      controller.close();
    },
  }, { highWaterMark: 0 });
}

for (const kind of ['employee', 'personal', 'other workspace']) {
  test(`MCP checks a valid ${kind} key before reading and returns the same roster`, async () => {
    const workspace = kind === 'other workspace' ? other : home;
    const userId = workspace === other ? otherOwner : owner;
    const key = kind === 'employee' ? await employee() : await personal(workspace.orgId, userId);
    const lastUse = async () => {
      const [row] = await db.select({ used: mcpTokens.last_used_at }).from(mcpTokens)
        .where(and(eq(mcpTokens.org_id, workspace.orgId), eq(mcpTokens.id, key.tokenId)));
      return row?.used;
    };
    let firstUse: Date | null | undefined;
    const stream = declaredCall(async () => { firstUse = await lastUse(); });
    for (const path of paths) {
      const result = path === paths[0] ? await post(path, key.raw, stream, large.length) : await post(path, key.raw, large);
      assert.equal(result.status, 200);
      assert.equal(result.json.id, 7);
      assert.ok(result.json.result && !result.json.result.isError);
      const roster = JSON.stringify(result.json.result.content);
      assert.ok(roster.includes(userId));
      assert.ok(!roster.includes(workspace === other ? owner : otherOwner));
      assert.deepEqual(result, await post(path, key.raw, call));
    }
    assert.ok(firstUse);
    assert.deepEqual(await lastUse(), firstUse);
  });
}

test('MCP refuses a key revoked between chunks before running the tool', async () => {
  const key = await employee();
  const audits = () => db.$count(agentMcpCallAudit,
    and(eq(agentMcpCallAudit.org_id, home.orgId), eq(agentMcpCallAudit.employee_id, employeeId)));
  const before = await audits();
  let first = true;
  let used = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (first) {
        first = false;
        controller.enqueue(new TextEncoder().encode(' '.repeat(limit + 1)));
        return;
      }
      used = (await revoke(key.tokenId)) != null;
      controller.enqueue(new TextEncoder().encode(call));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const result = await post(paths[0], key.raw, stream);
  assert.equal(result.status, 401);
  assert.equal(result.json.id, 7);
  assert.equal(result.json.error?.code, -32001);
  assert.equal(await audits(), before);
  assert.ok(used);
});

test('MCP reuses the verified employee hash for the second check of one large call', async () => {
  const agent = await home.agent('Casey', owner);
  const raw = randomUUID();
  await db.update(agentEmployees).set({ mcp_token_hash: await bcrypt.hash(raw, 4) })
    .where(and(eq(agentEmployees.org_id, home.orgId), eq(agentEmployees.id, agent.id)));
  const cache = mcpTokenVerificationCacheForTests;
  cache.clear();
  let checks = cache.stats();
  const stream = declaredCall(async () => { checks = cache.stats(); });
  const result = await post(paths[0], raw, stream, large.length);
  assert.equal(result.status, 200);
  assert.ok(result.json.result && !result.json.result.isError);
  assert.ok(checks.gateway_compares > 0);
  assert.equal(cache.stats().gateway_compares, checks.gateway_compares);
  assert.equal(cache.stats().hits, checks.hits + 1);
});

test('MCP counts a refused large request like a small one, also when the rest of it does not arrive', async () => {
  const limited = new Hono();
  limited.use('*', createMcpRateLimiter({ failedAuthIpLimit: 3, resolveIp: () => 'one' }));
  limited.route(paths[0], mcpServerV1Routes);
  const send = async (body: string | ReadableStream<Uint8Array>, length: number) => (await limited.request(paths[0], {
    method: 'POST', body, duplex: 'half',
    headers: { 'content-type': 'application/json', 'content-length': String(length), authorization: `Bearer ${randomUUID()}` },
  } as RequestInit)).status;
  assert.equal(await send(call, call.length), 401);
  assert.equal(await send(large, large.length), 401);
  assert.equal(await send(declaredCall(async () => { throw new Error('Read failed'); }), large.length), 401);
  assert.equal(await send(call, call.length), 429);
});

test('MCP answers a request that could not be read as before, large or small', async () => {
  const key = await employee();
  for (const length of [undefined, large.length]) {
    const result = await post(paths[0], key.raw, declaredCall(async () => { throw new Error('Read failed'); }), length);
    assert.equal(result.status, 400);
    assert.deepEqual(result.json, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
});

test('MCP answers a key check that could not be made alike for a small and a large call', async (t) => {
  const key = await employee();
  t.mock.method(db, 'select', () => { throw new Error('No connection'); });
  const small = await post(paths[0], key.raw, call);
  assert.equal(small.status, 500);
  assert.equal(small.json.error?.code, -32603);
  assert.deepEqual(await post(paths[0], key.raw, large), { ...small, json: { ...small.json, id: null } });
});

test('MCP initialize accepts up to 64 KiB and rejects larger bodies', async () => {
  for (const path of paths) {
    const endpoint = `${path}/initialize`;
    const small = await post(endpoint, undefined, '{}');
    assert.equal(small.status, 200);
    assert.deepEqual(await post(endpoint, undefined, '{}'.padEnd(limit)), small);
    const above = await post(endpoint, undefined, '{}'.padEnd(limit + 1));
    assert.equal(above.status, 413);
    assert.equal(above.json.error?.code, 'request_too_large');
  }
});

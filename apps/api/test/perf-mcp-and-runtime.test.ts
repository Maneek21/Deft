import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolCache, MCPClientManager, type MCPTool } from '@deft/mcp';
import { discoverMcpToolsForConnections } from '../src/lib/mcp-tools.js';
import {
  comparePassword,
  hashPassword,
  MAX_WAITING_PASSWORDS,
  PasswordsBusyError,
  stopPasswordHashing,
  _setPasswordWorkerForTest,
} from '../src/lib/password-hashing.js';

function makeTool(name: string): MCPTool {
  return {
    name: `mcp__svc__${name}`,
    originalName: name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    connectionId: 'conn-1',
    connectionSlug: 'svc',
    isWrite: false,
    approvalTier: 'auto-execute',
    annotations: null,
    rawTool: { name },
  };
}

test('ToolCache enforces bounded LRU capacity', () => {
  const cache = new ToolCache(60_000, 2);
  cache.set('a', [makeTool('a')]);
  cache.set('b', [makeTool('b')]);
  // Touch 'a' so 'b' becomes LRU.
  assert.equal(cache.get('a')?.[0]?.originalName, 'a');
  cache.set('c', [makeTool('c')]);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a')?.[0]?.originalName, 'a');
  assert.equal(cache.get('c')?.[0]?.originalName, 'c');
});

test('MCPClientManager skips inFlight entries and preserves toolCache on LRU eviction', async () => {
  const manager = new MCPClientManager();
  try {
    const internal = manager as unknown as {
      pool: Map<string, { client: { close: () => Promise<void> }; config: { orgId: string }; lastUsed: number; inFlight: number }>;
      orgConnectionCount: Map<string, Set<string>>;
      toolCache: ToolCache;
      enforceOrgLimit: (orgId: string) => Promise<void>;
    };
    const closed: string[] = [];
    const orgId = 'org-lru';
    const ids = Array.from({ length: 16 }, (_, i) => `c${i}`);
    internal.orgConnectionCount.set(orgId, new Set(ids));
    ids.forEach((id, i) => {
      internal.pool.set(id, {
        client: { close: async () => { closed.push(id); } },
        config: { orgId },
        lastUsed: 100 + i,
        inFlight: i === 0 ? 1 : 0, // c0 is oldest but active!
      });
      internal.toolCache.set(id, [makeTool(id)]);
    });

    await internal.enforceOrgLimit(orgId);
    // Should skip c0 (inFlight=1) and evict c1 (oldest idle), keeping c1's toolCache intact.
    assert.deepEqual(closed, ['c1']);
    assert.equal(internal.pool.has('c0'), true);
    assert.equal(internal.pool.has('c1'), false);
    assert.equal(internal.toolCache.get('c1')?.[0]?.originalName, 'c1');
  } finally {
    await manager.shutdown();
  }
});

test('discoverMcpToolsForConnections runs with bounded parallelism, preserves order, and isolates errors', async () => {
  const connections = Array.from({ length: 6 }, (_, i) => ({
    id: `conn-${i}`,
    org_id: 'org-1',
    slug: `svc${i}`,
    enabled_tools: null,
    default_trust_tier: 'auto',
  })) as never[];

  let active = 0;
  let maxActive = 0;
  const origWarn = console.warn;
  console.warn = () => undefined;
  try {
    const tools = await discoverMcpToolsForConnections(
      'org-1',
      connections,
      new Map(),
      new Set(),
      async (req) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, req.provider_instance_id === 'conn-0' ? 30 : 10));
        active -= 1;
        if (req.provider_instance_id === 'conn-2') throw new Error('boom');
        return {
          provider_kind: 'mcp',
          tools: [{ ...makeTool(req.provider_instance_id), connectionId: req.provider_instance_id, connectionSlug: req.provider_instance_id }],
          snapshot: null,
        };
      },
    );
    assert.ok(maxActive > 1 && maxActive <= 4, `expected concurrency in 2..4, got ${maxActive}`);
    assert.deepEqual(tools.map((t) => t.originalName), ['conn-0', 'conn-1', 'conn-3', 'conn-4', 'conn-5']);
  } finally {
    console.warn = origWarn;
  }
});

test('password-hashing pool hashes concurrently and preserves queue limit', async () => {
  try {
    const hashes = await Promise.all([hashPassword('pw-one'), hashPassword('pw-two')]);
    assert.equal(await comparePassword('pw-one', hashes[0]!), true);
    assert.equal(await comparePassword('pw-two', hashes[1]!), true);
    await stopPasswordHashing();

    const never = new URL(`data:text/javascript,${encodeURIComponent("import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => {});")}`);
    _setPasswordWorkerForTest(never);
    const held = Array.from({ length: MAX_WAITING_PASSWORDS + 1 }, () => comparePassword('x', 'x').then(() => 'ok', (err: unknown) => err));
    const rejected = await hashPassword('overflow').then(() => null, (err: unknown) => err);
    assert.ok(rejected instanceof PasswordsBusyError);
    await stopPasswordHashing();
    for (const r of await Promise.all(held)) assert.ok(r instanceof PasswordsBusyError);
  } finally {
    await stopPasswordHashing();
    _setPasswordWorkerForTest();
  }
});

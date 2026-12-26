import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { keyHashing } from '../src/lib/password-hashing.js';
import { resolveMcpPrincipal, mcpTokenVerificationCacheForTests as cache } from '../src/lib/mcp-token.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';

test('a cold typed miss compares its prefix candidate and each historical hash once', async (t) => {
  const raw = 'deft_mcp_' + randomBytes(32).toString('base64url');
  const mirrored = await bcrypt.hash(raw, 4);
  const history = await Promise.all(Array.from({ length: 5 }, async (_, i) => [
    String(i), 'other-org', 'helper', await bcrypt.hash(randomBytes(32).toString('base64url'), 4),
    'standard', [], false, null, true,
  ]));
  let count = 0;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    if (text.includes('from "agent_employees"')) {
      assert.match(text, /not exists.*"token_hash" = "agent_employees"."mcp_token_hash"/i);
      return { rows: history.slice(0, count) };
    }
    return { rows: [['key', 'org', null, 'employee', 'agent', mirrored, null]] };
  });
  for (count of [0, 1, 5]) {
    cache.clear();
    await assert.rejects(resolveMcpPrincipal(raw + 'x'), { status: 401 });
    assert.equal(cache.stats().prefix_compares, 1);
    assert.equal(cache.stats().gateway_compares, count);
    t.diagnostic(`Historical rows: ${count}, total bcrypt comparisons: ${cache.stats().bcrypt_compares}`);
  }
});

test('cold gateway scans admit two callers, release on failure and reach the last historical key', async (t) => {
  const legacy = Array.from({ length: 3 }, () => randomBytes(32).toString('base64url'));
  const rows = await Promise.all(legacy.map(async (raw, i) =>
    [String(i), 'org', 'helper', await bcrypt.hash(raw, 4), 'standard', [], false, null, true]));
  let scans = 0;
  let fail = false;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    if (!text.includes('from "agent_employees"')) return { rows: [] };
    if (text.includes('limit')) return { rows: [rows[2]] };
    scans++;
    if (fail) throw new Error('temporary database failure');
    return { rows };
  });
  cache.clear();
  const misses = Array.from({ length: 10 }, () => resolveMcpPrincipal('deft_mcp_' + randomBytes(32).toString('base64url')));
  const results = await Promise.allSettled(misses);
  const statuses = results.map(r => r.status === 'rejected' ? r.reason.status : 200);
  assert.equal(statuses.filter(s => s === 429).length, 8);
  assert.equal(statuses.filter(s => s === 401).length, 2);
  assert.equal(scans, 2);
  assert.equal(cache.stats().gateway_compares, 6);
  fail = true;
  for (let i = 0; i < 2; i++) await assert.rejects(resolveMcpPrincipal(legacy[2]!));
  fail = false;
  const resolved = await resolveMcpPrincipal(legacy[2]!);
  assert.ok(resolved.kind === 'agent' && resolved.gateway_employees[0]?.employee_id === '2');
  assert.equal(cache.stats().gateway_compares, 9);
  assert.equal(scans, 5);
});

for (const change of ['rotation', 'deactivation', 'removal', 'permissions'] as const) {
  test(`cold gateway rechecks ${change} after a held comparison`, async (t) => {
    cache.clear();
    const raw = 'deft_mcp_' + randomBytes(32).toString('base64url');
    const hash = await bcrypt.hash(raw, 4);
    const original = ['employee', 'org', 'before', hash, 'autonomous', [], false, null, true];
    let current: unknown[] | null = original;
    let reads = 0;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      if (!text.includes('from "agent_employees"')) return { rows: [] };
      reads++;
      if (reads === 2) {
        assert.match(text, /"agent_employees"\."org_id" = \$\d+/);
        assert.match(text, /"agent_employees"\."id" = \$\d+/);
        assert.match(text, /"is_active" = \$\d+.*"is_deleted" = \$\d+.*not exists.*limit/i);
      }
      if (!current || !current[8]) return { rows: [] };
      return { rows: [current] };
    });
    let entered!: () => void;
    let release!: () => void;
    const comparing = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const compare = bcrypt.compare;
    t.mock.method(keyHashing, 'compare', async (value: string, stored: string) => {
      entered();
      await resume;
      return compare(value, stored);
    });
    const pending = resolveMcpPrincipal(raw);
    await Promise.race([comparing, pending.then(() => assert.fail('expected a cold comparison'))]);
    current = ['employee', 'org', 'after', hash, 'conservative', ['task_create'], true, 'paused', true];
    if (change === 'rotation') current[3] = await bcrypt.hash(raw, 4);
    if (change === 'deactivation') current[8] = false;
    if (change === 'removal') current = null;
    release();
    if (change === 'permissions') {
      const result = await pending;
      assert.ok(result.kind === 'agent');
      assert.deepEqual(result.gateway_employees, [{
        employee_id: 'employee', slug: 'after', trust_level: 'conservative',
        disabled_tools: ['task_create'], unhealthy: true, unhealthy_reason: 'paused',
      }]);
      assert.equal(cache.stats().size, 1);
      assert.equal(reads, 2);
      assert.deepEqual(await resolveMcpPrincipal(raw), result);
      assert.equal(reads, 3);
      assert.equal(cache.stats().gateway_compares, 1);
    } else {
      await assert.rejects(pending, { status: 401, code: 'unauthorized' });
      assert.equal(cache.stats().size, 0);
      assert.equal(reads, 2);
    }
  });
}

// Exercise Drizzle's actual query generation without opening a connection.
for (const [prefix, tables] of [
  ['deft_oat_', ['oauth_access_tokens', 'agent_employees']],
  ['deft_mcp_', ['mcp_tokens', 'agent_employees']],
  ['deft_ort_', ['mcp_tokens', 'agent_employees']],
  ['deft_oac_', ['mcp_tokens', 'agent_employees']],
  ['legacy-', ['mcp_tokens', 'agent_employees']],
] as const) {
  test(`unknown ${prefix} credential reads only its candidate tables`, async (t) => {
    const reads: string[] = [];
    let legacyOnly = false;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      reads.push(/from "([^"]+)"/i.exec(text)?.[1] ?? 'unexpected statement');
      if (text.includes('from "agent_employees"')) legacyOnly = /not exists.*from "mcp_tokens"/i.test(text);
      return { rows: [] };
    });
    const bearer = prefix + randomBytes(32).toString('base64url');
    await assert.rejects(resolveMcpPrincipal(bearer), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.deepEqual(reads, tables);
    assert.equal(legacyOnly, true);
  });
}

test('a warm OAuth lookup reads one joined row and observes a changed membership', async (t) => {
  const statements: string[] = [];
  let active = true;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    statements.push(text);
    return { rows: [[
      'id', 'grant', 'org', 'user', 'client', ['read:tasks'], mcpResourceUrl(),
      null, new Date(Date.now() + 60000), new Date(), 'knowledge', active, 'guest', ...Array(7).fill(null),
    ]] };
  });
  const bearer = 'deft_oat_' + randomBytes(32).toString('base64url');
  assert.deepEqual(await resolveMcpPrincipal(bearer), {
    kind: 'oauth', token_id: 'id', grant_id: 'grant', org_id: 'org', user_id: 'user',
    client_id: 'client', scopes: ['read:tasks'], role: 'guest',
  });
  active = false;
  await assert.rejects(resolveMcpPrincipal(bearer), { status: 403, code: 'forbidden' });
  assert.equal(statements.length, 2);
  for (const statement of statements) {
    assert.match(statement, /left join "oauth_grants".*left join "orgs".*left join "org_members"/i);
    assert.match(statement, /full join .*from "mcp_tokens".*"token_prefix"/i);
  }
});

test('expired and revoked OAuth credentials stop after the joined read', async (t) => {
  let reads = 0;
  t.mock.method(pg.Pool.prototype, 'query', async () => {
    reads++;
    return { rows: [[
      'id', 'grant', 'org', 'user', 'client', [], mcpResourceUrl(),
      reads === 1 ? new Date() : null, new Date(reads === 1 ? Date.now() + 60000 : 0),
      null, 'knowledge', true, 'guest', ...Array(7).fill(null),
    ]] };
  });
  for (const expected of [1, 2]) {
    await assert.rejects(resolveMcpPrincipal('deft_oat_' + randomBytes(32).toString('base64url')), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.equal(reads, expected);
  }
});

for (const [label, generate] of [
  ...['deft_oat_', 'deft_ort_', 'deft_oac_', 'deft_mcp_'].map(prefix =>
    [prefix, () => prefix + randomBytes(32).toString('base64url')] as const),
  ['historical route', () => 'deft_' + randomBytes(12).toString('hex')],
  ['current route', () => 'deft_' + randomBytes(32).toString('hex')],
] as const) {
  test(`${label} employee matches take precedence, including revocation`, async (t) => {
    const bearer = generate();
    const hash = await bcrypt.hash(bearer, 4);
    let revoked: Date | null = null;
    let gatewayReads = 0;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      const candidate = ['employee-key', 'org', null, 'employee', 'agent', hash, revoked];
      if (text.includes('from "oauth_access_tokens"')) return { rows: [[
        'id', 'grant', 'org', 'user', 'client', [], mcpResourceUrl(),
        null, new Date(Date.now() + 60000), null, 'knowledge', true, 'guest', ...candidate,
      ]] };
      if (text.includes('left join "agent_employees"')) return { rows: [[
        'employee-key', 'org', null, 'employee', 'agent', hash, 1, [], revoked, new Date(),
        'employee', 'helper', 'standard', [], false, null, 'user', 1, 1,
      ]] };
      if (text.startsWith('select') && !text.includes('from "agent_employees"')) return { rows: [candidate] };
      gatewayReads++;
      return { rows: [] };
    });
    assert.equal((await resolveMcpPrincipal(bearer)).token_id, 'employee-key');
    assert.equal((await resolveMcpPrincipal(bearer)).token_id, 'employee-key');
    revoked = new Date();
    await assert.rejects(resolveMcpPrincipal(bearer), { status: 401 });
    assert.equal(gatewayReads, 0);
  });
}

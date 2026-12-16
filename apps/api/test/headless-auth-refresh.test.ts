import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import {
  firstClassMcpAuthentication, mcpTokenVerificationCacheForTests as cache,
  resolveGatewayToken, resolveMcpPrincipal,
} from '../src/lib/mcp-token.js';

test('gateway capacity is checked before and after asynchronous source resolution', async t => {
  const resolving = Promise.withResolvers<void>();
  const source = Promise.withResolvers<string>();
  const full = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let scans = 0;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    if (text.includes('from "agent_employees"')) {
      if (++scans === 2) full.resolve();
      await release.promise;
    }
    return { rows: [] };
  });
  const miss = () => randomBytes(32).toString('base64url');
  const delayed = resolveMcpPrincipal(miss(), () => { resolving.resolve(); return source.promise; });
  await resolving.promise;
  const held = Promise.allSettled([resolveMcpPrincipal(miss()), resolveMcpPrincipal(miss())]);
  await full.promise;
  try {
    source.resolve('delayed');
    await assert.rejects(delayed, { status: 429 });
    let called = false;
    await assert.rejects(resolveMcpPrincipal(miss(), async () => { called = true; return 'late'; }), { status: 429 });
    assert.equal(called, false);
    assert.equal(scans, 2);
  } finally {
    release.resolve();
    await held;
  }
});

for (const kind of ['human', 'agent'] as const) {
  for (const change of ['rotation', 'revocation', 'scopes', 'inactive', 'identity', 'org', 'kind', 'missing'] as const) {
    test(`${kind} uses live credential after comparison during ${change}`, async t => {
      cache.clear();
      const raw = 'deft_mcp_' + randomBytes(32).toString('base64url');
      const hash = await bcrypt.hash(raw, 4);
      const original = ['key', 'org', kind === 'human' ? 'user' : null, kind === 'agent' ? 'employee' : null,
        kind, hash, 1, ['write:tasks'], null, new Date()];
      let current = [...original];
      let reads = 0;
      let writes = 0;
      t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
        if (text.startsWith('update')) { writes++; return { rows: [] }; }
        reads++;
        if (reads === 1) return { rows: [[...original.slice(0, 6), null]] };
        const active = change !== 'inactive';
        if (!text.includes('from "mcp_tokens"')) {
          if (text.includes('from "org_members"')) return { rows: [['member', active, 4]] };
          return { rows: active ? [['employee', 'helper', 'standard', [], false, null, 'user', 3]] : [] };
        }
        assert.match(text, /"mcp_tokens"\."org_id" = \$\d+/);
        assert.match(text, /"mcp_tokens"\."id" = \$\d+/);
        if (change === 'missing') return { rows: [] };
        return { rows: [[...current, ...(kind === 'human' ? ['guest', active, 4]
          : active ? ['employee', 'helper', 'standard', [], false, null, 'user', 3, 4] : Array(9).fill(null))]] };
      });
      let entered!: () => void;
      let release!: () => void;
      const comparing = new Promise<void>(resolve => { entered = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      const compare = bcrypt.compare;
      t.mock.method(bcrypt, 'compare', async (value: string, stored: string) => {
        entered();
        await resume;
        return compare(value, stored);
      });
      const pending = resolveMcpPrincipal(raw);
      await Promise.race([comparing, pending.then(() => assert.fail('expected a cold comparison'))]);
      current = [...original];
      if (change === 'rotation') current[5] = await bcrypt.hash(raw, 4);
      if (change === 'revocation') current[8] = new Date();
      if (change === 'identity') current[kind === 'human' ? 2 : 3] = 'different';
      if (change === 'org') current[1] = 'other';
      if (change === 'kind') current[4] = kind === 'human' ? 'agent' : 'human';
      current[6] = 2;
      current[7] = ['read:tasks'];
      release();
      if (change === 'scopes') {
        const principal = await pending;
        assert.deepEqual(principal.scopes, ['read:tasks']);
        const auth = firstClassMcpAuthentication(principal);
        assert.equal(auth?.token_authorization_version, 2);
        assert.equal(auth?.membership_authorization_version, 4);
        assert.equal(auth?.employee_authorization_version, kind === 'agent' ? 3 : null);
        assert.deepEqual(auth?.scopes, ['read:tasks']);
      } else {
        await assert.rejects(pending, { status: change === 'inactive' ? 403 : 401 });
        assert.equal(cache.stats().size, 0);
      }
      assert.deepEqual([reads, writes], [2, 0]);
    });
  }
}

for (const mode of ['ordinary', 'oauth-prefix', 'direct']) {
  test(`${mode} historical gateway cold and warm query counts`, async t => {
    cache.clear();
    const raw = (mode === 'oauth-prefix' ? 'deft_oat_' : '') + randomBytes(32).toString('base64url');
    const row = ['employee', 'org', 'helper', await bcrypt.hash(raw, 4), 'standard', [], false, null, true];
    let reads = 0;
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      reads++;
      return { rows: text.includes('from "agent_employees"') ? [row] : [] };
    });
    const resolve = mode === 'direct' ? resolveGatewayToken : resolveMcpPrincipal;
    const cold = await resolve(raw);
    assert.equal(reads, mode === 'direct' ? 2 : 3);
    reads = 0;
    assert.deepEqual(await resolve(raw), cold);
    assert.equal(reads, mode === 'direct' ? 1 : 2);
    assert.equal(cache.stats().gateway_compares, 1);
  });
}

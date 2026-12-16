import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import pg from 'pg';

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

test('MCP cold connection checks share slots across transports and preserve warm gateway access', async (t) => {
  const previous = process.env.DEFT_INVITE_TRUSTED_PROXIES;
  t.after(() => {
    if (previous === undefined) delete process.env.DEFT_INVITE_TRUSTED_PROXIES;
    else process.env.DEFT_INVITE_TRUSTED_PROXIES = previous;
  });
  process.env.DEFT_INVITE_TRUSTED_PROXIES = '192.0.2.100';
  const { mcpServerV1Routes: app } = await import('../src/routes/mcp-server-v1.js');
  const warm = randomBytes(32).toString('base64url');
  const row = ['employee', 'org', 'helper', await bcrypt.hash(warm, 4), 'standard', [], false, null, true];
  const first = latch();
  const second = latch();
  const release = latch();
  let scans = 0;
  t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
    if (!text.includes('from "agent_employees"')) return { rows: [] };
    if (text.includes('limit')) return { rows: [row] };
    scans++;
    if (scans === 1) return { rows: [row] };
    if (scans === 2 || scans === 3) {
      const slot = scans;
      (slot === 2 ? first : second).open();
      await release.promise;
      if (slot === 2) throw new Error('temporary database failure');
    }
    return { rows: [] };
  });
  async function request(peer: string, method: string, rpc: boolean, forwarded = '', key = randomBytes(32).toString('base64url')) {
    const params = { name: 'list_my_tasks', arguments: {} };
    return app.request(rpc ? '/' : '/' + method, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded },
      body: JSON.stringify(rpc ? { jsonrpc: '2.0', id: 7, method, params } : params),
    }, { incoming: { socket: { remoteAddress: peer } } });
  }
  async function busy(response: Response, rpc: boolean) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('www-authenticate'), null);
    const retry = response.headers.get('retry-after');
    assert.match(retry ?? '', /^[1-9][0-9]*$/);
    const body = await response.json();
    const details = rpc ? body.error.data : body.error;
    assert.equal(details.code, 'rate_limited');
    assert.equal(details.retry_after, Number(retry));
    if (rpc) {
      assert.equal(body.id, 7);
      assert.equal(body.error.code, -32000);
      assert.equal(details.status, 429);
    }
  }
  const peer = '192.0.2.1';
  const proxy = '192.0.2.100';
  assert.equal((await request(peer, 'ping', false, '', warm)).status, 200);
  const a = request(peer, 'ping', true);
  await Promise.race([first.promise, a.then(() => assert.fail('first source did not enter'))]);
  try {
    // Same peer cannot take both slots by changing an untrusted header.
    const same = request(peer, 'tools/call', false, '192.0.2.9');
    await busy(await Promise.race([same, second.promise.then(() => assert.fail('same source claimed both slots'))]), false);
    await busy(await request(proxy, 'tools/call', true, '192.0.2.9, ' + peer), true);
    const b = request(proxy, 'ping', false, '192.0.2.2');
    await Promise.race([second.promise, b.then(() => assert.fail('second source did not enter'))]);
    for (const rpc of [true, false]) {
      for (const method of ['tools/call', 'ping', 'tools/list']) {
        await busy(await request('192.0.2.3', method, rpc), rpc);
      }
      assert.equal((await request(peer, 'ping', rpc, '', warm)).status, 200);
    }
    assert.equal(scans, 3);
    release.open();
    assert.equal((await a).status, 500);
    assert.equal((await b).status, 401);
    assert.equal((await request(peer, 'ping', false)).status, 401);
    assert.equal(scans, 4);
  } finally {
    release.open();
  }
});

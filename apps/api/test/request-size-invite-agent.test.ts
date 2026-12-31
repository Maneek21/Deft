import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_LIMITS } from '@deft/app-kit/core';
import { Hono } from 'hono';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { appDeveloperRoutes } from '../src/routes/app-developer.js';
import { inviteRoutes } from '../src/routes/invites.js';

const app = new Hono();
app.route('/api/invites', inviteRoutes);
app.route('/api/agent-channel/v1', agentChannelRoutes);
app.route('/api/app-developer', appDeveloperRoutes);

const inviteLimit = 64 * 1024;
const channelLimit = 1024 * 1024;
const event = { event_id: 'event', claim_token: 'claim' };
const cases = [
  ['/api/invites/preview', inviteLimit, {}, 400],
  ['/api/invites/logo', inviteLimit, {}, 400],
  ['/api/invites/accept', inviteLimit, {}, 400],
  ['/api/agent-channel/v1/accept', channelLimit, event, 401],
  ['/api/agent-channel/v1/reconcile', channelLimit, { ...event, runtime_request_key: 'key' }, 401],
  ['/api/agent-channel/v1/ack', channelLimit, event, 401],
  ['/api/agent-channel/v1/reply', channelLimit, { ...event, content: 'Hello' }, 401],
  ['/api/agent-channel/v1/status', channelLimit, { state: 'idle' }, 401],
  ['/api/app-developer/pair/exchange', APP_LIMITS.package_bytes, {}, 400],
  ['/api/app-developer/install', APP_LIMITS.package_bytes, {}, 400],
] as const;

for (const [path, limit, input, status] of cases) {
  test('POST ' + path + ' enforces its body limit without credentials', async () => {
    const send = (body: BodyInit, headers: Record<string, string> = {}) => app.request(path, {
      method: 'POST', body, duplex: 'half',
      headers: { 'Content-Type': 'application/json', ...headers },
    } as RequestInit);
    const expected = path.endsWith('/install')
      ? { error: 'App package is too large', code: 'APP_INVALID_PACKAGE' }
      : { error: 'Request body is too large', code: 'VALIDATION_ERROR' };

    const json = JSON.stringify(input);
    const fits = json.padEnd(limit);
    assert.equal((await send(fits, { 'Content-Length': String(limit) })).status, status);
    assert.equal((await send(fits)).status, status);

    if (path.endsWith('/reply')) {
      const full = '{"event_id":"event","claim_token":"claim","content":"' + '\\u0061'.repeat(16_000)
        + '","summary":"' + '\\u0062'.repeat(2_000) + '"}';
      const short = await send(json);
      assert.equal(short.status, 401);
      assert.equal((await send(full)).status, short.status);
    }

    const declared = await send(fits + ' ', { 'Content-Length': String(limit + 1) });
    const chunk = new TextEncoder().encode(' '.repeat(16 * 1024));
    let sent = 0;
    const streamed = await send(new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(sent === 0 ? new TextEncoder().encode(json.padEnd(chunk.length)) : chunk);
        sent += chunk.length;
        if (sent >= limit + 4 * chunk.length) controller.close();
      },
    }, { highWaterMark: 0 }));

    assert.deepEqual([declared.status, streamed.status], [413, 413]);
    assert.deepEqual(await declared.json(), expected);
    assert.deepEqual(await streamed.json(), expected);
    assert.ok(sent <= limit + chunk.length, 'reading stops at the first chunk over the limit');
  });
}

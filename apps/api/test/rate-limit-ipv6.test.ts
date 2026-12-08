import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

test('every shared per-IP guard groups /64 while IPv4 and authenticated identities retain their budgets', async () => {
  for (const kind of ['AUTH', 'INVITE', 'APP_RUNTIME', 'LOGIN_IP', 'MCP', 'WEBHOOK', 'OAUTH_PUBLIC', 'DEFAULT', 'UPLOAD', 'AGENT', 'AGENT_CHANNEL'])
    process.env[`DEFT_${kind}_RATE_LIMIT_PER_MINUTE`] = '1';
  process.env.DEFT_INVITE_TRUSTED_PROXIES = '10.0.0.2';
  const limits = await import('../src/middleware/rate-limit.js');
  for (const name of ['authLimiter', 'inviteLimiter', 'appRuntimeLimiter', 'loginIpLimiter', 'mcpLimiter', 'webhookLimiter', 'oauthRegisterIpLimiter', 'oauthTokenIpLimiter', 'defaultLimiter', 'uploadLimiter', 'agentLimiter', 'agentChannelLimiter'] as const) {
    const app = new Hono(); app.use('*', limits[name]); app.get('/', c => c.text('ok'));
    const send = (peer: string, headers: Record<string, string> = {}) => app.fetch(new Request('http://test/', { headers }), { incoming: { socket: { remoteAddress: peer } } });
    assert.equal((await send('2001:db8:1:2::1')).status, 200, name);
    assert.equal((await send('2001:0DB8:0001:0002:1234::9')).status, 429, name);
    assert.equal((await send('2001:db8:1:3::1')).status, 200, name);
    assert.equal((await send('192.0.2.7')).status, 200, name);
    assert.equal((await send('::ffff:c000:207')).status, 429, name);
    assert.equal((await send('192.0.2.8')).status, 200, name);
    assert.equal((await send('10.0.0.2', { 'x-forwarded-for': '2001:db8:7:8::1' })).status, 200, name);
    assert.equal((await send('10.0.0.2', { 'x-forwarded-for': '2001:db8:7:8::9' })).status, 429, name);
    assert.equal((await send('10.0.0.7', { 'x-forwarded-for': '192.0.2.99' })).status, 200, name);
    assert.equal((await send('10.0.0.7', { 'x-real-ip': '192.0.2.100', 'x-forwarded-for': '192.0.2.100' })).status, 429, name);
  }
});

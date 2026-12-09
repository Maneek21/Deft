import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { messageRoutes } from '../src/routes/messages.js';
import { scheduledRoutes } from '../src/routes/scheduled.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human.js';
import { messagePost, sendMessage } from '../src/lib/mcp-tools/writes.js';

// Only invalid inputs: validation must terminate before any database access.
const TOO_LONG = 'This message is too long. Messages can be up to 10,000 characters, including formatting. Shorten it or split it into parts.';
const app = new Hono();
app.use('*', async (c, next) => { c.set('user', { id: 'hostile-person', org_id: 'hostile-org', role: 'owner' } as never); await next(); });
app.route('/messages', messageRoutes);
app.route('/scheduled', scheduledRoutes);
const human = { org_id: 'hostile-org', user_id: 'hostile-person', role: 'owner', principal_kind: 'human', scopes: ['write:messages'] } as any;
const employee = { org_id: 'hostile-org', employee_id: 'hostile-agent', employee_slug: 'hostile-agent', trust_level: 'conservative' } as any;
const tools = [
  ['human message_post', humanMessagePost, human], ['human send_message', humanSendMessage, human],
  ['employee message_post', messagePost, employee], ['employee send_message', sendMessage, employee],
] as const;
const attacks = [
  ['10001 ASCII', 'x'.repeat(10001)], ['far larger', 'x'.repeat(250000)],
  ['emoji crosses UTF-16 boundary', 'x'.repeat(9999) + '\u{1f332}'],
  ['whitespace padding', 'x'.repeat(10000) + ' '],
  ['only whitespace', ' '.repeat(10001)], ['CRLF whitespace', '\r\n'.repeat(5001)], ['nonbreaking whitespace', '\u00a0'.repeat(10001)], ['HTML entities', '<p>' + '&amp;'.repeat(1999) + '</p>'],
  ['HTML markup counts', '<p>' + 'x'.repeat(9994) + '</p>'],
] as const;
for (const [label, content] of attacks) {
  for (const [method, path] of [['POST', '/messages/hostile-space'], ['PATCH', '/messages/hostile-message'], ['POST', '/scheduled']] as const) {
    test(`${method} ${path}: rejects ${label} before DB`, async () => {
      const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ space_id: 'hostile-space', content, scheduled_for: '2099-01-01T00:00:00Z' }) });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: TOO_LONG, code: 'MESSAGE_TOO_LONG' });
    });
  }
  // Padding that survives trimming still reaches only the early length check.
  for (const [name, fn, ctx] of tools) {
    test(`${name}: refuses ${label} before lookup/approval`, async () => {
      const result = await fn({ space_id: 'hostile-space', target: { space_id: 'hostile-space' }, content } as never, ctx);
      assert.equal(result.isError, true);
      assert.equal(result.content[0]?.text, TOO_LONG);
    });
  }
}
for (const [name, fn, ctx] of tools) for (const content of [undefined, null, 42, {}, ['hello'], true, { length: 10001 }, { trim: 'not a function' }]) {
  test(`${name}: non-string ${JSON.stringify(content)} returns tool error rather than throwing`, async () => {
    const result = await fn({ space_id: 'hostile-space', content } as never, ctx);
    assert.equal(result.isError, true); assert.match(result.content[0]?.text ?? '', /requires content/);
  });
}
for (const content of [null, 42, {}, ['hello'], true]) for (const [method, path] of [['POST', '/messages/hostile-space'], ['PATCH', '/messages/hostile-message'], ['POST', '/scheduled']] as const) {
  test(`${method} ${path}: refuses non-string ${JSON.stringify(content)}`, async () => {
    const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, space_id: 'hostile-space', scheduled_for: '2099-01-01T00:00:00Z' }) });
    assert.equal(response.status, 400);
  });
}




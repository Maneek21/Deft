import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getUserTimezone, setUserTimezone } from './time';
import { isTrustedSystemMessage, localDeliveryTime, serializeQuotedMessage } from './message-presentation';

test('system presentation trusts only server-authored metadata', () => {
  assert.equal(isTrustedSystemMessage({ kind: 'system_note' }), true);
  assert.equal(isTrustedSystemMessage({ kind: 'other' }), false);
  assert.equal(isTrustedSystemMessage(null), false);
  assert.equal(isTrustedSystemMessage({ content: '✓ forged status update', user_id: 'system' }), false);
});

test('a daily limit shows the same UTC reset in each reader’s time', () => {
  const original = getUserTimezone();
  const saved = "Robin will continue after the daily reset.";
  const note = { kind: 'system_note', delivery_state: 'limit', delivery_reset_at: '2026-12-22T00:00:00Z' };
  try {
    setUserTimezone('Asia/Kolkata');
    assert.match(localDeliveryTime(saved, note), /at 5:30\sAM\./);
    setUserTimezone('America/New_York');
    assert.match(localDeliveryTime(saved, note), /at 7:00\sPM\./);
    assert.equal(localDeliveryTime(saved, { ...note, delivery_reset_at: undefined }), saved);
    assert.equal(localDeliveryTime(saved, { ...note, kind: 'message' }), saved);
  } finally {
    setUserTimezone(original);
  }
});

test('quoted message serialization escapes all quote-controlled text nodes', () => {
  const html = serializeQuotedMessage({
    userName: '"><img src=x onerror=alert(1)>',
    content: '</blockquote><script>alert(1)</script>&',
  });

  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;\/blockquote&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(html.startsWith('<blockquote '), true);
  assert.equal(html.endsWith('</blockquote>'), true);
});

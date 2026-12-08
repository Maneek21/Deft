/**
 * The standup's chat evidence reads "1 message was posted", not "1 messages
 * were posted" (release 164, finding 030).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('chat activity evidence uses the right number', async () => {
  const { chatActivityEvidenceText } = await import('../src/lib/standup-automation.js');
  assert.equal(chatActivityEvidenceText(1, 'general'), '1 message was posted in #general.');
  assert.equal(chatActivityEvidenceText(2, 'general'), '2 messages were posted in #general.');
  assert.equal(chatActivityEvidenceText(0, 'ops'), '0 messages were posted in #ops.');
});

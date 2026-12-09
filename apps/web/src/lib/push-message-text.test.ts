import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MESSAGE_TEXT_LABEL, messageTextSetting } from './push-message-text';

test('message text in alerts is on for anyone who never chose', () => {
  assert.deepEqual(messageTextSetting({ enabled: true }, true), { shown: true, checked: true });
  assert.deepEqual(messageTextSetting({ enabled: true, message_previews: true }, true), { shown: true, checked: true });
  assert.deepEqual(messageTextSetting({ enabled: true, message_previews: false }, true), { shown: true, checked: false });
});

test('the choice is offered only with alerts on, and only where the workspace shows message text at all', () => {
  assert.equal(messageTextSetting({ enabled: false }, true).shown, false);
  assert.equal(messageTextSetting(undefined, true).shown, false);
  assert.equal(messageTextSetting({ enabled: true }, false).shown, false);
});

test('the browser notification settings offer the choice under its plain name and save it as message_previews', () => {
  assert.equal(MESSAGE_TEXT_LABEL, 'Show message text in alerts');
  const settings = readFileSync(new URL('../components/browser-notification-settings.tsx', import.meta.url), 'utf8');
  assert.match(settings, /messageTextSetting\(preferences, workspacePreviews\)/);
  assert.match(settings, /\{MESSAGE_TEXT_LABEL\}/);
  assert.match(settings, /message_previews: event\.target\.checked/);
});

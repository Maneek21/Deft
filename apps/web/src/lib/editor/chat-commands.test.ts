import assert from 'node:assert/strict';
import test from 'node:test';
import { registerChatCommands } from './chat-commands';
import { slashRegistry } from './commands';

test('the line for /remind names a duration, and a day with a time', () => {
  registerChatCommands();
  const remind = slashRegistry.all().find((command) => command.id === 'chat-remind');
  assert.match(remind?.description ?? '', /30m check email/);
  assert.match(remind?.description ?? '', /tomorrow 9am check email/);
});

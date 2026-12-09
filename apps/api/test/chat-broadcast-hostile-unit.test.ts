import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';

const cases: Array<[string, string, boolean, boolean]> = [
  ['mixed case and punctuation', '(@HERE), @All! @CHANNEL?', true, true],
  ['mixed legacy tokens', '<@here|Online> <@channel|Everyone>', true, true],
  ['ordinary word neighbours', 'some@all @alligator @hereafter @channel_name', false, false],
  ['email addresses', 'ops@here.com ops+alerts@all.example ops@channel.test', false, false],
  ['unicode letters and digits', '猫@all @here猫 १@channel @all१', false, false],
  ['closed inline code', '`@all` and `@here`', false, false],
  ['closed fenced code', '```js\n@channel\n@here\n```', false, false],
  ['HTML code', '<PRE><code>@all @here</code></PRE>', false, false],
  ['code followed by real broadcast', '`@here` then @all', false, true],
  ['nonbreaking space entity', 'Hello&nbsp;@here!', true, false],
  ['unterminated fenced code', '```js\n@all\n@here', false, false],
  ['unterminated HTML code', '<pre><code>@all @here', false, false],
  ['nested HTML code', '<pre><pre>@here</pre> @all</pre>', false, false],
  ['multiline inline code', '`example\n@all\n@here`', false, false],
  ['double backtick inline code', '`` literal ` @all @here ``', false, false],
];

for (const [name, content, here, all] of cases) {
  test(`broadcast parser: ${name}`, () => {
    assert.deepEqual(parseBroadcast(content), { here, all });
  });
}

test('broadcast ids in every recognized case never become person ids', () => {
  assert.deepEqual(parseMentions('<@ALL|All> <@HERE|Here> <@Channel|Channel>').userIds, []);
});

test('mixed person and broadcast tokens retain only the real person', () => {
  assert.deepEqual(parseMentions('<@all|All> <@made-up-person|Pat> <@here|Here> <@channel|All>').userIds, ['made-up-person']);
});

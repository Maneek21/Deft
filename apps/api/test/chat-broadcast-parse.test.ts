import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';
import { shouldFollowThread } from '../src/lib/defty-thread-follow.js';

const none = { here: false, all: false };

test('both composers: the legacy token and plain text', () => {
  assert.deepEqual(parseBroadcast('<@here|here> the build is red'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('<@all|all> standup moved'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('@here the build is red'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('<p>Heads up @all: fire drill at 3</p>'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('@channel please read'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('Ready?&nbsp;@HERE'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('(@all) and @here.'), { here: true, all: true });
});

test('plain text counts only as a word of its own', () => {
  for (const text of ['mail ops@here.com', 'see x@all', '@allison is out', '@here.com is down', '@all-hands at 4', 'a@here']) {
    assert.deepEqual(parseBroadcast(text), none, text);
  }
});

test('code never broadcasts', () => {
  for (const text of ['type `@all` to ping', '```\n@all\n```', '<code>@here</code>', '<pre><code>@all</code></pre>', '<pre>@all</pre>']) {
    assert.deepEqual(parseBroadcast(text), none, text);
  }
  assert.deepEqual(parseBroadcast('`@here` means everyone online, @all means everyone'), { here: false, all: true });
});

test('Defty does not follow up a thread reply addressed to @here or @all', async () => {
  const input = { orgId: 'org', spaceId: 'space', triggerMessageId: 't', spaceType: 'public', parentId: 'root', authorId: 'human', mentionsHuman: false };
  const deps = { loadContext: async () => ({ deftyUserId: 'defty', authorIsHuman: true, latest: { userId: 'defty', createdAt: new Date() }, pending: null }) };
  for (const content of ['<@here|here> who has the key?', '@all who has the key?']) {
    assert.equal(await shouldFollowThread({ ...input, content }, deps), false, content);
  }
  assert.equal(await shouldFollowThread({ ...input, content: 'who has the key?' }, deps), true);
});

test('here, all and channel are never person ids', () => {
  const parsed = parseMentions('<@here|here> <@all|all> <@channel|channel> <@u-1|Mia> <span data-mention-uuid="all">@all</span>');
  assert.deepEqual(parsed.userIds, ['u-1']);
  assert.equal(parsed.here, true);
  assert.equal(parsed.all, true);
});

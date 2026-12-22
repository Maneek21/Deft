import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';
import { shouldFollowThread } from '../src/lib/defty-thread-follow.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';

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

test('literal Markdown type arguments separate broadcast words on either side', () => {
  const here = { here: true, all: false };
  const all = { here: false, all: true };
  for (const text of ['@here<Value>next', '@Here<t>0', '@here<v>l']) {
    assert.deepEqual(parseBroadcast(text), here, text);
  }
  for (const text of ['Array<string>@all', 'Map<number>@channel', 'o<r>@all', 'l<h>@all']) {
    assert.deepEqual(parseBroadcast(text), all, text);
  }
  assert.deepEqual(parseMentions('Check @here<T>now and Array<string>@channel'), { userIds: [], here: true, all: true });
  for (const text of ['user<em>@all</em>', '<p>Array<string>@all</p>', '`Array<string>@all`', '@he<T>re']) {
    assert.deepEqual(parseBroadcast(text), none, text);
  }
});

test('only a completed inline link hides the raw tag in its label', () => {
  const all = { here: false, all: true };
  assert.deepEqual(parseBroadcast('[Array<string>@all](/tasks)'), none);
  assert.deepEqual(parseBroadcast('[Array<string>@all]'), all);
  assert.deepEqual(parseBroadcast('[Array<string>@all][tasks]\n\n[tasks]: /tasks'), all);
  assert.deepEqual(parseBroadcast('![Array<string>@all](/photo) [Map<number>@here](/tasks)'), none);
  assert.deepEqual(parseBroadcast('Array<string>@all and [Map<number>@here](/tasks)'), all);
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

test('Markdown code of every shape never broadcasts; text stays text across inline tags and entities', () => {
  for (const text of ['``@all``', '`` a ` @here ``', '~~~\n@all\n~~~', 'see:\n\n    @all ping\n', '\t@here', '````\n```\n@all\n````',
    '<p>ops<strong>@here</strong>.com</p>', '@all&#105;son', '<p>x<em>@all</em>y</p>']) {
    assert.deepEqual(parseBroadcast(text), none, JSON.stringify(text));
  }
  assert.deepEqual(parseBroadcast('<p>ship it</p><p>@here</p>'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('``@here`` then @all'), { here: false, all: true });
});

test('an agent named All, Here or Channel never takes the broadcast word', () => {
  for (const name of ['All', 'Here', 'Channel']) {
    const content = `@${name.toLowerCase()} the release is out`;
    const result = normalizePlainAgentMentions(content, [{ userId: 'agent-1', name, slug: name.toLowerCase() }]);
    assert.equal(result.content, content, name);
    assert.deepEqual(result.resolvedUserIds, [], name);
  }
});

test('a person named All, Here or Channel is that person, never a broadcast', () => {
  for (const text of ['<@person-1|All> please review', '<@person-1|here> are you in?', '<p><span data-type="mention" data-mention-uuid="person-1">@Channel</span> ok</p>']) {
    assert.deepEqual(parseBroadcast(text), none, text);
  }
  assert.deepEqual(parseBroadcast('<@person-1|All> and @here'), { here: true, all: false });
});

test('code inside a blockquote is still code; CRLF fences close', () => {
  for (const text of ['> ~~~\n> @all\n> ~~~', '>     @all', '> > ```\n> > @here\n> > ```']) {
    assert.deepEqual(parseBroadcast(text), none, JSON.stringify(text));
  }
  assert.deepEqual(parseBroadcast('> heads up @all'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('```\r\n@here\r\n```\r\n@all'), { here: false, all: true });
});

test('inline HTML elements do not separate a broadcast handle from a word', () => {
  for (const tag of ['STRONG', 'section', 'SECTION', 'iframe sandbox', 'button disabled']) {
    assert.deepEqual(parseBroadcast(`word<${tag}>@all`), none, tag);
    assert.deepEqual(parseBroadcast(`@here<${tag}>now`), none, tag);
  }
  assert.deepEqual(parseBroadcast('word<BR>@all'), { here: false, all: true });
});

test('a PascalCase type separates a broadcast from a word unless it is paired markup', () => {
  assert.deepEqual(parseBroadcast('word<Section>@all'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('@here<Section>now'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('word<Section>@all</Section>'), none);
  assert.deepEqual(parseBroadcast('@here<Section>now</Section>'), none);
});

test('underscores in the last two host labels leave code and emphasis in effect', () => {
  for (const text of ['http://a_b` @here`', 'https://a_b.example` @here`', 'http://a.b_c/path` @here`',
    'www.a_b.example` @here`', 'www._` @here`']) {
    assert.deepEqual(parseBroadcast(text), none, text);
  }
  for (const text of ['http://l_]_| @all_', '_@all www.a_@', '_@all www._@', 'a@.http://a]_| @all_']) {
    assert.deepEqual(parseBroadcast(text), { here: false, all: true }, text);
  }
  for (const text of ['http://a_b.docs.example` @here`', 'https://docs.example/a_b` @here`', 'www.a.b` @here`']) {
    assert.deepEqual(parseBroadcast(text), { here: true, all: false }, text);
  }
});

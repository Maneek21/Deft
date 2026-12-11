// Blind tester (#769 + #776): broadcast words and person tokens, judged by the spec only.
// Pure: no database. Made-up people only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast } from '../src/lib/broadcast-text.js';
import { BROADCAST_HANDLES, parseMentions } from '../src/lib/mentions.js';

const none = { here: false, all: false };
const all = { here: false, all: true };
const here = { here: true, all: false };
const both = { here: true, all: true };
const show = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 40)}…(${text.length})…${text.slice(-30)}` : text);

function expectEach(cases: Array<[string, { here: boolean; all: boolean }]>) {
  const wrong: string[] = [];
  for (const [text, expected] of cases) {
    const got = parseBroadcast(text);
    if (got.here !== expected.here || got.all !== expected.all) {
      wrong.push(`${show(text)} expected ${JSON.stringify(expected)} got ${JSON.stringify(got)}`);
    }
  }
  assert.deepEqual(wrong, []);
}

test('blind: the three handles, any case, as words of their own', () => {
  assert.deepEqual([...BROADCAST_HANDLES].sort(), ['all', 'channel', 'here']);
  expectEach([
    ['@all', all], ['@ALL', all], ['@All', all], ['@aLl', all],
    ['@here', here], ['@HERE', here], ['@Here', here],
    ['@channel', all], ['@CHANNEL', all], ['@Channel', all],
    ['@all.', all], ['@all...', all], ['@all,', all], ['@all!', all], ['@all?', all], ['@all:', all], ['@all;', all],
    ['(@here)', here], ['[@all]', all], ['"@all"', all], ["'@here'", here], ['{@channel}', all],
    ['hey @all', all], ['@all hey', all], ['line one\n@here line two', here],
    ['@here and @all', both], ['@channel then @here', both],
    ['@all\tplease', all], ['tabs\t@here', here],
    ['@all now', all], ['now @here', here],
  ]);
});

test('blind: never part of a longer word, an address or a handle', () => {
  expectEach([
    ['ops@here.com', none], ['mail ops@here.com today', none], ['x@all', none], ['a@channel', none],
    ['@alligator', none], ['@allison', none], ['@here-now', none], ['@here_now', none], ['@heretic', none],
    ['@channels', none], ['@channel-ops', none], ['@all-hands', none], ['@all_hands', none],
    ['@here.com', none], ['@all.example', none], ['@all.io is down', none],
    ['@all2', none], ['@here9', none], ['9@here', none], ['_@all', none], ['@all_', none],
    ['@@all', none], ['@all@all', none], ['@here@example.org', none],
    ['@allé', none], ['é@all', none], ['@alĺ', none], // combining accent joins the word
    ['@hereनमस्ते', none], ['名@all', none],
  ]);
});

test('blind: lookalikes are not the handle', () => {
  expectEach([
    ['＠all', none], // fullwidth commercial at
    ['﹫all', none], // small commercial at
    ['@аll', none], // Cyrillic a
    ['@hеre', none], // Cyrillic e
    ['@аӏӏ', none],
    ['@ all', none], ['@ here', none],
    ['@​all', none], // zero-width space between @ and all
    ['all', none], ['here', none], ['channel', none], ['#all', none], ['#here', none],
  ]);
});

test('blind: code of every shape is quiet; text beside it still counts', () => {
  expectEach([
    ['`@all`', none], ['`@here` please', none], ['``@all``', none], ['`` @channel ``', none],
    ['```\n@all\n```', none], ['```js\n@here\n```', none], ['~~~\n@all\n~~~', none],
    ['```\n@all', none], // unclosed fence runs to the end
    ['    @all', none], ['\t@here', none], ['intro\n\n    @all ping', none],
    ['<code>@all</code>', none], ['<pre>@here</pre>', none], ['<pre><code>@all</code></pre>', none],
    ['<p><code>@all</code></p>', none], ['<p>see <code>@here</code></p>', none],
    ['`@here` but @all', all], ['@here `@all`', here], ['```\n@all\n```\n@here', here],
    ['<p><code>@all</code> and @here</p>', here],
    ['`<@all|all>`', none], ['```\n<@here|here>\n```', none],
  ]);
});

test('blind: an indented line after a paragraph is not code (lazy continuation)', () => {
  expectEach([
    ['heads up\n    @all please read', all],
    ['heads up\n\t@here', here],
  ]);
});

test('blind: an unmatched backtick is a literal, not code', () => {
  expectEach([
    ['a ` then @all', all],
    ['`@here', here],
  ]);
});

test('blind: web addresses swallow the handle; a space ends the address', () => {
  expectEach([
    ['https://x/@all', none], ['https://x.test/u/@here', none], ['http://x.test/?to=@all', none],
    ['https://x.test/#@channel', none], ['see https://x.test/@all now', none],
    ['www.x.test/@all', none], ['WWW.x.test/@here', none], ['HTTPS://X.TEST/@all', none], ['Https://x.test/@all', none],
    ['ftp://files.test/@all', none], ['sftp://h.test/@here', none], ['git+ssh://h.test/@all', none],
    ['<https://x.test/@all>', none], ['(https://x.test/@all)', none], ['[docs](https://x.test/@all)', none],
    ['<p>https://x.test/@all</p>', none], ['<p><a href="https://x.test/@all">docs</a></p>', none],
    ['![pic](https://x.test/@here.png)', none],
    ['https://x/ @all', all], ['https://x.test/ @here', here], ['www.x.test @all', all],
    ['https://x.test/\n@all', all], ['https://x.test/@here @all', all],
    ['<https://x.test/> @all', all], ['[docs](https://x.test/) @here', here],
    ['https://x.test/@all `@here`', none],
  ]);
});

test('blind: legacy and person tokens', () => {
  expectEach([
    ['<@here|here> build red', here], ['<@all|all> standup moved', all],
  ]);
  const mixed = parseMentions('<@here|here> <@ALL|All> <@Channel|channel> <@u-mira|Mira Okafor> <span data-mention-uuid="Here">@Here</span>');
  assert.deepEqual(mixed.userIds, ['u-mira']);
  assert.equal(mixed.here, true);
  assert.equal(mixed.all, true);
  // A person called "All" is a person, not a broadcast: the label is not a word in the text.
  const named = parseMentions('<@u-all-person|all> ship it');
  assert.deepEqual(named.userIds, ['u-all-person']);
  assert.deepEqual({ here: named.here, all: named.all }, none);
});

test('blind: native person tokens count only when native mentions are on', () => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    assert.deepEqual(parseMentions('hi [[deft:person:u-jonas]]').userIds, ['u-jonas']);
    assert.deepEqual(parseMentions('hi [[deft:person:all]]').userIds, []);
    assert.deepEqual(parseMentions('hi [[deft:person:HERE]]').userIds, []);
    const viaToken = parseMentions('[[deft:person:all]]');
    assert.deepEqual({ here: viaToken.here, all: viaToken.all }, none);
    // Malformed tokens name nobody.
    for (const text of ['[[deft:person:]]', '[[deft:person:-x]]', '[[deft:person:u-1]', '[deft:person:u-1]]', '[[deft:people:u-1]]', '[[deft:person:u 1]]']) {
      assert.deepEqual(parseMentions(text).userIds, [], show(text));
    }
    // A task token is not a person.
    assert.deepEqual(parseMentions('[[deft:task:t-1]]').userIds, []);
    // Inside code the token is shown as code, not as a mention.
    assert.deepEqual(parseMentions('`[[deft:person:u-jonas]]`').userIds, []);
    assert.deepEqual(parseMentions('```\n[[deft:person:u-jonas]]\n```').userIds, []);
    // Duplicate tokens name one person once.
    assert.deepEqual(parseMentions('[[deft:person:u-jonas]] [[deft:person:u-jonas]] <@u-jonas|Jonas>').userIds, ['u-jonas']);

    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'false';
    assert.deepEqual(parseMentions('hi [[deft:person:u-jonas]]').userIds, []);
    delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    assert.deepEqual(parseMentions('hi [[deft:person:u-jonas]]').userIds, []);
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'TRUE';
    assert.deepEqual(parseMentions('hi [[deft:person:u-jonas]]').userIds, []);
  } finally {
    if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before;
  }
});

test('blind: more than the native token limit does not throw and still finds broadcasts', () => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    const many = Array.from({ length: 150 }, (_, i) => `[[deft:person:u-${i}]]`).join(' ');
    const parsed = parseMentions(`${many} @all`);
    assert.equal(parsed.all, true);
  } finally {
    if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before;
  }
});

test('blind: huge and hostile inputs stay fast and correct', () => {
  const cases: Array<[string, { here: boolean; all: boolean }]> = [
    ['x ' + '`'.repeat(20000) + '@all', all], // an unmatched run mid-line is literal
    ['`'.repeat(20000) + '@all', none], // at line start it opens a fence: @all is its info string
    ['a'.repeat(50000) + ' @here', here],
    ['https://x.test/' + '@all'.repeat(5000), none],
    ['<'.repeat(20000) + ' @all', all],
    ['[' .repeat(20000) + '@here', here],
    ['*'.repeat(20000) + ' @all', all],
    ['<code>'.repeat(5000) + '@all', none],
    ['```\n'.repeat(3001) + '@all', none],
    ['@al'.repeat(30000), none],
    ['x@all '.repeat(20000), none],
  ];
  const started = performance.now();
  expectEach(cases);
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
});

// Shapes where the spec does not settle the answer: recorded, not asserted.
test('blind: observations (not assertions)', () => {
  const rows = ['*@all*', '_@here_', '**@all**', '~~@all~~', '> @all', '- @here', '# @all', '| @all |\n|---|', '\\@all',
    '&#64;all', '[@all](https://x.test/)', '<p><a href="https://x.test/">@here</a></p>', 'mailto:@all', '@all​',
    '<p>@all</p>', '<!-- @all -->', '<!-- @all --> @here', '<script>@all</script>'];
  for (const row of rows) console.log(`# observe ${show(row)} -> ${JSON.stringify(parseBroadcast(row))}`);
});

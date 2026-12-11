// Review of the #769 + #776 stack (Opus, 11 Dec): a handle inside a web address is part of the address, not a word.
// The web shows the address as one link, so ".../@all" or "?to=@here" pinging a channel would surprise everyone.
// A word beside an address, or anywhere else in the message, still counts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast } from '../src/lib/mentions.js';

const N = { here: false, all: false };
const A = { here: false, all: true };
const H = { here: true, all: false };

const cases: [string, string, { here: boolean; all: boolean }][] = [
  // Quiet: the handle is inside the address the reader sees.
  ['a bare address with /@all', 'see https://social.example/@all for it', N],
  ['a bare address with /@channel', 'https://social.example/u/@channel', N],
  ['an autolink', '<https://social.example/@all>', N],
  ['a www address with /@here', 'www.social.example/@here', N],
  ['a link whose text is its address (rich text)', '<p><a href="x">https://social.example/@all</a></p>', N],
  ['a bare address in rich text', '<p>see https://social.example/@here today</p>', N],
  ['a query value', 'https://forms.example/?to=@here', N],
  ['a fragment', 'http://docs.example/page#@all', N],
  ['an address in emphasis', '*https://social.example/@all*', N],
  ['an upper-case scheme', 'HTTPS://SOCIAL.EXAMPLE/@ALL', N],
  // Loud: the handle is a word of its own beside or after an address.
  ['a handle after an address and a space', 'https://social.example/x @all', A],
  ['a handle before an address', '@here https://social.example/x', H],
  ['a handle on the next line', 'https://social.example/x\n@all', A],
  ['a handle in a link label beside the address', '[@all](https://social.example/x)', A],
  ['a scheme without an address is just a word', 'cc:@all', A],
  ['text that only looks like www', 'awww.@all ok @here', H],
  ['an address and a handle in rich text', '<p>https://social.example/x <b>@all</b></p>', A],
  ['many dotted letters (no address) before a handle', `${'a.'.repeat(2000)} @all`, A],
  // Review r10: code inside an image's alt text is not shown, and leaves nothing behind for the text after it.
  ['an address right after an image whose alt text holds code', '![`aaaaaaaaaaaaaaaaaaa`](u)https://x/@all', N],
  ['an address after an image whose alt text holds code', 'x ![aa `b`](u) https://x/@all', N],
  ['a www address after an image whose alt text holds code', 'x ![ `b`](u) www.x.io/@all', N],
  ['code after such an image still ends an address', 'x ![`b`](u) `https://x/`@all', A],
];

for (const [name, input, expected] of cases) {
  test(`r9: ${name}`, () => {
    assert.deepEqual(parseBroadcast(input), expected, JSON.stringify(input));
  });
}

test('r10: code in an image\'s alt text changes nothing about the address after it', () => {
  for (let n = 0; n < 40; n++) {
    for (const tail of ['https://x/@all', ' https://x/@all', 'www.x.io/@here']) {
      const withCode = `x ![${'a'.repeat(n)} \`b\`](u)${tail}`;
      const plain = `x ![${'a'.repeat(n)} b](u)${tail}`;
      assert.deepEqual(parseBroadcast(withCode), parseBroadcast(plain), JSON.stringify(withCode));
      assert.deepEqual(parseBroadcast(withCode), N, JSON.stringify(withCode));
    }
  }
});

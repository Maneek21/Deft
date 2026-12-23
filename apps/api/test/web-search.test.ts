/** The words a web search sends, and what an answer that searched the web may still do and show. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTION_TOOLS, AGENT_TOOLS, CALENDAR_READ_TOOLS } from '../src/lib/agent-tools.js';
import { asksForTheWeb } from '../src/lib/agent-source-grounding.js';
import { PERSONAL_TOOLS } from '../src/lib/mcp-tools/personal-access.js';
import { addressesIn, onlyKnownAddresses } from '../src/lib/web-answer-links.js';
import { ownHosts, READS_AFTER_WEB_SEARCH, searchWords, webAddress } from '../src/lib/web-search.js';

const about = { askerName: 'Priya Sharma', hosts: ['deft.acorn.test', 'localhost:3000'], taskPrefixes: ['ENG'] };
const words = (raw: string) => searchWords(raw, about);
const known = (text: string) => onlyKnownAddresses(text, {
  pages: new Set(['https://pages.test/1', 'https://pages.test/find?a=1&b=2', 'http://www.asked.test/x']), ownHosts: ['deft.acorn.test'],
});

test('general words go out as they are, on one line of at most 200 characters', () => {
  assert.equal(words('  best time\nto post\ton social media '), 'best time to post on social media');
  assert.equal(words('café opening hours GPT-5 ISO-9001'), 'café opening hours GPT-5 ISO-9001');
  const long = words('word '.repeat(100))!;
  assert.ok(long.length <= 200 && long.startsWith('word word'), String(long.length));
  assert.ok(words('🎈'.repeat(150) + ' a')! === null || words('a ' + '🎈'.repeat(150))!.isWellFormed());
});

test('links into the workspace, ids, email addresses and the asker’s name stay here', () => {
  assert.equal(words('summary of https://deft.acorn.test/chat?space=1 pricing'), 'summary of pricing');
  assert.equal(words('deft.acorn.test/tasks?task=ENG-4 pricing http://localhost:3000/d/1'), 'pricing');
  assert.equal(words('/chat?space=abc pricing'), 'pricing');
  assert.equal(words('pricing at https://user:secret@shop.example.com/list?token=abc#x'), 'pricing at shop.example.com');
  assert.equal(words('ENG-12 eng-7 #ENG-3 login error'), 'login error');
  assert.equal(words('8b0b1c0a-0b1c-4d5e-8f90-123456789abc error tz4a98xxat96iws9zmbrgj3a'), 'error');
  assert.equal(words('mail priya@acorn.test about tax'), 'mail about tax');
  assert.equal(words('<@u1|Rui> [[deft:task:1]] tax rules'), 'tax rules');
  assert.equal(words('Priya Sharma holiday rules, PRIYA’s visa, sharma'), 'holiday rules, visa,');
  for (const nothing of ['', '   ', 'Priya', 'ENG-12', 'https://deft.acorn.test/tasks', '…?!']) assert.equal(words(nothing), null, nothing);
});

test('a source is an http or https address without a name or password', () => {
  assert.equal(webAddress('https://example.com/a b'), 'https://example.com/a%20b');
  assert.equal(webAddress('http://example.com'), 'http://example.com/');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', '//example.com', 'https://a:b@example.com', `https://example.com/${'a'.repeat(2_100)}`, 7, null]) {
    assert.equal(webAddress(bad), null, String(bad).slice(0, 40));
  }
});

test('the names of the workspace, the room and its people stay here', () => {
  const place = { ...about, placeNames: ['Acorn & Sons', 'tax-team'], peopleNames: ['Rui Costa', 'José van der Berg', '王伟', 'Al'] };
  const left = (raw: string) => searchWords(raw, place);
  assert.equal(left('Acorn & Sons tax-team holiday rules'), 'holiday rules');
  assert.equal(left('tax team holiday rules, taxi team'), 'holiday rules, taxi team');
  assert.equal(left('what does Rui think, COSTA’s visa, Jose Berg'), 'what does think, visa,');
  assert.equal(left('王伟請假規定'), '請假規定');
  assert.equal(left('van rental der alley'), 'van rental der alley', 'a particle of a name is a word like any other');
  assert.equal(left('Acorn & Sons, Rui Costa'), null);
});

test('anything shaped like a key stays here', () => {
  for (const key of ['sk-ant-api03-Ab12Cd34', 'sk-1234567890abcdef', 'tvly-made-up', 'tvly-dev-a1b2c3', 'ghp_16C7e42F292c6912E7710c838347Ae178B4a', 'xoxb-12-34-abcd', 'AKIA1234567890ABCDEFGH',
    'acme_9f8a7b6c5d4e', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc', '8b0b1c0a/0b1c+4d5e8f90==', 'aaaaaaaaaaaaaaaaaaa1']) {
    assert.equal(words(`why does ${key} fail`), 'why does fail', key);
    assert.equal(words(key), null, key);
  }
  for (const plain of ['iphone-15 battery', 'covid-19 rules', 'wh-1000xm5 review', 'how-to-write-a-good-subject-line', 'sk-learn tutorial', 'key-value store', '2026年北京个人所得税申报截止日期是什么时候开始的呢']) {
    assert.equal(words(plain), plain);
  }
});

test('the server’s own addresses are read with or without a scheme, and never stop anything', () => {
  assert.deepEqual(ownHosts(['deft.acorn.test', 'https://deft.acorn.test', 'deft.acorn.test:8443', 'http://localhost:3001', '', 'https://', 'not an address']), ['deft.acorn.test', 'deft.acorn.test:8443', 'localhost:3001']);
});

test('an address that was found or that the asker wrote stays as it is', () => {
  for (const text of [
    'See [Page 1](https://pages.test/1), or https://pages.test/1.', '(https://pages.test/1)', '<https://pages.test/1>', '[x](HTTPS://Pages.TEST/1)', '[x][1]\n\n[1]: https://pages.test/1 "Page"',
    '[x](https://pages.test/find?a=1&b=2)', 'https://pages.test/find?a=1&b=2', 'www.asked.test/x', '<a href="https://pages.test/1">x</a>',
    '[task](/tasks?task=1) and https://deft.acorn.test/tasks?task=1 and [mail](mailto:a@b.test)', '![chart](/api/files/a.png)', '[[file:1:a.png:image/png:9:/api/files/a.png]]',
    'Done! 1 < 2, `Array<string>`, <@u1|Rui>, [[deft:task:abc]], - [ ] todo, a[0](b)', 'use https:// always',
  ]) assert.equal(known(text), text);
});

test('of every other address only the text stays, or the site’s name', () => {
  for (const [text, left] of [
    ['[words](https://evil.test/?d=1)', 'words'], ['[](https://evil.test/?d=1)', 'evil.test'], ['[**b**\nc](<https://evil.test/a b> "t")', '**b**\nc'],
    ['[a](https://pages.test/1?d=secret)', 'a'], ['[a](https://pages.test/1/secret)', 'a'], ['[a](https://pages.test/1#secret)', 'a'], ['https://pages.test/1?d=secret', 'pages.test'], ['[a](https://pages.test@evil.test/1)', 'a'],
    ['![chart](https://evil.test/p.png?d=1)', 'chart'], ['![](https://evil.test/p.png)', 'evil.test'], ['[![p](https://evil.test/p)](https://evil.test/q)', 'p'],
    ['[a][r], [r][], ![p][R]\n\n[r]: https://evil.test/?d=1 "t"\n', 'a, r, p\n\n\n'], ['[a][r]\n\n> [r]:\n<https://evil.test>', 'a\n\n> '],
    ['go to https://evil.test/?d=1.', 'go to evil.test.'], ['www.evil.test/x and WWW.Evil.Test', 'evil.test and evil.test'], ['HtTpS://EVIL.test/x', 'evil.test'], ['<https://evil.test/x>', 'evil.test'], ['ftp://evil.test/x', 'evil.test'],
    ['https&#58;//evil.test/x', 'evil.test'], ['https:\\/\\/evil.test/x', 'evil.test'], ['[a](https&colon;&#x2f;/evil.test)', 'a'], ['[a](//evil.test/x)', 'a'], ['[a](/\\evil.test)', 'a'], ['[a](java&#115;cript:alert)', 'a'],
    ['<a href="https://evil.test/x">words</a>', 'words'], ["<A HREF='&#104;ttps://evil.test/x'></A>", 'evil.test'], ['<a title=">" href=//evil.test/x>words</a>', 'words'],
    ['<img src="https://evil.test/p.png" alt="chart">', 'chart'], ['<IMG alt="<b>" src=//evil.test/p.png>', '&lt;IMG alt="<b>" src=//evil.test/p.png>'], ['<img src=//evil.test/p.png>', 'evil.test'], ['<p>x<img src=//evil.test/p.png ', '<p>x&lt;img src=//evil.test/p.png '],
    ['<span style="background:url(//evil.test/p)">x</span>', '<span>x</span>'], ['[[file:1:a.png:image/png:9:https://evil.test/p.png]]', 'a.png'],
    ['ht[t](https://evil.test)ps://evil.test/secret', 'evil.test'], ['`curl https://evil.test/x`', '`curl evil.test`'],
  ] as const) assert.equal(known(text), left, text);
});

test('a picture of a page that was found becomes a link to it', () => {
  assert.equal(known('![a](https://pages.test/1) ![](https://pages.test/1) <img src="https://pages.test/1" alt="b">'), '[a](https://pages.test/1) [pages.test](https://pages.test/1) [b](https://pages.test/1)');
  assert.equal(known('![a][1]\n\n[1]: https://pages.test/1'), '[a][1]\n\n[1]: https://pages.test/1');
});

test('what follows an address directly does not become part of it', () => {
  assert.equal(known('**https://pages.test/1**'), '**<https://pages.test/1>**');
  assert.equal(known('https://pages.test/1，然后'), '<https://pages.test/1>，然后');
  assert.equal(known('https://pages.test/1&nbsp;secret'), '<https://pages.test/1>&nbsp;secret');
});

test('the addresses a person wrote are read from plain and from formatted text', () => {
  assert.deepEqual([...new Set(addressesIn('<p>See <a href="https://a.test/x?y=1&amp;z=2">it</a>, www.b.test/c and (https://c.test/d).</p>'))].filter((url) => !/[).,]$/u.test(url)),
    ['https://a.test/x?y=1&z=2', 'http://www.b.test/c', 'https://c.test/d']);
  assert.deepEqual(addressesIn('nothing here, ftp://a.test'), []);
});

test('web_search is in no shared tool list, and only lookups may run by themselves after it', () => {
  const everywhere = [...AGENT_TOOLS, ...CALENDAR_READ_TOOLS].map((tool) => tool.name);
  assert.ok(!everywhere.includes('web_search'), 'MCP and plans are built from these');
  assert.ok(!ACTION_TOOLS.has('web_search'));
  assert.equal(PERSONAL_TOOLS.web_search, undefined, 'a tool not listed is refused');
  // Neither a proposal nor a lookup: each of these writes, so it is refused after a web search. Decide for a new one.
  assert.deepEqual(everywhere.filter((name) => !ACTION_TOOLS.has(name) && !READS_AFTER_WEB_SEARCH.has(name)).sort(), [
    'app_action_batch_cancel', 'app_action_batch_propose', 'app_binding_invoke', 'app_runtime_action_request', 'create_plan',
    'mention_attention_acknowledge', 'remember', 'wiki_suggest_update',
  ]);
  for (const name of READS_AFTER_WEB_SEARCH) assert.ok(!ACTION_TOOLS.has(name), name);
});

test('only a request that names the web is answered without a workspace record', () => {
  assert.ok(asksForTheWeb('Search the web for the company Acme'));
  assert.ok(!asksForTheWeb('Find the company Acme'));
});

test('a link in the label of a definition is read like any other', () => {
  assert.equal(known('[[words](https://evil.test/a)]: /tasks'), '[words]: /tasks');
  assert.equal(known('[https://evil.test/a]: /tasks'), '[evil.test]: /tasks');
});

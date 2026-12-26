import assert from 'node:assert/strict';
import test from 'node:test';
import { barContent, linkWords, listContent, pinnedParts, shortAddress, type PinnedPart } from '../lib/pinned-content';

// Plain and Markdown messages (HTML ones need a browser: pinned-links-mounted.test.ts).
const links = (parts: PinnedPart[]) => parts.flatMap((part) => (part.kind === 'link' ? [[linkWords(part), part.href, part.newTab]] : []));
const words = (parts: PinnedPart[]) => parts.map((part) => (part.kind === 'text' ? part.text : part.kind === 'link' ? linkWords(part) : `{${part.kind}}`)).join('');

test('a bare address is shown short, starting with its site', () => {
  assert.equal(shortAddress('https://www.example.com/'), 'example.com');
  assert.equal(shortAddress('http://example.com/plan'), 'example.com/plan');
  assert.equal(shortAddress('https://example.com/a/very/long/path/to/one/page?with=a&lot=of#things'), 'example.com/a/very/long/path/to…');
  // What stands before an @ is a name to sign in with, not the site.
  assert.equal(shortAddress('https://bank.example@evil.test/login'), 'evil.test/login');
});

test('web links keep their own text, a bare address becomes a short one', () => {
  assert.deepEqual(links(pinnedParts('Plan: [the plan](https://example.com/p) and https://docs.example.com/a/very/long/path/to/one/page')), [
    ['the plan', 'https://example.com/p', true],
    ['docs.example.com/a/very/long/pa…', 'https://docs.example.com/a/very/long/path/to/one/page', true],
  ]);
});

test('a text that is another address does not hide where the link goes', () => {
  assert.deepEqual(links(pinnedParts('[https://bank.example/login](https://evil.test/x)')), [['evil.test/x', 'https://evil.test/x', true]]);
});

test('an address anywhere in the words of a link is replaced by the real one', () => {
  for (const label of ['(https://bank.example/login)', 'Sign in at https://bank.example/login now', 'http://bank.example', 'go to //bank.example', 'the www.bank.example page', 'HTTPS://BANK.example', 'https\u200b://bank.example']) {
    assert.deepEqual(links(pinnedParts(`[${label}](https://evil.test/x)`)), [['evil.test/x', 'https://evil.test/x', true]], label);
  }
  assert.deepEqual(links(pinnedParts('[https://bank.example](/tasks?project=1)')), [['/tasks?project=1', '/tasks?project=1', false]]);
});

test('words that name another site, or a file, are followed by the site the link goes to', () => {
  for (const [label, href, shown] of [
    ['docs.company.com', 'https://evil.test/x', 'docs.company.com (evil.test)'],
    ['bank.example/login', 'https://www.evil.test/x', 'bank.example/login (evil.test)'],
    ['Sign in at bank.example', 'https://evil.test:8443/x', 'Sign in at bank.example (evil.test:8443)'],
    ['bank\u3002example', 'https://evil.test/x', 'bank\u3002example (evil.test)'],
    ['company.com', 'https://company.com.evil.test/', 'company.com (company.com.evil.test)'],
    ['company.com', `https://company.com.${'a'.repeat(30)}.evil.test/`, `company.com (…${'a'.repeat(21)}.evil.test)`],
    ['10.0.0.1/login', 'https://evil.test/x', '10.0.0.1/login (evil.test)'],
    ['README.md', 'https://github.com/a/b/README.md', 'README.md (github.com)'],
  ] as const) assert.deepEqual(links(pinnedParts(`[${label}](${href})`)), [[shown, href, true]], label);
});

test('words that name the site the link goes to, or none, stay as they are', () => {
  for (const [label, href, shown] of [
    ['docs.company.com', 'https://docs.company.com/plan', 'docs.company.com'],
    ['Docs.Company.com, the plan', 'https://www.docs.company.com/plan', 'Docs.Company.com, the plan'],
    ['docs.company.com/plan', 'https://docs.company.com/plan', 'docs.company.com/plan'],
    ['b\u00fccher.example', 'https://b\u00fccher.example/', 'b\u00fccher.example'],
    ['b\u00fccher.example list', 'https://b\u00fccher.example/', 'b\u00fccher.example list'],
    ['Plan 1.2 for Q3. Final', 'https://a.test/1', 'Plan 1.2 for Q3. Final'],
    ['and/or', 'https://a.test/1', 'and/or'],
  ] as const) assert.deepEqual(links(pinnedParts(`[${label}](${href})`)).map((link) => link[0]), [shown], label);
  assert.deepEqual(links(pinnedParts('[README.md](/d/1)')), [['README.md', '/d/1', false]]);
  assert.equal(words(barContent(pinnedParts('Read [docs.company.com](https://evil.test/x) first')).text as PinnedPart[]), 'Read docs.company.com (evil.test) first');
});

test('only http, https and places in Deft are links', () => {
  for (const content of ['[a](javascript:alert(1))', '[a](data:text/html,x)', '[a](//evil.test)', '[a](mailto:lee@example.com)', 'lee@example.com', '[a](ftp://example.com/x)', '`https://example.com`']) {
    assert.deepEqual(links(pinnedParts(content)), [], content);
  }
  assert.deepEqual(links(pinnedParts('[the board](/tasks?project=1) for OPS-12')), [['the board', '/tasks?project=1', false], ['OPS-12', '/tasks?task=OPS-12', false]]);
});

test('a reference to something in Deft carries its id and no name', () => {
  const parts = pinnedParts('Read [[deft:document:doc-1]] with [[deft:person:u-1]]');
  assert.deepEqual(parts.filter((part) => part.kind !== 'text'), [{ kind: 'ref', refKind: 'document', id: 'doc-1' }, { kind: 'person', id: 'u-1' }]);
  // Inside a link Markdown leaves it as written, as chat does: the id, no name.
  assert.deepEqual(links(pinnedParts('[about [[deft:document:doc-1]]](https://a.test/1)')), [['about [[deft:document:doc-1]]', 'https://a.test/1', true]]);
});

test('formatting, file markers and mentions read as words', () => {
  assert.equal(words(pinnedParts('**Bold** and\n\n- one\n- two [[file:f1:a.pdf:application/pdf:3:/api/files/f1]]')), 'Bold and one two');
  assert.equal(words(pinnedParts('Ask <@u-1|Lee Moreau> or @here')), 'Ask @Lee Moreau or @here');
  assert.deepEqual(pinnedParts(''), []);
});

test('the bar shows three links and says how many more there are', () => {
  const bar = barContent(pinnedParts('Read [one](https://a.test/1), https://b.test/2 first. [three](https://c.test/3) [four](https://d.test/4) [five](https://e.test/5)'));
  assert.deepEqual(bar.links.map((link) => (link.kind === 'link' ? link.label : '')), ['one', 'b.test/2', 'three']);
  assert.equal(bar.more, 2);
  assert.equal(words(bar.text as PinnedPart[]), 'Read one, … first. three four five');
});

test('the bar does not say an address twice, nor words that are only a link', () => {
  assert.equal(words(barContent(pinnedParts('Board: https://b.test/2')).text as PinnedPart[]), 'Board:');
  assert.equal(words(barContent(pinnedParts('Read [the plan](https://b.test/2), [the budget](https://b.test/3).')).text as PinnedPart[]), 'Read');
  assert.equal(words(barContent(pinnedParts('Read [the plan](https://b.test/2) today')).text as PinnedPart[]), 'Read the plan today');
  assert.deepEqual(barContent(pinnedParts('[the plan](https://b.test/2)')).text, []);
  assert.deepEqual(barContent(pinnedParts('https://b.test/2')).text, []);
});

test('a long text is cut at 80 characters in the bar and at 200 in the list, which still shows every link', () => {
  const parts = pinnedParts(`${'word '.repeat(60)}[last](https://a.test/1)`);
  assert.equal(words(barContent(parts).text as PinnedPart[]), `${'word '.repeat(16).trim()}…`);
  const list = listContent(parts);
  assert.equal(words(list), `${'word '.repeat(40).trim()}… last`);
  assert.equal(links(list).length, 1);
});

test('a pinned answer of Defty shows its web links and draws no picture of another site', () => {
  const parts = pinnedParts('Short lines work, see [Page 1](https://pages.test/1). ![a cat](https://evil.test/p.png)');
  assert.deepEqual(links(parts), [['Page 1', 'https://pages.test/1', true]]);
  assert.ok(parts.every((part) => part.kind === 'text' || part.kind === 'link'));
  assert.doesNotMatch(JSON.stringify(parts), /evil\.test/);
});

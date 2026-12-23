import assert from 'node:assert/strict';
import test from 'node:test';
import { barContent, listContent, pinnedParts, shortAddress, type PinnedPart } from '../lib/pinned-content';

// Plain and Markdown messages (HTML ones need a browser: pinned-links-mounted.test.ts).
const links = (parts: PinnedPart[]) => parts.flatMap((part) => (part.kind === 'link' ? [[part.label, part.href, part.newTab]] : []));
const words = (parts: PinnedPart[]) => parts.map((part) => (part.kind === 'text' ? part.text : part.kind === 'link' ? part.label : `{${part.kind}}`)).join('');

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

test('only http, https and places in Deft are links', () => {
  for (const content of ['[a](javascript:alert(1))', '[a](data:text/html,x)', '[a](//evil.test)', '[a](mailto:lee@example.com)', 'lee@example.com', '[a](ftp://example.com/x)', '`https://example.com`']) {
    assert.deepEqual(links(pinnedParts(content)), [], content);
  }
  assert.deepEqual(links(pinnedParts('[the board](/tasks?project=1) for OPS-12')), [['the board', '/tasks?project=1', false], ['OPS-12', '/tasks?task=OPS-12', false]]);
});

test('a reference to something in Deft carries its id and no name', () => {
  const parts = pinnedParts('Read [[deft:document:doc-1]] with [[deft:person:u-1]]');
  assert.deepEqual(parts.filter((part) => part.kind !== 'text'), [{ kind: 'ref', refKind: 'document', id: 'doc-1' }, { kind: 'person', id: 'u-1' }]);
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

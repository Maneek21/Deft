/**
 * The quick condition of message search never leaves out a message in which the words can be read.
 *
 * Run: pnpm --filter @deft/api test test/search-quick-condition-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { and, sql } from 'drizzle-orm';

const { closeDb, db } = await import('../src/lib/db.js');
const { messageSearchMatch, quickMatch, shownMatch } = await import('../src/lib/message-search-match.js');
after(closeDb);

// The same made-up messages on every run.
let seed = 172;
const below = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const one = <T>(from: readonly T[]): T => from[below(from.length)]!;

const PARTS = [
  'order', 'Flour', 'href', 'p', 'Riya', '5', 'İstanbul', '50%', 'min_max', 'C:\\oven', "don't", '"quoted"', '<', '>', '<3', '< 5 minutes left', '<= 10', 'a > b', '&', '\\', '…',
  '<p>', '</p>', '<br>', '<br/>', '<strong>', '</strong>', '<pre>', '<ul><li>', '<a href="https://x.example/order?a=1">', "<a title='5 > 3' href=\"/p\">", '<a "', "<a don't>", '</a>', '<!-- order -->',
  '&lt;', '&gt;', '&amp;', '&quot;', '&#39;', '&nbsp;', '&amp;lt;', '\n', '  ', '\u00a0',
  '**', '`', '~~', '\\*', '[order](https://x.example/href)', '```order\n', '\n```\n', '> ',
  '[[file:f1:oven "plan".pdf:application/pdf:12:/api/files/f1]]', '[[deft:person:abc_1]]', '<@abc-1|Riya>', '&lt;@abc-1|Riya&gt;', '<span data-deft-ref-id="abc">@Kai</span>',
];
const STARTS = ['', '', '<', ' <', '<p>', '<p class="x">', '\n<p>', '<h1>', '<@abc-1|Riya> '];
const WORDS = [
  '<', '>', '&', '"', "'", '\\', '…', '*', '`', '|', '@', '_', '%', '/', '.', '""', '\\\\', '"\'', '<>', '< 5', '<=', '<3', '&lt;', '" <', '> "',
  'order', 'flour', 'href', 'p', 'riya', '5', 'istanbul', 'İSTANBUL', '50%', 'min_max', 'c:\\oven', "don't", '"quoted"', 'a > b', '< 5 minutes left', '<= 10', '@riya', 'abc', 'pdf', 'order flour', 'strong', 'plan".pdf', 'k', 'Ⓐ', 'ⓐ',
];
const MESSAGES = [
  '< 5 minutes left', '<= 10', '<3', '<b and a > b', 'a > b', '<p>5 <6 order</p>', '<p>a <b order</p>', '<p>a <b order <br> c</p>', "<p>I <b don't order</p>", '<a "order', '<p>\u212Aorder</p>', '<p>Ⓐ</p>',
  ...Array.from({ length: 4000 }, () => one(STARTS) + Array.from({ length: 1 + below(7) }, () => one(PARTS) + one(['', ' ', ' '])).join('')),
];

test('the quick condition holds for each message in which the words can be read', async () => {
  const content = sql`made.content`;
  let found = 0;
  for (const words of WORDS) {
    const { rows } = await db.execute(sql`SELECT made.content, (${and(...quickMatch(words, content))}) AS quick, (${shownMatch(words, content)}) AS shown
      FROM unnest(ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(MESSAGES)}::jsonb))) made(content)`) as unknown as { rows: Array<{ content: string; quick: boolean; shown: boolean }> };
    // A word with only a part of it in bold (or with a tag or an escape in it) is not found, on purpose.
    const run = (words.match(/[\p{L}\p{N}]+/gu) ?? []).sort((a, b) => b.length - a.length)[0] ?? '';
    const missed = rows.filter((row) => row.shown && !row.quick && row.content.toLowerCase().replaceAll('i̇', 'i').includes(run.toLowerCase().replaceAll('i̇', 'i')));
    assert.deepEqual(missed.map((row) => row.content), [], words);
    found += rows.filter((row) => row.shown).length;
  }
  assert.ok(found > 20_000, `${found} found`);
});

test('a sign with a small and a capital form is found in both', async () => {
  for (const words of ['Ⓐ', 'ⓐ']) {
    const { rows } = await db.execute(sql`SELECT (${messageSearchMatch(words, sql`made.content`)}) AS found FROM (SELECT ${'<p>Ⓐ</p>'}::text AS content) made`) as unknown as { rows: Array<{ found: boolean }> };
    assert.equal(rows[0]!.found, true, words);
  }
});

test('a long message is read in a time that grows with its length', async () => {
  const long = (start: string, part: string, end: string) => start + part.repeat(Math.floor(60_000 / part.length)) + end;
  for (const message of [
    long('<p>', '<p "" ', '<p "<p>'), long('<p>', '<a "" ', '"<a>'), long('<p>', '<a "', ''), long('<p>', "<a '", ''), long('<p>', '<a ', ''), long('<p>', '<p>', ''), long('<p>', '&lt;@a|', ''), long('<p>', '&lt;@a|&', ''), long('<p>', '&lt;@a|&g', ''), long('<p>', '&lt;@a|&gt', ''), long('<p>&lt;@a|', '&', '&gt;'), long('', '&lt;@a|&gt;', ''),
    long('```', 'a', '`'), long('', '\n```a', ''), long('', '[[file:', ''), long('', '[a](', ''),
    long('', '[', 'a](/x " [a](/) "z'), long('', '[a](/x', ' " [a](/) "z'), long('', '[[file:a:b:', '][[file:a:b:c]]'), long('', '[[deft:', '][[deft:a]]'), long('', '\\*', ''),
  ]) {
    let best = Infinity;
    for (let turn = 0; turn < 3; turn++) {
      const from = performance.now();
      await db.execute(sql`SELECT (${shownMatch('order flour', sql`made.content`)}) AS shown FROM (SELECT ${message}::text AS content OFFSET 0) made`);
      best = Math.min(best, performance.now() - from);
    }
    assert.ok(best < 250, `${message.slice(0, 20)} ${best} ms`);
  }
});

test('a message that holds the words only in its tags is not read whole', async () => {
  const message = '<p class="note">Bread is <a target="_blank" href="https://x.example/order">here</a></p><p>5 &gt; 3</p>';
  const looked = async (words: string) => ((await db.execute(sql`SELECT (${and(...quickMatch(words, sql`made.content`))}) AS quick FROM (SELECT ${message}::text AS content) made`)) as unknown as { rows: Array<{ quick: boolean }> }).rows[0]!.quick;
  for (const words of ['href', 'order', 'p', '"', '<', 'note', "'"]) assert.equal(await looked(words), false, words);
  for (const words of ['bread', 'HERE', '>', '5 > 3']) assert.equal(await looked(words), true, words);
});

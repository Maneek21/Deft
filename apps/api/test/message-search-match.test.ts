import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { messageSearchMatch } from '../src/lib/message-search-match.js';

const compile = (query: string) => new PgDialect().sqlToQuery(messageSearchMatch(query));

// What is found is in search-visible-words-db.test.ts; here, that only few messages are read as a person sees them.
for (const [query, part, words] of [
  ['deploy', 'deploy', 'deploy'], ['web-3', 'web', 'web-3'], ['docs\\web-34', 'docs', 'docs\\\\web-34'],
  ['the  menu_card', 'menu', 'the menu\\_card'], ['50%', '50', '50\\%'], ['_', '\\_', '\\_'],
] as const) {
  test(`message search for ${query} first looks for ${part} in the stored text`, () => {
    const { sql, params } = compile(query);
    assert.equal(params[0], `%${part}%`);
    assert.deepEqual([...new Set(params.slice(2))], [`%${words}%`]);
    // Then whether it is outside the tags, and last the whole message.
    assert.match(sql, /^\("messages"\."content" ilike \$1 and \("messages"\."content" LIKE '%\[\[%' .* and CASE WHEN .* END\)$/s);
  });
}

test('signs that HTML writes in its own way have a first look too', () => {
  assert.match(compile('a & b').sql, /^\("messages"\."content" ilike \$1 and "messages"\."content" LIKE '%&%' and \(/);
  for (const [query, stored] of [['<', '%&lt;%'], ['>', '%&gt;%'], ['"', '%&quot;%'], ["'", '%&#39;%']] as const) {
    assert.ok(compile(query).sql.startsWith(`(("messages"."content" LIKE '%${query === "'" ? "''" : query}%' OR "messages"."content" LIKE '${stored}') and (`), query);
  }
});

test('code blocks and links are read once, and only in a message that holds them', () => {
  const { sql } = compile('order flour');
  // Once for a message with a marker and once for one without.
  for (const part of ["LIKE '%```%'", "LIKE '%](%'", '[^\\n`]*', '(?:https?:|mailto:']) assert.equal(sql.split(part).length - 1, 2, part);
});

test('no expression looks ahead or back', () => {
  assert.doesNotMatch(compile('order flour').sql, /\(\?<?[=!]/);
});

test('top-level pre code blocks are treated as HTML without lookaround', () => {
  const { sql } = compile('bake_bread');
  assert.ok(sql.includes('<\\/?(?:[a-z]|pre)[\\s>]'), sql);
  assert.doesNotMatch(sql, /\(\?<?[=!]/);
});

test('no words find nothing', () => {
  for (const query of ['', '  ', '\u00a0\n']) assert.equal(compile(query).sql, 'false');
});

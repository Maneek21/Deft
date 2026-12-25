import assert from 'node:assert/strict';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { slackPayloadToMarkdown } from '@deft/shared';
import { messageSearchMatch, withWebhookMatch } from '../src/lib/message-search-match.js';

const compile = (query: string) => new PgDialect().sqlToQuery(messageSearchMatch(query));

// What is found is in search-visible-words-db.test.ts; here, that only few messages are read as a person sees them.
for (const [query, part, words] of [
  ['deploy', 'deploy', 'deploy'], ['web-3', 'web', 'web-3'], ['docs\\web-34', 'docs', 'docs\\\\web-34'],
  ['the  menu_card', 'menu', 'the menu\\_card'], ['50%', '50', '50\\%'], ['_', '\\_', '\\_'],
] as const) {
  test(`message search for ${query} first looks for ${part} in the stored text`, () => {
    const { sql, params } = compile(query);
    assert.deepEqual(params, [`%${part}%`, `%${words}%`, `%${words}%`, `%${words}%`]);
    assert.match(sql, /^\("messages"\."content" ilike \$1 and \(SELECT CASE WHEN /);
  });
}

test('signs that HTML writes in its own way have a first look too', () => {
  assert.match(compile('a & b').sql, /^\("messages"\."content" ilike \$1 and "messages"\."content" LIKE '%&%' and \(SELECT CASE/);
  for (const [query, stored] of [['<', '%&lt;%'], ['>', '%&gt;%']] as const) {
    assert.ok(compile(query).sql.startsWith(`(("messages"."content" LIKE '${stored}' OR "messages"."content" NOT LIKE '<%' AND "messages"."content" LIKE '%${query}%') and (SELECT CASE`), query);
  }
});

test('escaped webhook posts are found by MCP search as they are read', () => {
  for (const word of ['web-3', '4.2', 'docs\\web-3.4']) {
    const stored = slackPayloadToMarkdown({ text: word });
    assert.ok(stored && stored !== word);
    const plain = sql`m.content ilike ${`%${word.replaceAll('\\', '\\\\')}%`}`;
    const { params } = new PgDialect().sqlToQuery(withWebhookMatch(word, plain, sql`m.content`, sql`m.metadata`));
    // ILIKE needs two backslashes in its pattern to match a stored literal backslash.
    assert.deepEqual(params, [`%${word.replaceAll('\\', '\\\\')}%`, `%${stored.replaceAll('\\', '\\\\')}%`]);
  }
});

test('MCP search keeps the original condition and groups the webhook alternative with it', () => {
  const plain = sql`lower(m.content) LIKE ${'%web-3%'}`;
  const condition = withWebhookMatch('web-3', plain, sql`m.content`, sql`m.metadata`);
  const query = new PgDialect().sqlToQuery(condition);
  assert.match(query.sql, /^\(lower\(m.content\) LIKE \$1 or \(jsonb_typeof\(m.metadata .* and m.content ilike \$2\)\)$/i);
  assert.deepEqual(query.params, ['%web-3%', '%web\\\\-3%']);
});

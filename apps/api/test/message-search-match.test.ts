import assert from 'node:assert/strict';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { slackPayloadToMarkdown } from '@deft/shared';
import { messageSearchMatch, withWebhookMatch } from '../src/lib/message-search-match.js';

const compile = (query: string) => new PgDialect().sqlToQuery(messageSearchMatch(query));

for (const word of ['web-3', '4.2', 'docs\\web-3.4']) {
  test(`message search matches ${word} in ordinary text and escaped webhook posts`, () => {
    const stored = slackPayloadToMarkdown({ text: word });
    assert.ok(stored && stored !== word);
    const { sql, params } = compile(word);
    // ILIKE needs two backslashes in its pattern to match a stored literal backslash.
    assert.deepEqual(params, [`%${word.replaceAll('\\', '\\\\')}%`, `%${stored.replaceAll('\\', '\\\\')}%`]);
    assert.match(sql, /ilike \$1 or \(jsonb_typeof\(.*metadata.* -> 'channel_hook'\) = 'object' and .*content.* ilike \$2\)/i);
  });
}

test('ordinary words use the original literal search alone', () => {
  const { sql, params } = compile('deploy');
  assert.deepEqual(params, ['%deploy%']);
  assert.doesNotMatch(sql, /channel_hook/);
});

test('MCP search keeps the original condition and groups the webhook alternative with it', () => {
  const plain = sql`lower(m.content) LIKE ${'%web-3%'}`;
  const condition = withWebhookMatch('web-3', plain, sql`m.content`, sql`m.metadata`);
  const query = new PgDialect().sqlToQuery(condition);
  assert.match(query.sql, /^\(lower\(m.content\) LIKE \$1 or \(jsonb_typeof\(m.metadata .* and m.content ilike \$2\)\)$/i);
  assert.deepEqual(query.params, ['%web-3%', '%web\\\\-3%']);
});

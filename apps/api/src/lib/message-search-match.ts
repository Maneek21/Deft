import { and, ilike, or, sql, type Column, type SQL } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { escapeSearchLike } from './search-like.js';

export function messageSearchMatch(query: string) {
  const plain = ilike(messages.content, `%${escapeSearchLike(query)}%`);
  return withWebhookMatch(query, plain, messages.content, messages.metadata);
}

/** Webhooks escape literal hyphens and dots in Markdown. Keep the original match for all messages. */
export function withWebhookMatch(query: string, plain: SQL, content: Column | SQL, metadata: Column | SQL): SQL {
  if (!/[.-]/.test(query)) return plain;
  // A literal backslash is itself doubled in webhook Markdown.
  const stored = query.replace(/[\\.-]/g, '\\$&');
  return or(plain, and(
    sql`jsonb_typeof(${metadata} -> 'channel_hook') = 'object'`,
    ilike(content, `%${escapeSearchLike(stored)}%`),
  ))!;
}

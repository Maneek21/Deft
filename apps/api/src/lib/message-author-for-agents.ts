/**
 * The author of a chat message as an agent reads it (167 HOOKS, DESIGN.md
 * §6.3). A post from an incoming channel webhook comes from outside the
 * workspace, so its sender's name carries a mark saying so; everyone else
 * keeps their own name. Use it in place of `users.name` wherever an agent's
 * context or tool result names a message's author.
 */
import { sql } from 'drizzle-orm';
import { messages, users } from '@deft/db/schema';

export const HOOK_AUTHOR_MARK = ' (incoming webhook, outside content)';

export const messageAuthorForAgents = sql<string>`CASE WHEN (${messages.metadata} -> 'channel_hook') IS NOT NULL
  THEN ${users.name} || ${HOOK_AUTHOR_MARK} ELSE ${users.name} END`;

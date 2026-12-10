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

export const messageAuthorForAgents = sql<string>`CASE WHEN jsonb_typeof(${messages.metadata} -> 'channel_hook') = 'object'
  THEN ${users.name} || ${HOOK_AUTHOR_MARK} ELSE ${users.name} END`;

/** The same mark for hand-written SQL, given the aliases of the messages and
 * users tables (constants in the caller, never input). */
export function messageAuthorForAgentsSql(messageAlias: string, userAlias: string) {
  if (!/^[a-z_]+$/.test(messageAlias) || !/^[a-z_]+$/.test(userAlias)) throw new Error('alias must be a plain name');
  return sql.raw(`CASE WHEN jsonb_typeof(${messageAlias}.metadata -> 'channel_hook') = 'object' THEN ${userAlias}.name || '${HOOK_AUTHOR_MARK}' ELSE ${userAlias}.name END`);
}

/**
 * What counts as someone's turn in a conversation, shared by the two rules that
 * say who a reply without a mention is for: Defty (defty-thread-follow.ts) and
 * a connected agent (employee-thread-follow.ts).
 */
import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { orgMembers, users } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { toPlainText } from './plain-text.js';

/**
 * Lines Deft writes under Defty's name about a request, not Defty answering or
 * asking something: where a question was sent, that an agent is at its limit or
 * stopped, that no AI is set up. Known by what the server recorded on them.
 */
const NOTICE_KINDS = ['system_note', 'defty_provider_unavailable'];

export function isDeftNotice(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const { kind, defty_notice: notice } = metadata as Record<string, unknown>;
  return (typeof kind === 'string' && NOTICE_KINDS.includes(kind)) || notice != null;
}

/** `isDeftNotice` in SQL, over a message's `metadata` column. */
export const isDeftNoticeSql = (metadata: SQLWrapper): SQL => sql`(coalesce(${metadata}->>'kind', '') IN (${sql.join(NOTICE_KINDS.map((kind) => sql`${kind}`), sql`, `)})
  OR ${metadata}->>'defty_notice' IS NOT NULL)`;

/** The name a message opens with ("Kai, can you…", "Hi Kai: …"), in lower case, or null. */
export function openingName(content: string): string | null {
  return toPlainText(content).match(/^(?:(?:hey|hi|hello|ok|thanks)\s+)?([^\s,:]+)\s*[:,]/iu)?.[1]?.toLowerCase() ?? null;
}

/** Which of the opening names of these messages are people of the workspace, whether or not they wrote in the conversation. */
export async function peopleNamed(
  orgId: string,
  contents: ReadonlyArray<string | null | undefined>,
  executor: Pick<CoreDatabaseTransaction, 'select'>,
): Promise<string[]> {
  const names = [...new Set(contents.flatMap((content) => openingName(content ?? '') ?? []))];
  if (names.length === 0) return [];
  const people = await executor.select({ name: users.name }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), eq(users.kind, 'human'),
      inArray(sql`lower(split_part(btrim(${users.name}), ' ', 1))`, names)));
  return people.flatMap((person) => person.name?.trim().split(/\s+/)[0] || []);
}

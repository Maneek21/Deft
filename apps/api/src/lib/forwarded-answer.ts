import { and, eq, inArray } from 'drizzle-orm';
import { messages, users } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_EMAIL } from './defty-identity.js';

type Forwarded = { is_agent_reply?: unknown; forwarded_answer?: unknown; forwarded_from?: { message_id?: unknown } | null } | null;

/** Whether a message's text is an answer of Defty, also one that was forwarded before. A forward of it is drawn as one. */
export function isAnswer(message: { by_defty: unknown; metadata: unknown }): boolean {
  const metadata = message.metadata as Forwarded;
  return message.by_defty === true || metadata?.is_agent_reply === true || metadata?.forwarded_answer === true;
}

/** The message a forward from before the mark `forwarded_answer` says it came from. */
function unmarkedSource(metadata: unknown): string | null {
  const forwarded = metadata as Forwarded;
  const source = forwarded?.forwarded_from?.message_id;
  return typeof source === 'string' && forwarded?.forwarded_answer === undefined ? source : null;
}

/** The rows with the mark `forwarded_answer` on each forward from before it whose stored source was an answer of Defty. */
export async function withForwardedAnswers<T extends { metadata: unknown }>(orgId: string, rows: readonly T[]): Promise<T[]> {
  const answers = new Map<string, boolean>();
  /** Forwards that were forwarded: from each to the one it came from. */
  const from = new Map<string, string>();
  let wanted = rows.flatMap((row) => unmarkedSource(row.metadata) ?? []);
  for (let depth = 0; wanted.length > 0 && depth < 5; depth += 1) {
    const sources = await db.select({ id: messages.id, metadata: messages.metadata, by_defty: eq(users.email, DEFTY_EMAIL) }).from(messages)
      .innerJoin(users, eq(users.id, messages.user_id))
      .where(and(eq(messages.org_id, orgId), inArray(messages.id, [...new Set(wanted)])));
    wanted = [];
    for (const source of sources) {
      answers.set(source.id, isAnswer(source));
      const earlier = isAnswer(source) ? null : unmarkedSource(source.metadata);
      if (earlier && !answers.has(earlier)) wanted.push(earlier);
      if (earlier) from.set(source.id, earlier);
    }
  }
  const answered = (id: string | undefined, depth = 0): boolean => id !== undefined && depth < 6 && (answers.get(id) === true || answered(from.get(id), depth + 1));
  return rows.map((row) => (answered(unmarkedSource(row.metadata) ?? undefined)
    ? { ...row, metadata: { ...(row.metadata as object), forwarded_answer: true } } : row));
}

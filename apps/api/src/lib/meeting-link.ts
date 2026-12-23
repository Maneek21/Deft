// The meeting link of an event: an https address, or a channel in Deft. It is
// kept in the event's `hangoutLink`, which Deft always had, so events made
// before keep theirs and the people on an event keep seeing it
// (calendar-event-visibility.ts). A channel is stored as its address in Deft.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { spaceMembers, spaces } from '@deft/db/schema';
import { db } from './db.js';
import { unjoinedPublicSpaceReadableSql } from './space-visibility.js';

const MAX_LENGTH = 2000;

/** https, a site, no name or password before it, no spaces or control characters. */
function isMeetingUrl(value: string): boolean {
  if (!/^https:\/\/[^\s\p{Cc}]+$/iu.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

export const meetingLinkSchema = z.union([
  z.object({ url: z.string().trim().max(MAX_LENGTH).refine(isMeetingUrl) }).strict(),
  z.object({ space_id: z.string().trim().min(1).max(200) }).strict(),
  z.null(),
], { error: 'The meeting link must be an https address or a channel' });
export type MeetingLink = z.infer<typeof meetingLinkSchema>;

const CHANNEL = /^\/chat\?space=([^&#]+)$/;

function channelIdOf(link: unknown): string | null {
  const id = typeof link === 'string' ? CHANNEL.exec(link)?.[1] : undefined;
  try {
    return id ? decodeURIComponent(id) : null;
  } catch {
    return null;
  }
}

/** The channels among `ids` that `userId` can open now, by id. */
async function openChannels(reader: { orgId: string; userId: string }, ids: string[], executor: Pick<typeof db, 'select'> = db) {
  if (ids.length === 0) return new Map<string, { id: string; name: string | null }>();
  const rows = await executor.select({ id: spaces.id, name: spaces.name }).from(spaces).where(and(
    eq(spaces.org_id, reader.orgId), inArray(spaces.id, ids), inArray(spaces.type, ['public', 'private']), eq(spaces.is_archived, false),
    // As canReadSpace (space-membership.ts): in it, or a public one anybody but a guest may open.
    sql`(EXISTS (SELECT 1 FROM ${spaceMembers} WHERE ${spaceMembers.space_id} = ${spaces.id} AND ${spaceMembers.user_id} = ${reader.userId})
      OR ${unjoinedPublicSpaceReadableSql(reader.userId)})`));
  return new Map(rows.map((row) => [row.id, row]));
}

/** What to store for `link`, or null for a channel this person can't open. `current` may stay as it is. */
export async function storedMeetingLink(
  editor: { orgId: string; userId: string }, link: MeetingLink, current: unknown, executor?: Pick<typeof db, 'select'>,
): Promise<{ link: string | null } | null> {
  if (link === null) return { link: null };
  if ('url' in link) return { link: link.url };
  const stored = `/chat?space=${encodeURIComponent(link.space_id)}`;
  if (stored === current) return { link: stored };
  return (await openChannels(editor, [link.space_id], executor)).has(link.space_id) ? { link: stored } : null;
}

/** For each event that meets in a channel: that channel, or null when `reader` can't open it. */
export async function meetingChannels(reader: { orgId: string; userId: string }, rows: ReadonlyArray<{ id: string; metadata: unknown }>) {
  const wanted = rows.flatMap((row) => {
    const channel = channelIdOf((row.metadata as { hangoutLink?: unknown } | null)?.hangoutLink);
    return channel ? [{ event: row.id, channel }] : [];
  });
  const open = await openChannels(reader, [...new Set(wanted.map((one) => one.channel))]);
  return new Map(wanted.map((one) => [one.event, open.get(one.channel) ?? null]));
}

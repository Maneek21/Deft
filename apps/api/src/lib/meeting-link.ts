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

type Reader = { orgId: string; userId: string };
type Channel = { id: string; name: string | null };
const linkOf = (row: { metadata: unknown }): unknown => (row.metadata as { hangoutLink?: unknown } | null)?.hangoutLink;

async function channelsOf(reader: Reader, rows: ReadonlyArray<{ metadata: unknown }>) {
  return openChannels(reader, [...new Set(rows.flatMap((row) => channelIdOf(linkOf(row)) ?? []))]);
}

/**
 * The events as `reader` is given them. One that meets in a channel also has
 * `meeting_channel`: that channel, or null for somebody who can't open it, who
 * then gets no link. Every answer with an event's metadata goes through here.
 */
export async function withMeetingChannels<T extends { metadata: unknown }>(
  reader: Reader, rows: readonly T[],
): Promise<Array<T & { meeting_channel?: Channel | null }>> {
  const open = await channelsOf(reader, rows);
  return rows.map((row) => {
    const id = channelIdOf(linkOf(row));
    if (!id) return row;
    const channel = open.get(id);
    if (channel) return { ...row, meeting_channel: channel };
    const { hangoutLink: _closed, ...metadata } = row.metadata as Record<string, unknown>;
    return { ...row, metadata, meeting_channel: null };
  });
}

/** Where a meeting is, for one person. */
export type MeetingPlace = { url: string } | { channel: Channel };

/** Where each event meets, by its id: a web address, or a channel `reader` can open. */
export async function meetingPlaces(reader: Reader, rows: ReadonlyArray<{ id: string; metadata: unknown }>): Promise<Map<string, MeetingPlace>> {
  const open = await channelsOf(reader, rows);
  return new Map(rows.flatMap((row): Array<[string, MeetingPlace]> => {
    const link = linkOf(row);
    const channel = open.get(channelIdOf(link) ?? '');
    if (channel) return [[row.id, { channel }]];
    // An address from before the form asked for https is still an address.
    return typeof link === 'string' && /^https?:\/\/\S+$/i.test(link) && URL.canParse(link) ? [[row.id, { url: link }]] : [];
  }));
}

/**
 * "Post messages only" for an AI employee (167 HOOKS H2). The API stores it
 * as this marker in the employee's `disabled_tools`, with its channels in
 * `space_ids` (apps/api/src/lib/agent-posting-only.ts). The API checks every
 * save again: a channel must be public, or private with the saving admin a
 * member, and not archived.
 */
export const POST_MESSAGES_ONLY_MARKER = 'deft:post-messages-only';

export type AccessMode = 'everything' | 'post_only';

export type ChannelChoice = { id: string; name: string; type: 'public' | 'private' };

export function accessModeOf(disabledTools: readonly string[] | null | undefined): AccessMode {
  return (disabledTools ?? []).includes(POST_MESSAGES_ONLY_MARKER) ? 'post_only' : 'everything';
}

/**
 * The PUT body for a save. "Post messages only" sends the marker and the
 * ticked channels; switching back sends an empty tools list and leaves the
 * channel list as it is. Either replaces any tools switched off another way.
 */
export function accessSaveBody(mode: AccessMode, channelIds: readonly string[]) {
  return mode === 'post_only'
    ? { disabled_tools: [POST_MESSAGES_ONLY_MARKER], space_ids: [...new Set(channelIds)] }
    : { disabled_tools: [] as string[] };
}

/**
 * The extra fields for a create. "Post messages only" sends the marker and
 * the ticked channels (an empty list stays empty: it joins no channel);
 * otherwise nothing is added and the create behaves as before.
 */
export function accessCreateFields(postOnly: boolean, channelIds: readonly string[]) {
  return postOnly
    ? { disabled_tools: [POST_MESSAGES_ONLY_MARKER], space_ids: [...new Set(channelIds)] }
    : {};
}

type SpaceRow = { id: string; name: string; type?: string; is_archived?: boolean };

/**
 * The channels an admin may tick: the public channels of the workspace and
 * the private channels they are a member of. DMs and archived channels are
 * never offered. Sorted by name.
 */
export function channelChoices(memberSpaces: readonly SpaceRow[], publicSpaces: readonly SpaceRow[]): ChannelChoice[] {
  const byId = new Map<string, ChannelChoice>();
  for (const space of [...publicSpaces.map((s) => ({ ...s, type: s.type ?? 'public' })), ...memberSpaces]) {
    if (space.is_archived) continue;
    if (space.type !== 'public' && space.type !== 'private') continue;
    byId.set(space.id, { id: space.id, name: space.name, type: space.type });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export const CHANNEL_LIST_ERROR = "Couldn't load the channel list. Reload the page to try again.";

/**
 * Loads the channels an admin may tick. Either request failing throws, so a
 * page never shows a short list and a save never drops channels from it.
 * The public list is the first 100 by name (the browse endpoint's limit).
 */
export async function fetchChannelChoices(fetchFn: (path: string) => Promise<Response>): Promise<ChannelChoice[]> {
  const [mine, browse] = await Promise.all([
    fetchFn('/api/spaces'),
    fetchFn('/api/spaces/browse?include_joined=1&limit=100'),
  ]);
  if (!mine.ok || !browse.ok) throw new Error(CHANNEL_LIST_ERROR);
  const mineBody = await mine.json() as SpaceRow[] | { spaces?: SpaceRow[] };
  const browseBody = await browse.json() as { spaces?: SpaceRow[] };
  return channelChoices(Array.isArray(mineBody) ? mineBody : mineBody.spaces ?? [], browseBody.spaces ?? []);
}

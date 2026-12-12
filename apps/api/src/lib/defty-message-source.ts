export type DeftyMessageCitation = { type: 'message'; id: string; title: string; url: string; created_at: string };

/**
 * Message citation titles use the renderer's safe (comma-free) format and are words only: the
 * author. The time travels as `created_at` so the reader's own client shows it as a date in their
 * locale; a raw timestamp never goes in the title.
 */
export function deftyMessageCitation(input: {
  id: string; spaceId: string; author: string; createdAt: Date;
}): DeftyMessageCitation {
  const author = input.author.replace(/,/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 450).trimEnd() || 'Message';
  return {
    type: 'message', id: input.id,
    title: author,
    url: `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.id)}`,
    created_at: input.createdAt.toISOString(),
  };
}

function relativeTime(time: Date, reference: Date): string {
  const minutes = Math.max(0, Math.floor((reference.getTime() - time.getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** Keep message links in room context and search results labelled alike. */
export function deftyMessageSourceLabel(author: string, time: Date, reference: Date): string {
  return `${author}, ${relativeTime(time, reference)}`;
}

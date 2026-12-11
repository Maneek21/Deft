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

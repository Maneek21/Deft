import { decodeHtmlEntitiesOnce } from '@deft/shared/rich-text';

export type LinkPreview = {
  url: string;
  title: string | null;
  description: string | null;
  image: string | null;
  favicon: string | null;
  siteName: string | null;
};

/**
 * A message's preview cards: those that came `live`, or for a room opened again those saved with it (api
 * lib/announce-chat-message.ts). Only for links the message still has: an edit may have taken one out.
 */
export function shownLinkPreviews(live: readonly LinkPreview[] | undefined, metadata: unknown, content: string): LinkPreview[] {
  const saved = live ?? (metadata as { link_previews?: unknown } | null | undefined)?.link_previews;
  if (!Array.isArray(saved)) return [];
  const written = decodeHtmlEntitiesOnce(content);
  return saved.filter((preview): preview is LinkPreview => typeof preview?.url === 'string'
    && /^https?:\/\//.test(preview.url) && (content.includes(preview.url) || written.includes(preview.url)));
}

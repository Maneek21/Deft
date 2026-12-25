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
 * The preview cards saved with a message (api lib/announce-chat-message.ts), for a room opened again. Only for links the
 * message still has: an edit may have taken one out.
 */
export function savedLinkPreviews(metadata: unknown, content: string): LinkPreview[] {
  const saved = (metadata as { link_previews?: unknown } | null | undefined)?.link_previews;
  if (!Array.isArray(saved)) return [];
  const written = decodeHtmlEntitiesOnce(content);
  return saved.filter((preview): preview is LinkPreview => typeof preview?.url === 'string'
    && /^https?:\/\//.test(preview.url) && (content.includes(preview.url) || written.includes(preview.url)));
}

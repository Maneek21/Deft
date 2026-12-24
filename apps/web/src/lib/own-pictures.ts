import { isSafeChatHref } from './chat-links';

/** Where the server is, when it is not at the page's own address. */
const API_BASE = process.env.NEXT_PUBLIC_API_URL;

/** Whether a picture comes from this Deft, so that showing it asks no other site. */
export function isOwnPicture(src: string | null | undefined, page = typeof window === 'undefined' ? undefined : window.location?.origin): boolean {
  if (!src) return false;
  // The invented host stands for a page whose address is not known, as in a render on the server.
  const here = page && page !== 'null' ? page : 'https://deft.invalid';
  try {
    const { origin, protocol } = new URL(src, here);
    return (protocol === 'https:' || protocol === 'http:') && (origin === here || (Boolean(API_BASE) && origin === new URL(API_BASE!).origin));
  } catch {
    return false;
  }
}

/** What stands for a picture that is not shown and cannot be a link. */
export const pictureWords = (alt: string | null | undefined) => (alt?.trim() ? `[Image] ${alt.trim()}` : '[Image]');

/**
 * The link that stands for a picture from another site: its address, and its description or else the name of the site.
 * Null when the address is not http or https, cannot be read, or is refused by the rules for links in chat.
 * `resolveHref`: the rule for links where the picture stands, when that place has one.
 */
export function pictureLink(src: string | null | undefined, alt: string | null | undefined, resolveHref?: (href: string) => string | null): { href: string; words: string } | null {
  const href = src?.trim() ?? '';
  if (!/^https?:\/\//i.test(href) || !isSafeChatHref(href) || !URL.canParse(href) || (resolveHref && !resolveHref(href))) return null;
  return { href, words: pictureWords(alt?.trim() || new URL(href).hostname.replace(/^www\./, '')) };
}

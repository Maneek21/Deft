import { isSafeChatHref } from '../chat-links';

/** What was typed as an address, as a link's `href`: "example.com" is https, "ines@example.com" is mail. Null when it cannot be one. */
export function linkAddress(typed: string): string | null {
  const address = typed.trim();
  if (!address || /[\s\p{Cc}\\]/u.test(address)) return null;
  const href = /^(?:[a-z][a-z0-9+-]*:|[/#])/i.test(address) ? address
    : /^[^@/]+@[^@/]+$/.test(address) ? `mailto:${address}` : `https://${address}`;
  if (!isSafeChatHref(href)) return null;
  // The name of the site has to be a valid one too.
  try { new URL(href, 'https://localhost'); } catch { return null; }
  return href;
}

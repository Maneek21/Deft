import { isAllowedUri } from '@tiptap/extension-link';

/** What was typed as an address, as a link's `href`: "example.com" is https, "ines@example.com" is mail. Null when it cannot be one. */
export function linkAddress(typed: string): string | null {
  const address = typed.trim();
  if (!address || /\s/.test(address)) return null;
  const href = /^(?:[a-z][a-z0-9+-]*:|[/#])/i.test(address) ? address
    : /^[^@/]+@[^@/]+$/.test(address) ? `mailto:${address}` : `https://${address}`;
  return isAllowedUri(href) ? href : null;
}

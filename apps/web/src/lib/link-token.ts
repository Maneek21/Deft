/**
 * Invite and password recovery links carry their one-time token after `#`
 * (`/invite#token=...`, `/reset-password#token=...`). Browsers never send the
 * fragment to a server, so the token stays out of web-server and proxy logs.
 * The link in an email carries it as `#mail=...` (below).
 *
 * Reads the token from the fragment, falling back to a `?token=` query
 * parameter for links issued before the change.
 */
export function readLinkToken(hash: string, search = ''): string | null {
  const fromHash = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  if (fromHash) return fromHash;
  const fromSearch = new URLSearchParams(search.replace(/^\?/, '')).get('token');
  return fromSearch || null;
}

/** The pages an email links to (apps/api/src/lib/hosted-mail.ts). */
export const MAILED_LINK_PAGES: ReadonlySet<string> = new Set(['/invite', '/confirm-email', '/reset-password', '/stop-emails']);

export type LinkTokenBox = { current: string | null | undefined };
type LinkLocation = { hash: string; search: string; pathname: string };
type LinkHistory = { replaceState(data: unknown, unused: string, url?: string | null): void };

// The three parts of a token, each byte as two lower-case hexadecimal digits.
const MAILED_TOKEN = /^(?:[0-9a-f]{2})+(?:\.(?:[0-9a-f]{2})+){2}$/;
const MAILED_TOKEN_MAX = 4096;

/**
 * Reads the token of an email's link, `/invite#mail=<hex>.<hex>.<hex>`:
 * the parts of the token, each decoded from base64url and written in
 * hexadecimal. A damaged one (cut off, wrapped) is passed on as it stands, like
 * a damaged `#token=`: the server refuses it and the page says so.
 */
function readMailedToken(hash: string): string | null {
  const mail = new URLSearchParams(hash.replace(/^#/, '')).get('mail');
  if (!mail) return null;
  if (mail.length > MAILED_TOKEN_MAX || !MAILED_TOKEN.test(mail)) return mail.slice(0, MAILED_TOKEN_MAX);
  return mail.split('.').map((part) => btoa(part.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')).join('.');
}

/**
 * Captures a newly supplied token and removes it from the address bar
 * (and so from history, the screen and later same-origin Referers) by
 * replacing the address with `cleanPath`.
 *
 * `box` remembers the current token when the address was already stripped
 * (including StrictMode effect replay), but a replacement link supersedes it.
 * A legacy path token applies only while that path is still in the address.
 * Only the pages an email links to (MAILED_LINK_PAGES) know the form an email writes.
 */
export function captureLinkToken(
  box: LinkTokenBox,
  location: LinkLocation,
  history: LinkHistory,
  cleanPath: string,
  pathToken: string | null = null,
): string | null {
  const token = readLinkToken(location.hash, location.search)
    ?? (MAILED_LINK_PAGES.has(cleanPath) ? readMailedToken(location.hash) : null)
    ?? (location.pathname !== cleanPath ? pathToken : null);
  if (token || box.current === undefined) box.current = token;
  if (token && (location.hash || location.search || location.pathname !== cleanPath)) {
    // Next copies its internal history state and synchronizes its canonical
    // URL for external changes; passing its own __NA state would skip that.
    history.replaceState(null, '', cleanPath);
  }
  return box.current;
}

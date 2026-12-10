/**
 * Where the OAuth consent page (app/oauth/authorize) may send the browser
 * after Allow or Cancel: the client's redirect URI, only when it is an http or
 * https address. The API registers and accepts only https, or http on a
 * loopback host; this is the page's own check of the address it is about to
 * open, so any other scheme leaves the page where it is.
 */
export function oauthRedirectTarget(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
}

/** What the consent page shows when the client's return address is refused. */
export const OAUTH_REDIRECT_REFUSED = 'This app\'s return address is not allowed, so Deft did not send you back to it. Close this window and connect the app again.';

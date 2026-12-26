// The content policy of the page that shows a copy of a doc to people outside
// (/d-shared), set by proxy.ts for each request in place of the app's
// (next.config.ts), and stricter: a script runs only when it is one of this build's
// files or carries the request's nonce (Next puts it on its own inline
// scripts), and the page asks nobody but itself and the API for anything.
// Pictures come as blobs the page made.
import { THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE } from './theme-first-paint';

export const OUTSIDE_DOCUMENT_PATH = '/d-shared';

export function outsidePagePolicy(nonce: string, apiUrl: string, development = false): string {
  return [
    "default-src 'none'",
    // Next's development build evaluates its modules; the production build does not.
    `script-src 'self' 'nonce-${nonce}' ${THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE}${development ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self' ${new URL(apiUrl).origin}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

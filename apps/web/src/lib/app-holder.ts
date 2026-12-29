// The holder: a page of Deft's own that holds one app at its own address, and
// nothing else. Deft's pages show the holder in a frame ('self' is in the
// app's policy), so none of them needs the address of an app in its policy.
// proxy.ts answers it for each request, with no script, no data and no
// sign-in, and only to a frame in a page of this same Deft.
import { isFrameOrigin } from '@deft/shared/address-apps';

export const HOLDER_PATH = '/app-holder';
/** The title of the page without an app. Another page in its place comes from a proxy, and says nothing about the browser. */
export const NO_APP = 'No app';
export const holderAddress = (origin: string) => `${HOLDER_PATH}?at=${encodeURIComponent(origin)}`;

/** Its own origin, its forms, new windows, downloads, and its dialogs (printing, and the question before it is closed). No top navigation. */
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals';

const STYLE = 'html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}';
/** The hash of STYLE; ui-tests/app-holder.test.ts makes it anew. */
const STYLE_SOURCE = "'sha256-4rQgUPuuPB4oqIOpejlta6xlfQZC5JGgG7UsTV9u4nU='";

const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The name in a Host header, without the port. */
function nameOf(host: string | null): string | null {
  try { return host ? new URL(`http://${host}`).hostname : null; } catch { return null; }
}

/** The one address this request may show, or null. */
function addressFor(request: Request, hosted: boolean): string | null {
  const { headers } = request;
  if (hosted || headers.get('sec-fetch-dest') !== 'iframe' || headers.get('sec-fetch-site') !== 'same-origin') return null;
  const [at, ...more] = new URL(request.url).searchParams.getAll('at');
  if (!at || more.length > 0 || !isFrameOrigin(at)) return null;
  const own = nameOf(headers.get('host'));
  return own && new URL(at).hostname !== own ? at : null;
}

export function appHolder(request: Request, hosted: boolean): Response {
  const at = addressFor(request, hosted);
  // The 404 may stand in the same frame, so the page around it sees at once that there is nothing in it.
  const policy = ["default-src 'none'", ...(at ? [`style-src ${STYLE_SOURCE}`, `frame-src ${at}`] : []), "frame-ancestors 'self'", "base-uri 'none'", "form-action 'none'"].join('; ');
  const body = at
    ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App</title><style>${STYLE}</style></head><body><iframe src="${escaped(at)}/" title="App" sandbox="${SANDBOX}" allow="clipboard-write"></iframe></body></html>`
    : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${NO_APP}</title></head><body></body></html>`;
  return new Response(body, {
    status: at ? 200 : 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': policy,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': `camera=(), microphone=(), display-capture=(), geolocation=(), clipboard-write=(${at ? `self "${at}"` : ''})`,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Origin-Agent-Cluster': '?1',
    },
  });
}

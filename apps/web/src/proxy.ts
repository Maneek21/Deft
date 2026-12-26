import { NextResponse, type NextRequest } from 'next/server';
import { appHolder, HOLDER_PATH } from './lib/app-holder';
import { OUTSIDE_DOCUMENT_PATH, outsidePagePolicy } from './lib/outside-page-policy';

// Normalize old credential URLs before AppRouter can serialize their path or
// query token into its history tree. The destination uses the same fragment
// format as newly issued links; the page then captures it only in memory.
export function proxy(request: NextRequest) {
  const url = request.nextUrl;
  if (url.pathname === OUTSIDE_DOCUMENT_PATH) return outsidePage(request);
  // Read when it runs, as the API does: the two share one .env.
  if (url.pathname === HOLDER_PATH) return appHolder(request, process.env.DEFT_HOSTED === 'true');
  const invite = /^\/invite(?:\/([^/]+))?\/?$/.exec(url.pathname);
  const reset = /^\/reset-password\/?$/.test(url.pathname);
  if (!invite && !reset) return NextResponse.next();
  let token = url.searchParams.get('token');
  if (!token && invite?.[1]) {
    try { token = decodeURIComponent(invite[1]); }
    catch { return NextResponse.next(); }
  }
  if (!token) return NextResponse.next();
  const destination = url.clone();
  destination.pathname = invite ? '/invite' : '/reset-password';
  destination.search = '';
  destination.hash = new URLSearchParams({ token }).toString();
  const response = NextResponse.redirect(destination, 307);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

/** A copy of a doc shared outside: its own strict policy, with a nonce made for this request. */
function outsidePage(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const policy = outsidePagePolicy(nonce, process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001', process.env.NODE_ENV === 'development');
  // Next reads the nonce from the request's policy and puts it on its inline scripts.
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = { matcher: ['/invite', '/invite/:token', '/reset-password', '/d-shared', '/app-holder'] };

// Where to go after signing in: the address of a link opened signed out, or the page of a session that ended by
// itself. It lives in this tab only, is used once, and an ended session's address is only for the person who had it.

const ADDRESS_KEY = 'deft-redirect-after-login';
/** The id of the person the address belongs to, a space and that address; it says nothing about another address. */
const OWNER_KEY = 'deft-redirect-after-login-of';

/** The sign-in pages and what is no page of the app. What lies below them counts too. */
const REFUSED_PATHS = [
  '/login',
  '/two-step-setup',
  '/signup',
  '/forgot-password',
  '/reset-password',
  '/confirm-email',
  '/stop-emails',
  '/invite',
  '/api',
  '/app-experience-bootstrap',
  '/app-experience-bootstrap.js',
];
const MAX_ADDRESS_LENGTH = 4096;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The path with every layer of encoding off. Throws when it is not encoded properly to begin with. */
function decodedPath(path: string): string {
  let current = path;
  let next = decodeURIComponent(current);
  while (next !== current) {
    current = next;
    // A percent sign that was itself encoded ends here.
    try { next = decodeURIComponent(current); } catch { break; }
  }
  return current;
}

/** The address when it is a page of this Deft (path, query and hash) that can be opened after signing in, else null. */
export function safePostLoginDestination(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  if (value.length > MAX_ADDRESS_LENGTH || CONTROL_CHARACTER.test(value)) return null;
  try {
    const base = new URL('https://deft.local');
    const destination = new URL(value, base);
    if (destination.origin !== base.origin) return null;
    // Looked at after the dots are resolved: "/.//host" is "//host".
    const path = decodedPath(destination.pathname);
    if (/^\/[/\\\s]/.test(path) || CONTROL_CHARACTER.test(path)) return null;
    if (REFUSED_PATHS.some((refused) => `${path.toLowerCase()}/`.startsWith(`${refused}/`))) return null;
    return `${destination.pathname}${destination.search}${destination.hash}`;
  } catch {
    return null;
  }
}

/** True once this page has had a session, or has kept the address of one that ended. */
let settled = false;

/** Somebody is signed in: what this page shows from now on is theirs. */
export function sessionSeen(): void {
  settled = true;
}

/** For tests: a newly loaded page. */
export function startPage(): void {
  settled = false;
}

/** Keeps the address to open after signing in. `owner`: whose it is, or null when it is anyone's. */
export function keepReturnAddress(address: string, owner: string | null = null): void {
  try {
    sessionStorage.setItem(ADDRESS_KEY, address);
    if (owner) sessionStorage.setItem(OWNER_KEY, `${owner} ${address}`);
    else sessionStorage.removeItem(OWNER_KEY);
  } catch {
    // Storage is refused: sign-in ends on Home.
  }
}

/** The address of this page, or null where it holds a one-time code of an outside service. */
function currentAddress(): string | null {
  const { pathname, search, hash } = window.location;
  return pathname.endsWith('/connections/callback') ? null : `${pathname}${search ?? ''}${hash ?? ''}`;
}

/** The session of `owner` ended by itself on this page: they come back to it. */
export function rememberReturnAddress(owner: string | null): void {
  settled = true;
  const address = currentAddress();
  if (address) keepReturnAddress(address, owner);
  else forgetReturnAddress();
}

/**
 * Nobody is signed in on this page. It is kept only when it was opened that way: not after a sign-out here, and not
 * when it is a page someone else had, reached with the Back button. `refused` is the person whose stored session was
 * just refused: then it is theirs.
 */
export function rememberLinkAddress(refused: string | null = null): void {
  if (settled) return;
  const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  if (entry?.type === 'back_forward') return;
  const address = currentAddress();
  if (address) keepReturnAddress(address, refused);
}

export function forgetReturnAddress(): void {
  try {
    sessionStorage.removeItem(ADDRESS_KEY);
    sessionStorage.removeItem(OWNER_KEY);
  } catch {
    // Storage is refused: nothing was kept.
  }
}

/** The page to open now that `userId` is signed in, once. Null: Home. */
export function takeReturnAddress(userId: string | null): string | null {
  try {
    const address = sessionStorage.getItem(ADDRESS_KEY);
    const owner = sessionStorage.getItem(OWNER_KEY);
    forgetReturnAddress();
    const theirs = owner?.endsWith(` ${address}`) && owner !== `${userId} ${address}`;
    return theirs ? null : safePostLoginDestination(address);
  } catch {
    return null;
  }
}

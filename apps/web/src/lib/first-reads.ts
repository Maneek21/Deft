/**
 * What the page at this address reads first, once the sign-in check has
 * answered. The auth provider asks for these together with the check
 * (api.readAhead). Empty unless the address is the chat page's: the room it
 * names, or without one the room that opens there by itself.
 */
export function firstReadsFor(pathname: string | null, search: string): string[] {
  if (pathname !== '/chat') return [];
  const params = new URLSearchParams(search);
  if (!params.has('space')) {
    // A link to a message or a thread opens that one's room, which its own read says.
    const opens = params.has('message') || params.has('thread') ? null : ownRoom();
    return opens ? ['/api/spaces', `/api/messages/${opens}`] : ['/api/spaces'];
  }
  const spaceId = params.get('space');
  return isRoomId(spaceId) ? ['/api/spaces', `/api/messages/${spaceId}`] : [];
}

// An id goes into a request path as it is, so only what an id is made of, and no longer than one.
const isRoomId = (id: string | null): id is string => id !== null && /^[A-Za-z0-9_-]{1,128}$/.test(id);

/** Where this browser keeps the signed-in person's room in this workspace, or null when the sign-in cannot be read. */
export function ownRoomKey(): string | null {
  try {
    const token = localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token');
    const claims = JSON.parse(atob(token!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
    if (typeof claims.id !== 'string' || typeof claims.org_id !== 'string') return null;
    return `deft-chat-opens:${encodeURIComponent(claims.org_id)}:${encodeURIComponent(claims.id)}`;
  } catch {
    return null;
  }
}

/**
 * Keeps which room the chat page opens by itself. It only says what to read ahead, never which room opens. `key` is
 * ownRoomKey from before the rooms were read: nothing is kept when somebody else signed in meanwhile.
 */
export function rememberOwnRoom(key: string | null, spaceId: string | null): void {
  if (!key || key !== ownRoomKey()) return;
  try {
    if (!spaceId) localStorage.removeItem(key);
    else if (localStorage.getItem(key) !== spaceId) localStorage.setItem(key, spaceId);
  } catch {
    // Storage is refused or full: the next visit reads the room when it opens.
  }
}

function ownRoom(): string | null {
  const key = ownRoomKey();
  try {
    const spaceId = key && localStorage.getItem(key);
    return isRoomId(spaceId) ? spaceId : null;
  } catch {
    return null;
  }
}

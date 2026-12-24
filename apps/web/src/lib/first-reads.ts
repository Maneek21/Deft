/**
 * What the page at this address reads first, once the sign-in check has
 * answered. The auth provider asks for these together with the check
 * (api.readAhead). Empty unless the address names a room.
 */
export function firstReadsFor(pathname: string | null, search: string): string[] {
  if (pathname !== '/chat') return [];
  const spaceId = new URLSearchParams(search).get('space');
  // An id goes into a request path as it is, so only what an id is made of, and no longer than one.
  if (!spaceId || !/^[A-Za-z0-9_-]{1,128}$/.test(spaceId)) return [];
  return ['/api/spaces', `/api/messages/${spaceId}`];
}

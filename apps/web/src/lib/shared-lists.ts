import type { Middleware } from 'swr';
import { sessionSWRPath, sessionSWRScope } from './session-cache';

/** The lists that the app's frame reads again after a lost connection, for every part that shows them. */
const OF_THE_FRAME = new Set(['/api/members', '/api/projects']);

/**
 * For the pages inside the frame: such a list is not read a second time when the browser says that it is online again.
 */
export const readByTheFrame: Middleware = (useNext) => (key, fetcher, config) => {
  const shared = typeof key === 'string' && sessionSWRScope(key) !== null && OF_THE_FRAME.has(sessionSWRPath(key));
  return useNext(key, fetcher, shared ? { ...config, revalidateOnReconnect: false } : config);
};

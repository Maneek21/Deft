import { api, hasStoredSessionChanged, isSameWebSession, readStoredAccessToken, readStoredRefreshToken } from '@/lib/api';

/** Whether the session whose access token `session` was is the one signed in now, on this page and in this browser: another tab may have changed it. */
export const isSignedInStill = (session: string | null): boolean =>
  isSameWebSession(session, api.getAccessToken()) && isSameWebSession(session, readStoredAccessToken());

/** A change that waited in line until another session had begun. Its screen is gone, so nobody is told. */
export class SessionOverError extends Error {}

/**
 * `send`, for a change whose turn comes later. A request goes out with whoever is signed in then, so one that waited
 * past the end of its session is not sent: it would be saved for the next person.
 */
export function forThisSession<T>(send: () => Promise<T>): () => Promise<T> {
  const session = api.getAccessToken() ?? readStoredRefreshToken();
  return () => (hasStoredSessionChanged(session) ? Promise.reject(new SessionOverError('Signed out before this change was sent')) : send());
}

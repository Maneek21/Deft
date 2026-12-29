import { api, hasStoredSessionChanged, isSameWebSession, readStoredAccessToken, readStoredRefreshToken } from '@/lib/api';

/** Whether the session whose access token `session` was is the one signed in now, on this page and in this browser: another tab may have changed it. */
export const isSignedInStill = (session: string | null): boolean =>
  isSameWebSession(session, api.getAccessToken()) && isSameWebSession(session, readStoredAccessToken());

/** Asks later whether the session of now still goes on. A renewal goes on with it. */
export function sessionHeld(): () => boolean {
  const here = api.getAccessToken();
  const session = here ?? readStoredRefreshToken();
  // This page's own token too: a browser that refuses storage has only that one.
  const onThisPage = () => !here || here === api.getAccessToken() || isSameWebSession(here, api.getAccessToken());
  return () => onThisPage() && !hasStoredSessionChanged(session);
}

/**
 * `send`, for a change whose turn comes later. A request goes out with whoever is signed in then, so one that waited
 * past the end of its session is not sent: it would be saved for the next person.
 */
export function forThisSession<T>(send: () => Promise<T>, held = sessionHeld()): () => Promise<T> {
  return () => (held() ? send() : Promise.reject(new Error('Signed out before this change was sent')));
}

import { api, isSameWebSession, readStoredAccessToken } from '@/lib/api';

/** Whether the session whose access token `session` was is the one signed in now, on this page and in this browser: another tab may have changed it. */
export const isSignedInStill = (session: string | null): boolean =>
  isSameWebSession(session, api.getAccessToken()) && isSameWebSession(session, readStoredAccessToken());

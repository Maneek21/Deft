'use client';

import { useContext } from 'react';
import { AuthContext } from '@/lib/auth-context';

/** Defty's user id in this workspace, or null when no session says it. Compare ids with it, never names. */
export function useDeftyUserId(): string | null {
  return useContext(AuthContext)?.org?.defty_user_id ?? null;
}

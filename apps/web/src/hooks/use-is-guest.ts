'use client';

import { useContext } from 'react';
import { AuthContext } from '@/lib/auth-context';

/** Whether the signed-in person is a guest here; false before they are known, and outside the app's own pages. */
export function useIsGuest(): boolean {
  return useContext(AuthContext)?.user?.role === 'guest';
}

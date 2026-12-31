'use client';

import { useContext, useMemo } from 'react';
import useSWR from 'swr';
import { AuthContext } from '@/lib/auth-context';
import { namesWithDefty } from '@/lib/collab-people';
import { membersKey } from './document-keys';
import { fetchScoped, type SessionScope } from './keys';

/** The names a row's "by" may show: this viewer's members list (the people rule), and Defty by its id (null outside the AuthProvider). */
export function useEditorNames(sessionScope: SessionScope): ReadonlyMap<string, string> {
  const members = useSWR<Array<{ id: string; name: string | null }>>(membersKey(sessionScope), fetchScoped, { revalidateOnFocus: false });
  const deftyUserId = useContext(AuthContext)?.org?.defty_user_id ?? null;
  return useMemo(() => namesWithDefty(new Map((Array.isArray(members.data) ? members.data : [])
    .filter((member) => typeof member.name === 'string' && member.name.trim()).map((member) => [member.id, member.name!] as const)), deftyUserId),
  [members.data, deftyUserId]);
}

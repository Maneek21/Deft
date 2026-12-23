'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { SPACE_SECTIONS_PATH as PATH, type SpaceSection } from '@/lib/space-sections';

async function readSections(): Promise<SpaceSection[]> {
  const res = await api.get(PATH);
  if (!res.ok) throw new Error(`Unable to load the sections (${res.status})`);
  const body = await res.json() as { sections?: unknown } | null;
  return Array.isArray(body?.sections) ? body.sections as SpaceSection[] : [];
}

/** What the server says about a refusal, in its words. */
export class SectionRefusal extends Error {}
async function accepted(sent: Promise<Response>): Promise<Response> {
  const res = await sent;
  if (res.ok) return res;
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  throw new SectionRefusal(typeof body?.error === 'string' ? body.error : '');
}

// One change after the other, so the last one made here is the last one the server gets.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(send: () => Promise<T>): Promise<T> {
  const turn = queue.then(send);
  queue = turn.catch(() => undefined);
  return turn;
}

/** The person's own sections. They are read again when the window comes back, so another device's change shows. */
export function useSpaceSections() {
  const { sessionCacheScope } = useAuth();
  const { data, error, mutate } = useSWR<SpaceSection[]>(sessionSWRKey(sessionCacheScope, PATH), readSections);

  /** Shows `next` at once and sends the change; a refusal shows the server's list instead, and throws. */
  const change = useCallback(async (next: (sections: SpaceSection[]) => SpaceSection[], send: () => Promise<Response>) => {
    let after: SpaceSection[] = [];
    let refused: { cause: unknown } | undefined;
    await mutate(async () => {
      try {
        await inTurn(() => accepted(send()));
        return after;
      } catch (cause) {
        refused = { cause };
        // An earlier change that was saved is in this list. Going back to the one before would take it away for a moment.
        return readSections().catch(() => { throw cause; });
      }
    }, { optimisticData: (saved, shown) => (after = next(shown ?? saved ?? [])), rollbackOnError: true, revalidate: true });
    if (refused) throw refused.cause;
  }, [mutate]);

  /** Makes a section, with a channel in it when one is given, and shows it once the server has it. */
  const create = useCallback(async (name: string, spaceId?: string): Promise<string> => {
    const res = await inTurn(() => accepted(api.post(PATH, { name, ...(spaceId ? { space_id: spaceId } : {}) })))
      .catch(async (cause: unknown) => { await mutate().catch(() => undefined); throw cause; });
    const { section } = await res.json() as { section: SpaceSection };
    await mutate().catch(() => undefined);
    return section.id;
  }, [mutate]);

  return { sections: data, failed: Boolean(error) && !data, retry: () => { void mutate(); }, change, create };
}

'use client';

import { useCallback, useEffect } from 'react';
import type { Socket } from 'socket.io-client';
import useSWR, { mutate as swrMutate } from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { forThisSession, sessionHeld } from '@/lib/session-writer';
import { getSocket } from '@/lib/socket';
import { isSpaceSectionsKey, SPACE_SECTIONS_PATH as PATH, type SpaceSection } from '@/lib/space-sections';

/** The server tells this page of changes made elsewhere. One older than this page does not say so. */
let live = false;

async function readSections(): Promise<SpaceSection[]> {
  const res = await api.get(PATH);
  if (!res.ok) throw new Error(`Unable to load the sections (${res.status})`);
  const body = await res.json() as { sections?: unknown; live?: unknown } | null;
  live = body?.live === true;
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
/** Changes made here that are on their way. The list is read after each. */
let sending = 0;
function inTurn<T>(send: () => Promise<T>): Promise<T> {
  sending += 1;
  const turn = queue.then(forThisSession(send)).finally(() => { sending -= 1; });
  queue = turn.catch(() => undefined);
  return turn;
}

/** Reads the sections again when the server tells of a change made elsewhere, and after a lost connection. Returns the way to stop. */
export function followSpaceSections(socket: Pick<Socket, 'on' | 'off'>): () => void {
  const again = () => { swrMutate(isSpaceSectionsKey).catch(() => undefined); };
  let lost = false;
  const onChanged = () => { if (sending === 0) again(); };
  const onLost = () => { lost = true; };
  // Sent once this connection is told of changes. The first one after loading has missed nothing.
  const onBack = () => { if (lost) again(); lost = false; };
  socket.on('space_sections:changed', onChanged);
  socket.on('disconnect', onLost);
  socket.on('presence:init', onBack);
  return () => {
    socket.off('space_sections:changed', onChanged);
    socket.off('disconnect', onLost);
    socket.off('presence:init', onBack);
  };
}

/** The person's own sections. The app's frame reads them again when they change elsewhere (followSpaceSections). */
export function useSpaceSections() {
  const { sessionCacheScope } = useAuth();
  const { data, error, mutate } = useSWR<SpaceSection[]>(sessionSWRKey(sessionCacheScope, PATH), readSections, { revalidateOnFocus: !live });

  // Nothing is told without a connection.
  useEffect(() => {
    const onLook = () => {
      const token = localStorage.getItem('deft-access-token');
      if (live && token && !getSocket(token).connected) mutate().catch(() => undefined);
    };
    window.addEventListener('focus', onLook);
    return () => window.removeEventListener('focus', onLook);
  }, [mutate]);

  /** Shows `next` at once and sends the change; a refusal shows the server's list instead, and throws. */
  const change = useCallback(async (next: (sections: SpaceSection[]) => SpaceSection[], send: () => Promise<Response>) => {
    let after: SpaceSection[] = [];
    let refused: { cause: unknown } | undefined;
    // Whoever is signed in after this session has sections of their own: they are not read into this list.
    const held = sessionHeld();
    await mutate(async () => {
      try {
        await inTurn(() => accepted(send()));
        return after;
      } catch (cause) {
        refused = { cause };
        if (!held()) throw cause;
        // An earlier change that was saved is in this list. Going back to the one before would take it away for a moment.
        return readSections().catch(() => { throw cause; });
      }
    }, { optimisticData: (saved, shown) => (after = next(shown ?? saved ?? [])), rollbackOnError: true, revalidate: held });
    if (refused) throw refused.cause;
  }, [mutate]);

  /** Makes a section, with a channel in it when one is given, and shows it once the server has it. */
  const create = useCallback(async (name: string, spaceId?: string): Promise<string> => {
    const held = sessionHeld();
    const res = await inTurn(() => accepted(api.post(PATH, { name, ...(spaceId ? { space_id: spaceId } : {}) })))
      .catch(async (cause: unknown) => { if (held()) await mutate().catch(() => undefined); throw cause; });
    const { section } = await res.json() as { section: SpaceSection };
    if (held()) await mutate().catch(() => undefined);
    return section.id;
  }, [mutate]);

  return { sections: data, failed: Boolean(error) && !data, retry: () => { void mutate(); }, change, create };
}

import { useEffect, useReducer } from 'react';
import { api } from './api';
import { onSessionEnd } from './session-local-data';

/**
 * Uploaded profile photos. Lists and live messages name one by a short address
 * whose last part changes with the photo. An <img> cannot send the sign-in
 * header, so the photo is read here, once, and every avatar on the page shows
 * the same local copy. Only this page keeps it: the browser stores no answer,
 * so the next page load reads the photo again.
 */
/** A profile photo, or the workspace's logo, whose address also changes with every upload. */
const ADDRESS = /^\/api\/(?:avatars\/[A-Za-z0-9_-]+\/[0-9a-f]{64}|workspace\/logo\/[0-9a-f-]{36}\.(?:png|jpg|webp))$/;
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const READS_AT_ONCE = 6;
const RETRY_MS = 30_000;
/** Photos kept, and addresses remembered as missing. Photos on screen stay, even beyond it. */
const KEPT = 200;

/** The local copies, longest unused first. */
const shown = new Map<string, string>();
/** Photos the server does not have (any more): asking again would not help. */
const gone = new Set<string>();
const watchers = new Map<string, Set<() => void>>();
const waiting = new Set<string>();
/** Addresses with a later try already set. */
const later = new Set<string>();
/** The reads of this session. One of an ended session keeps its own set, so it holds nothing up here. */
let reading = new Set<string>();

onSessionEnd(() => {
  const copies = [...shown.values()];
  shown.clear();
  gone.clear();
  waiting.clear();
  reading = new Set();
  // Every avatar on screen goes back to its initials before its copy is
  // released, and asks again once somebody is signed in.
  for (const [address, watching] of watchers) {
    askLater(address);
    for (const changed of watching) changed();
  }
  for (const copy of copies) URL.revokeObjectURL(copy);
});

function ask(address: string): void {
  if (!watchers.has(address) || shown.has(address) || gone.has(address) || reading.has(address)) return;
  waiting.add(address);
  readNext();
}

function askLater(address: string): void {
  if (later.has(address)) return;
  later.add(address);
  setTimeout(() => {
    later.delete(address);
    if (!watchers.has(address)) return;
    if (api.getAccessToken()) ask(address);
    else askLater(address);
  }, RETRY_MS);
}

function readNext(): void {
  for (const address of waiting) {
    if (reading.size >= READS_AT_ONCE) return;
    waiting.delete(address);
    // Nobody shows it any more: it is read if it comes back.
    if (watchers.has(address)) void read(address);
  }
}

/** The API's own "no such photo". A server without this route answers plain text, and may know it after its update. */
async function isMissing(response: Response): Promise<boolean> {
  if (response.status !== 404 || !response.headers.get('Content-Type')?.includes('application/json')) return false;
  const body = await response.json() as { code?: unknown } | null;
  return body?.code === 'NOT_FOUND';
}

async function read(address: string): Promise<void> {
  const session = reading;
  session.add(address);
  let picture: Blob | null = null;
  let missing = false;
  try {
    const response = await api.get(address);
    if (response.ok) {
      picture = await response.blob();
      missing = !PICTURE_TYPES.has(picture.type);
    } else missing = await isMissing(response);
  } catch {
    // Asked again later.
  }
  // Read for a session that has ended: the new one asks for itself.
  if (session !== reading) return;
  session.delete(address);
  if (missing) {
    gone.add(address);
    for (const oldest of gone) {
      if (gone.size <= KEPT) break;
      gone.delete(oldest);
    }
  } else if (picture) {
    shown.set(address, URL.createObjectURL(picture));
    releaseUnused();
  } else askLater(address);
  for (const changed of watchers.get(address) ?? []) changed();
  readNext();
}

/** Beyond the limit, releases the longest unused photos that no avatar shows. */
function releaseUnused(): void {
  // After the drawing under way, whose avatars may not be watching yet.
  if (shown.size > KEPT) setTimeout(() => {
    for (const [address, copy] of shown) {
      if (shown.size <= KEPT) return;
      if (watchers.has(address)) continue;
      shown.delete(address);
      URL.revokeObjectURL(copy);
    }
  });
}

function watch(address: string, changed: () => void): () => void {
  const watching = watchers.get(address) ?? new Set();
  watchers.set(address, watching.add(changed));
  // Read between this avatar's drawing and now.
  if (shown.has(address)) changed();
  else ask(address);
  return () => {
    watching.delete(changed);
    if (watching.size > 0) return;
    watchers.delete(address);
    const copy = shown.get(address);
    if (!copy) return;
    // Last used now.
    shown.delete(address);
    shown.set(address, copy);
    releaseUnused();
  };
}

/** What an <img> can show for an avatar value; null while there is no picture (yet), so the initials stand. */
export function useAvatarPhoto(value: string | null | undefined): string | null {
  const address = value && ADDRESS.test(value) ? value : null;
  const [, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => (address ? watch(address, changed) : undefined), [address]);
  return address ? shown.get(address) ?? null : value || null;
}

import { useEffect, useReducer } from 'react';
import { api } from './api';
import { onSessionEnd } from './session-local-data';

/**
 * Uploaded profile photos. Lists and live messages name one by a short address
 * whose last part changes with the photo. An <img> cannot send the sign-in
 * header, so the photo is read here, once, and every avatar on the page shows
 * the same local copy; the browser keeps the answer for the next page load.
 */
const ADDRESS = /^\/api\/avatars\/[A-Za-z0-9_-]+\/[0-9a-f]{64}$/;
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const READS_AT_ONCE = 6;
const RETRY_MS = 30_000;

const shown = new Map<string, string>();
/** Photos the server does not have (any more): asking again would not help. */
const gone = new Set<string>();
const watchers = new Map<string, Set<() => void>>();
const waiting = new Set<string>();
const reading = new Set<string>();
let session = 0;

onSessionEnd(() => {
  session += 1;
  for (const url of shown.values()) URL.revokeObjectURL(url);
  shown.clear();
  gone.clear();
});

function ask(address: string): void {
  if (!watchers.has(address) || shown.has(address) || gone.has(address) || reading.has(address)) return;
  waiting.add(address);
  readNext();
}

function readNext(): void {
  for (const address of waiting) {
    if (reading.size >= READS_AT_ONCE) return;
    waiting.delete(address);
    // Nobody shows it any more: it is read if it comes back.
    if (watchers.has(address)) void read(address);
  }
}

async function read(address: string): Promise<void> {
  reading.add(address);
  const startedIn = session;
  let again = false;
  try {
    const response = await api.get(address);
    if (response.ok) {
      const picture = await response.blob();
      if (startedIn !== session) again = true;
      else if (PICTURE_TYPES.has(picture.type)) shown.set(address, URL.createObjectURL(picture));
      else gone.add(address);
    } else if (response.status === 404) gone.add(address);
    else again = true;
  } catch {
    again = true;
  } finally {
    reading.delete(address);
  }
  if (again) setTimeout(() => ask(address), RETRY_MS);
  for (const changed of watchers.get(address) ?? []) changed();
  readNext();
}

function watch(address: string, changed: () => void): () => void {
  const watching = watchers.get(address) ?? new Set();
  watchers.set(address, watching.add(changed));
  // Read between this avatar's drawing and now.
  if (shown.has(address)) changed();
  else ask(address);
  return () => {
    watching.delete(changed);
    if (watching.size === 0) watchers.delete(address);
  };
}

/** What an <img> can show for an avatar value; null while there is no picture (yet), so the initials stand. */
export function useAvatarPhoto(value: string | null | undefined): string | null {
  const address = value && ADDRESS.test(value) ? value : null;
  const [, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => (address ? watch(address, changed) : undefined), [address]);
  return address ? shown.get(address) ?? null : value || null;
}

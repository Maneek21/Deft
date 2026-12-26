// What Deft and an app at its own address say to each other, over the holder
// between them (lib/app-holder.ts). Plain objects of exactly these shapes;
// anything else is dropped. The ids open nothing: they say who is looking.

/** What Deft tells the app. `out`: the person signs out of Deft. */
export type SaidByDeft =
  | { say: 'now'; person: string; workspace: string; look: 'light' | 'dark'; shown: boolean }
  | { say: 'out' };

export const deftSays = (words: SaidByDeft) => ({ is: 'deft', v: 1, ...words });

/** What the app tells Deft. `own`: it cannot work in this frame. `gone`: it has forgotten its session. `open`: a place in Deft. */
export type SaidByApp = { say: 'ready' | 'own' | 'gone' } | { say: 'open'; to: string };

const PLACES: Record<string, { path: string; at?: string }> = {
  task: { path: '/tasks', at: '/tasks?task=' },
  page: { path: '/knowledge', at: '/knowledge?slug=' },
  event: { path: '/calendar', at: '/calendar?event=' },
  // Files are named by a UUID. /f/link is a page for people outside.
  file: { path: '/drive', at: '/f/' },
  drive: { path: '/drive' },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page of Deft that an app names by a kind and an id. The address is made here, so no other parameter gets into it. */
function placeInDeft(what: unknown, id: unknown): string | null {
  const place = typeof what === 'string' && Object.hasOwn(PLACES, what) ? PLACES[what]! : null;
  if (!place) return null;
  if (id === undefined) return place.path;
  if (typeof id !== 'string' || id.length < 1 || id.length > 200) return null;
  if (!place.at) return place.path;
  if (what === 'file' && !UUID.test(id)) return null;
  // Half of a sign outside the basic plane has no form in an address.
  try { return place.at + encodeURIComponent(id); } catch { return null; }
}

export function heardFromApp(data: unknown): SaidByApp | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const { is, v, say, ...rest } = data as Record<string, unknown>;
  if (is !== 'deft-app' || v !== 1) return null;
  if (say === 'open') {
    const { what, id, ...more } = rest;
    const to = Object.keys(more).length === 0 ? placeInDeft(what, id) : null;
    return to ? { say, to } : null;
  }
  return (say === 'ready' || say === 'own' || say === 'gone') && Object.keys(rest).length === 0 ? { say } : null;
}

/** The app's own window. The names are after the `#`, so no server gets them, and the app opens for this person only. */
export const ownWindow = (origin: string, person: string, workspace: string) => `${origin}/for#${encodeURIComponent(person)}.${encodeURIComponent(workspace)}`;

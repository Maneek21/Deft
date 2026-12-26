/**
 * A message that left its box, in this tab's storage until the server has answered for it: a reload cuts its request off,
 * and the page after it posts the message once more under the same key (lib/resume-sends.ts). One that failed stays with
 * its key and what went with it for as long as it stands in the box unchanged; its text is in the kept draft.
 * Kept for the person and workspace in its key, as the draft of its box is (lib/chat-drafts.ts).
 */
import type { JSONContent } from '@tiptap/core';
import { KEPT_SEND_PREFIX, keysFrom, mayKeep, tabStorage } from './chat-drafts';

export type KeptSend<Row = unknown, Attached = unknown> = {
  /** Its place among those kept in this tab. */
  n: number;
  /** When Send was pressed. */
  time: number;
  /** The box it came from, as its draft is kept, and the room or thread, as its outbox is named. */
  draftKey: string;
  room: string;
  /** Where and what is posted, and under which Idempotency-Key. */
  path: string;
  post: unknown;
  key: string;
  /** The message without what may change when it is sent again. */
  body: string;
  /** What stood in the box, and beside it. */
  doc: JSONContent;
  attached: Attached;
  /** As it is drawn while it is on its way; null for a scheduled message, which is not. */
  row: Row | null;
  known: string[];
  since: number;
  /** It is in the box again. */
  failed?: true;
};

function read(tab: Storage, name: string): KeptSend | null {
  try {
    const send = JSON.parse(tab.getItem(name) ?? 'null') as KeptSend | null;
    return send && Number.isFinite(send.n) && Number.isFinite(send.time) && typeof send.key === 'string' && send.doc?.type === 'doc' ? send : null;
  } catch { return null; }
}

/** The name and the message of each one kept from a box whose draft key starts so, in the order they were sent. */
export function keptSends(draftKeys: string): Array<{ name: string; send: KeptSend }> {
  const tab = tabStorage();
  try {
    return (tab ? keysFrom(tab, KEPT_SEND_PREFIX + draftKeys) : [])
      .flatMap((name) => { const send = read(tab!, name); return send ? [{ name, send }] : []; })
      .sort((a, b) => a.send.n - b.send.n);
  } catch { return []; }
}

/** Answers the name it is kept under, or null when the storage does not take it. */
export function keepSend(send: Omit<KeptSend, 'n'>): string | null {
  const tab = tabStorage();
  if (!tab || !mayKeep(send.draftKey)) return null;
  const name = `${KEPT_SEND_PREFIX}${send.draftKey}:${send.key}`;
  try {
    tab.setItem(name, JSON.stringify({ ...send, n: 1 + Math.max(0, ...keptSends('').map(({ send: { n } }) => n)) } satisfies KeptSend));
    return name;
  } catch {
    dropSend(name);
    return null;
  }
}

/** It is answered, or not the message in the box any more. */
export function dropSend(name: string): void {
  try { tabStorage()?.removeItem(name); } catch { /* nothing kept */ }
}

/** It goes back into the box. Answers whether it is still kept: not after a sign-out. */
export function failSend(name: string): boolean {
  const tab = tabStorage();
  const send = tab && read(tab, name);
  if (!send) return false;
  if (!mayKeep(send.draftKey)) {
    dropSend(name);
    return false;
  }
  try {
    tab.setItem(name, JSON.stringify({ ...send, failed: true } satisfies KeptSend));
    return true;
  } catch {
    // Not to be sent by itself while its text is in the box.
    dropSend(name);
    return false;
  }
}

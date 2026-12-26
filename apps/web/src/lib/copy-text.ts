import { onSessionEnd } from './session-local-data';

/** Copies `text` and says whether that worked, also on a page opened by a plain http address, which has no clipboard of its own. */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* Try a selected text field below. */ }
  }
  const giveBack = keepSelection();
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.className = 'pointer-events-none fixed left-0 top-0 opacity-0';
  // A phone zooms in on a field with smaller letters.
  field.style.fontSize = '16px';
  document.body.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    selectAll(field);
    return document.execCommand('copy');
  } catch {
    return false; // The browser may block both ways of copying.
  } finally {
    field.remove();
    giveBack();
  }
}

/** Selects all of a field; `select()` alone does not do it for a read-only one on every phone. */
export function selectAll(field: HTMLTextAreaElement): void {
  field.select();
  field.setSelectionRange(0, field.value.length);
}

/** What has the focus and what is selected now, in a field or on the page, and how to give both back. */
function keepSelection(): () => void {
  const focused = document.activeElement;
  const field = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : null;
  const [start, end, direction] = [field?.selectionStart ?? null, field?.selectionEnd ?? null, field?.selectionDirection];
  const page = document.getSelection();
  const [anchor, anchorAt, focus, focusAt] = [page?.anchorNode, page?.anchorOffset ?? 0, page?.focusNode, page?.focusOffset ?? 0];
  return () => {
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    // An email or number field has no selection to set.
    if (field) { if (start !== null) field.setSelectionRange(start, end, direction ?? undefined); }
    else if (anchor && focus) page?.setBaseAndExtent(anchor, anchorAt, focus, focusAt);
  };
}

/** Shows a text to copy by hand; false when what asked for it is no longer there. */
type Show = (text: string) => boolean;
let atPress: (() => Show) | null = null;

/** Set by the one CopyByHand on the page (components/copy-by-hand.tsx): `begin` is asked when a copy starts, what it gives when the browser refused it. */
export function onCopyRefused(begin: () => Show): () => void {
  atPress = begin;
  return () => { if (atPress === begin) atPress = null; };
}

const onDropped = new Set<() => void>();
/** Set by the same CopyByHand; returns how to stop. */
export function onCopyDropped(drop: () => void): () => void {
  onDropped.add(drop);
  return () => { onDropped.delete(drop); };
}
/** What the text was copied from may not be read here any more: it goes from the screen, and does not come later. */
export function dropCopyByHand(): void {
  for (const drop of [...onDropped]) drop();
}
onSessionEnd(dropCopyByHand);

/** As copyText; a copy the browser refuses is said in a dialog, with the text selected to copy by hand. `failed`: neither copied nor shown. */
export async function copyOrShown(text: string): Promise<'copied' | 'shown' | 'failed'> {
  const show = atPress?.();
  if (await copyText(text)) return 'copied';
  return show?.(text) ? 'shown' : 'failed';
}

/** As copyOrShown, for the button of a message on screen (components/toast.tsx): shown to copy by hand, it is not copied yet, so the message stays. */
export async function copyFromMessage(text: string): Promise<void | 'stay'> {
  const how = await copyOrShown(text);
  if (how === 'failed') throw new Error('Your browser blocked copying. Allow copying and try again.');
  if (how === 'shown') return 'stay';
}

/** As copyOrShown, for a button that only says when it copied. */
export async function copyOrShow(text: string): Promise<boolean> {
  return (await copyOrShown(text)) === 'copied';
}

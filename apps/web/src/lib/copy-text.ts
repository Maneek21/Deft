/** Copies `text` and says whether that worked, also on a page opened by a plain http address, which has no clipboard of its own. */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* Try a selected text field below. */ }
  }
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.className = 'pointer-events-none fixed left-0 top-0 opacity-0';
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false; // The browser may block both ways of copying.
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

let show: ((text: string) => void) | null = null;

/** Set by the one CopyByHand on the page (components/copy-by-hand.tsx). */
export function onCopyRefused(listener: (text: string) => void): () => void {
  show = listener;
  return () => { if (show === listener) show = null; };
}

/** As copyText; a copy the browser refuses is said in a dialog, with the text selected to copy by hand. */
export async function copyOrShow(text: string): Promise<boolean> {
  const copied = await copyText(text);
  if (!copied) show?.(text);
  return copied;
}

import { useEffect, useRef } from 'react';

const WITH_APP = (title: string) => `${title} — Deft`;

/** Who names the tab now, the one that came last on top. */
type Name = { order: number; title: string };
let names: Name[] = [];
let count = 0;
/** The page's own title, under all of them. */
let own = '';
/** The title on top as the browser gives it back: runs of spaces, tabs and line breaks are one space there. */
let shown = '';
let observer: MutationObserver | null = null;

function write() {
  document.title = names.at(-1)!.title;
  shown = document.title;
}
function add(name: Name) {
  if (names.length === 0) own = document.title;
  names = [...names, name].sort((a, b) => a.order - b.order);
  write();
  if (observer) return;
  // The page's own title can arrive after its content.
  observer = new MutationObserver(() => {
    if (document.title === shown) return;
    own = document.title;
    write();
  });
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
}
function remove(name: Name) {
  const onTop = names.at(-1) === name;
  names = names.filter((one) => one !== name);
  if (names.length > 0) { if (onTop) write(); return; }
  observer?.disconnect();
  observer = null;
  if (document.title === shown) document.title = own;
}

/**
 * Puts the name of what is open on the browser tab, over the page's own title, and follows a rename. Null (still
 * loading, or not for this person): the page's own title, which also comes back on leaving. Of two at once the one
 * that came last is shown, and the other again when it goes.
 */
export function usePageTitle(title: string | null): void {
  const order = useRef(0);
  useEffect(() => {
    order.current ||= ++count;
    if (title === null) return;
    const name = { order: order.current, title: WITH_APP(title.trim() || 'Untitled') };
    add(name);
    return () => remove(name);
  }, [title]);
}

import { useEffect } from 'react';

const WITH_APP = (title: string) => `${title} — Deft`;

/**
 * Puts the name of what is open on the browser tab, over the page's own title, and follows a rename. Null (still
 * loading, or not for this person): the page's own title, which also comes back on leaving.
 */
export function usePageTitle(title: string | null): void {
  useEffect(() => {
    if (title === null) return;
    const mine = WITH_APP(title.trim() || 'Untitled');
    let own = document.title;
    document.title = mine;
    // As the browser gives it back: runs of spaces, tabs and line breaks are one space there.
    const shown = document.title;
    // The page's own title can arrive after its content.
    const observer = new MutationObserver(() => {
      if (document.title === shown) return;
      own = document.title;
      document.title = mine;
    });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (document.title === shown) document.title = own;
    };
  }, [title]);
}

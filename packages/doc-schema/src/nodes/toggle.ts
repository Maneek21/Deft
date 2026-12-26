/**
 * Toggle block: @tiptap/extension-details with Deft defaults.
 *
 * In TipTap v3, the single @tiptap/extension-details package exports all three
 * required nodes: Details (wrapper), DetailsSummary (clickable header),
 * DetailsContent (collapsible body). `persist: true` stores the open state as
 * the `open` attribute, so it is part of the document.
 */
import { Details, DetailsSummary, DetailsContent } from '@tiptap/extension-details';

export const Toggle = Details.configure({
  HTMLAttributes: { class: 'deft-toggle' },
  persist: true,
  openClassName: 'deft-toggle-open',
  renderToggleButton: ({ element, isOpen }) => {
    element.setAttribute('aria-label', isOpen ? 'Close toggle' : 'Open toggle');
    element.setAttribute('aria-expanded', String(isOpen));
    // Enter and Space on the button are its own; the editor would take them for its text.
    element.onkeydown = (event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); };
  },
});

export const ToggleSummary = DetailsSummary.configure({
  HTMLAttributes: { class: 'deft-toggle-summary' },
});

export const ToggleContent = DetailsContent.configure({
  HTMLAttributes: { class: 'deft-toggle-content' },
});

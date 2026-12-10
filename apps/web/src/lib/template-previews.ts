// The templates gallery's previews and descriptions (DOCS-UI U12b, design
// 3.11). Imports only the browser-safe `@deft/doc-schema/templates-data`
// subpath: the package root loads happy-dom, Yjs and node:crypto (U12a).

import { BUILT_IN_TEMPLATES } from '@deft/doc-schema/templates-data';

/** One line about each built-in template, keyed by its `key`. An unknown key has none: the card shows its title only. */
export const TEMPLATE_DESCRIPTION: Record<string, string> = {
  meeting_notes: 'Attendees, agenda, notes, decisions and action items.',
  spec: 'Summary, problem, goals, design and open questions.',
  one_on_one: 'Check-in, topics, feedback and action items.',
  retro: "What went well, what didn't, ideas and action items.",
  proposal: 'Overview, scope, timeline, pricing and next steps.',
  handbook_page: 'Purpose, how it works, who to ask, with a table of contents.',
};

const markdownOf = (key: string): string => BUILT_IN_TEMPLATES.find((template) => template.key === key)?.markdown ?? '';

/** The `##` headings of a built-in template's markdown, in order; [] for an unknown key. */
export function templateHeadings(key: string): string[] {
  const headings: string[] = [];
  for (const line of markdownOf(key).split('\n')) {
    const match = /^##\s+(.*)/.exec(line);
    if (match && match[1]!.trim()) headings.push(match[1]!.trim());
  }
  return headings;
}

/** True when the template ends in a task list ("Action items"): the preview draws a checkbox row. */
export function templateHasActionItems(key: string): boolean {
  return markdownOf(key).includes('- [ ]');
}

/** True for the handbook page, which opens with a table of contents. */
export function templateHasContents(key: string): boolean {
  return markdownOf(key).includes('data-table-of-contents');
}

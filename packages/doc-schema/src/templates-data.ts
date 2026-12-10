// The built-in template definitions (DOCS-UI U12a). It has no imports, so
// the browser loads it through `@deft/doc-schema/templates-data` without the
// root entry's happy-dom, Yjs and node:crypto. templates.ts re-exports it for
// the server.

export type BuiltInTemplateKey = 'meeting_notes' | 'spec' | 'one_on_one' | 'retro' | 'proposal' | 'handbook_page';

const sections = (...headings: string[]) => headings.map((heading) => `## ${heading}\n\n`).join('');
const actionItems = '## Action items\n\n- [ ] \n';

/** The built-in templates. Each one's headings are the sections people fill in; "Action items" is a task list. */
export const BUILT_IN_TEMPLATES: ReadonlyArray<{ key: BuiltInTemplateKey; title: string; markdown: string }> = [
  { key: 'meeting_notes', title: 'Meeting notes', markdown: `${sections('Attendees', 'Agenda', 'Notes', 'Decisions')}${actionItems}` },
  { key: 'spec', title: 'Spec', markdown: sections('Summary', 'Problem', 'Goals', 'Non-goals', 'Design', 'Open questions') },
  { key: 'one_on_one', title: '1:1', markdown: `${sections('Check-in', 'Topics', 'Feedback')}${actionItems}` },
  { key: 'retro', title: 'Retro', markdown: `${sections('What went well', "What didn't", 'Ideas')}${actionItems}` },
  { key: 'proposal', title: 'Proposal', markdown: sections('Overview', 'Scope', 'Timeline', 'Pricing', 'Next steps') },
  {
    key: 'handbook_page',
    title: 'Handbook page',
    markdown: `<div data-table-of-contents></div>\n\n${sections('Purpose', 'How it works', 'Who to ask', 'Related pages')}`,
  },
];

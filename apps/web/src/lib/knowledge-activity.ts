/** What a change of a page touched, by the names the log keeps. The earlier text and the count of versions say nothing of their own. */
const CHANGED_PARTS: Record<string, string> = {
  content: 'text', type: 'kind of page', scope: 'who can read it', space_id: 'channel', metadata: 'details', previous_content: '', version: '',
};
export function changedParts(fields: readonly string[]): string {
  const parts = [...new Set(fields.map((field) => CHANGED_PARTS[field] ?? field.replaceAll('_', ' ')))].filter(Boolean);
  return `Changed: ${parts.join(', ') || 'links to other pages'}`;
}

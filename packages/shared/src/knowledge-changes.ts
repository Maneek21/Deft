/** What a change of a Knowledge page touched, by the names the log keeps. The earlier text, the count of versions and where it came from say nothing of their own. */
const CHANGED_PARTS: Record<string, string> = {
  content: 'text', type: 'kind of page', scope: 'who can read it', space_id: 'channel', metadata: 'details',
  previous_content: '', version: '', origin_space_id: '', origin_message_id: '',
};
export function changedParts(fields: readonly string[]): string {
  const parts = [...new Set(fields.map((field) => CHANGED_PARTS[field] ?? field.replaceAll('_', ' ')))].filter(Boolean);
  return parts.length > 0 ? `Changed: ${parts.join(', ')}` : 'Page saved';
}

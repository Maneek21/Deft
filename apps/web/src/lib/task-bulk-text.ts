// What is said after several tasks were changed at once.

export const countedTasks = (count: number) => `${count} task${count === 1 ? '' : 's'}`;

/** `said` of those that changed, and that the others of the `selected` did not: they had it already, or somebody was faster. */
export function bulkChangeText(said: (changed: number) => string, changed: number, selected: number): string {
  if (changed === 0) return `Nothing changed. ${selected === 1 ? 'The selected task stayed as it was' : 'The selected tasks stayed as they were'}.`;
  const rest = selected - changed;
  return rest > 0 ? `${said(changed)}. ${rest} stayed as ${rest === 1 ? 'it was' : 'they were'}.` : said(changed);
}

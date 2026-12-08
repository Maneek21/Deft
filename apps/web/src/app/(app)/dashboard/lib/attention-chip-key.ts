import type { DashboardAttention } from './facade';

const ownId = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/**
 * The React key of the attention chip at `position` in the dashboard's list.
 *
 * Two chips can read the same and link to the same place: two approvals
 * waiting on one agent for the same action both say "Scout needs approval:
 * note_to_wiki" and open the Inbox. So a chip is keyed on the row it stands
 * for (the action, else the task, else the Knowledge page), which also keeps
 * its key when the list around it changes. Only an item that names no row
 * falls back to its title with its place in the list; the title stays in
 * the key so another item at the same place is another chip.
 */
export function attentionChipKey(item: DashboardAttention, position: number): string {
  const action = ownId(item.action_id);
  if (action) return `${item.kind}:action:${action}`;
  const task = ownId(item.task_id);
  if (task) return `${item.kind}:task:${task}`;
  const page = ownId(item.wiki_page_id);
  if (page) return `${item.kind}:page:${page}`;
  return `${item.kind}:${position}:${item.title}`;
}

/**
 * The keys of a whole list of chips. A row the list names twice is two chips:
 * the first keeps the row's key, and a repeat adds a count (#2, #3, and on
 * past any key already given). So no two chips share a key, and a row's key
 * still does not depend on its place in the list.
 */
export function attentionChipKeys(items: readonly DashboardAttention[]): string[] {
  const used = new Set<string>();
  return items.map((item, position) => {
    const own = attentionChipKey(item, position);
    let key = own;
    for (let count = 2; used.has(key); count++) key = `${own}#${count}`;
    used.add(key);
    return key;
  });
}

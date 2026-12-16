// Only the catalog builder can supply live, already authorized entries.
// Leave profile selection disconnected until both transports support it.
type CatalogGroup = 'chat' | 'tasks' | 'knowledge-drive' | 'calendar' | 'apps' | 'personal' | 'management';

export const STARTER_NAMES = [
  'workspace_capabilities', 'search', 'fetch', 'attention_digest', 'list_my_tasks',
  'task_get', 'messages_recent', 'thread_fetch', 'wiki_search', 'document_get',
  'calendar_list', 'resolve_targets',
] as const;

const starter = new Set<string>(STARTER_NAMES);

export function selectCatalog<T extends { name: string; group: CatalogGroup; alias?: boolean }>(
  authorized: readonly T[],
  selected?: readonly CatalogGroup[],
): readonly T[] {
  // No selection is the legacy list, including its aliases and wire order.
  if (selected === undefined) return authorized;
  return authorized.filter(tool => !tool.alias && (starter.has(tool.name) || selected.includes(tool.group)));
}

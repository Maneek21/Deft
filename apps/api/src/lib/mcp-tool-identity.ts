/** Normalize the historical mcp__<slug>__<tool> storage form to the
 * connection-local tool name. Connection slugs never contain `__`. */
export function canonicalMcpToolName(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return toolName;
  const separator = toolName.indexOf('__', 'mcp__'.length);
  return separator >= 0 ? toolName.slice(separator + 2) : toolName;
}

/** Write-side override key: save tools whose own name starts with `mcp__` as
 * `mcp__<slug>__<tool>` so one prefix cut on read recovers the tool name. */
export function storedMcpToolName(connectionSlug: string, toolName: string): string {
  return toolName.startsWith('mcp__') ? `mcp__${connectionSlug}__${toolName}` : toolName;
}

/** Policy and destructive match forms: the name itself and each non-empty
 * suffix left after cutting a leading `mcp__<x>__` prefix. */
export function mcpToolNameForms(name: string): string[] {
  const forms: string[] = [];
  let current = name;
  while (current) {
    forms.push(current);
    const next = canonicalMcpToolName(current);
    if (!next || next === current) break;
    current = next;
  }
  return forms;
}

export function isMcpToolEnabled(
  enabledTools: string[] | null,
  _connectionSlug: string,
  toolName: string,
): boolean {
  if (enabledTools === null) return true;
  return enabledTools.some((configuredName) => canonicalMcpToolName(configuredName) === toolName);
}

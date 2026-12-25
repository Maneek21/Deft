import { filterHumanCatalogByProfile } from '../../../mcp-tool-profiles.js';
import { textResult, type ToolResult } from '../../types.js';
import { type HumanToolContext, requireScope, type HumanToolDescriptor } from '../shared.js';
import { read } from '../schema-helpers.js';

function operationalBoundary() {
  return {
    operationally_headless: false,
    ui_only: [
      'chat corrections and reactions',
      'changing who can open an existing document',
      'meeting invitations and room membership changes',
      'initial workspace authentication and connector authorization',
      'billing and provider secrets',
      'ownership transfer, member role changes, and member removal',
      'agent credential reveal, rotation, and deletion',
      'irreversible project deletion',
    ],
  };
}

export async function humanWorkspaceCapabilities(_args: Record<string, never>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const { humanCatalog } = await import('../catalog.js');
  const { humanToolScopeError } = await import('../registry.js');
  const { profile, hasApps, available, authorized, native } = await humanCatalog(ctx);
  const names = (tools: readonly { name?: unknown }[]) => tools.map(tool => String(tool.name)).sort();
  const visible = new Set(names(available));
  const granted = new Set(names(authorized));
  const additional: Record<string, string[]> = {};
  for (const larger of ['work', 'full'] as const) {
    if (profile === 'full' || profile === larger) continue;
    additional[larger] = names(filterHumanCatalogByProfile(authorized, larger)).filter(name => !visible.has(name));
  }
  return textResult({
    ...operationalBoundary(),
    role: ctx.role,
    granted_scopes: ctx.scopes,
    profile,
    available_tools: [...visible],
    additional_tools_by_profile: additional,
    requires_permission: Object.fromEntries(names(native).filter(name => !granted.has(name))
      .map(name => [name, humanToolScopeError(name)])),
    ...(hasApps ? {} : { app_tools: 'No App is installed. The tools for Apps and their records are listed once one is; list the tools again then.' }),
    guidance: 'Ask for updates each time. This connection does not push updates. A larger profile shows more tools without granting access. For tools that need permission, use ?profile=full and reconnect with the listed permissions. Access to each item still applies. Confirm exact IDs before writing. Reuse idempotency_key only for the same intent. Open Deft for actions listed in ui_only.',
  });
}

export const adminTools: HumanToolDescriptor[] = [
  {
    name: 'workspace_capabilities', order: 65, mode: 'read', modeOrder: 43,
    scope: 'read:workspace', scopeOrder: 42,
    handler: humanWorkspaceCapabilities,
    schemaOrder: 0,
    schema: () => read('workspace_capabilities', 'Inspect Deft MCP Capabilities', 'Check granted permissions, available tools and work that needs Deft. Ask for updates each time.'),
  },
];

import { discoverPersonalInstalledTools } from '../../installed-apps.js';
import { textResult, type ToolResult } from '../../types.js';
import { type HumanToolContext, requireScope, canManageWorkspace, type HumanToolDescriptor } from '../shared.js';
import { read } from '../schema-helpers.js';

function operationalBoundary() {
  return {
    operationally_headless: false,
    ui_only: [
      'chat corrections and reactions',
      'file uploads and changing who can open an existing document',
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
  const { HUMAN_TOOLS, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS, humanToolHasRequiredScope } = await import('../registry.js');
  const installed = await discoverPersonalInstalledTools(ctx, Object.keys(HUMAN_TOOLS));
  const available = [...HUMAN_READ_TOOLS, ...HUMAN_WRITE_TOOLS].filter((name) => {
    if (!humanToolHasRequiredScope(ctx.scopes, name)) return false;
    if (name === 'agent_employee_update_state' && !canManageWorkspace(ctx)) return false;
    return true;
  });
  return textResult({
    ...operationalBoundary(),
    role: ctx.role,
    granted_scopes: ctx.scopes,
    available_tools: [...available, ...installed.map(tool => tool.name)].sort(),
    guidance: 'Ask for updates with attention_digest. This connection does not push updates. Use resolve_targets for people and projects. Space lookups also need read:messages. Confirm exact IDs before writing. Reuse idempotency_key only for the same intent. Open Deft for actions listed in ui_only.',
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

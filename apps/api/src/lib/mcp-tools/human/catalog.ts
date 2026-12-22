import { filterHumanCatalogByProfile } from '../../mcp-tool-profiles.js';
import { toolSchemas } from '../index.js';
import { discoverPersonalInstalledTools } from '../installed-apps.js';
import { domains, HUMAN_TOOLS, humanToolHasRequiredScope } from './registry.js';
import { buildHumanToolSchemas } from './schemas.js';
import { canManageWorkspace, type HumanToolContext } from './shared.js';

// Only exclude actions the role can never perform. Access to a specific
// document, project or room is still checked when a tool runs.
const unavailableToGuests = new Set([
  'memory_write', 'project_create', 'project_update', 'project_archive',
  'approval_list', 'approval_get', 'approval_approve', 'approval_reject',
  ...domains.records.map(tool => tool.name),
  ...domains.apps.map(tool => tool.name).filter(name => name !== 'app_action_batch_get' && name !== 'app_action_batch_cancel'),
]);

/** The same discovery path serves tools/list and workspace_capabilities. */
export async function humanCatalog(ctx: HumanToolContext) {
  const profile = ctx.profile ?? 'full';
  const native = buildHumanToolSchemas(toolSchemas as unknown as Record<string, unknown>[])
    .filter(({ name }) => {
      if (name === 'agent_employee_update_state') return canManageWorkspace(ctx);
      return ctx.role !== 'guest' || !unavailableToGuests.has(String(name));
    });
  const granted = native.filter(tool => humanToolHasRequiredScope(ctx.scopes, String(tool.name)));
  const installed = await discoverPersonalInstalledTools(ctx, Object.keys(HUMAN_TOOLS));
  const authorized = [...granted, ...installed, ...(ctx.private_tools ?? [])];
  return { profile, native, authorized, available: filterHumanCatalogByProfile(authorized, profile) };
}

import { APP_TOOL_NAMES } from '../../agent-tools.js';
import { filterHumanCatalogByProfile } from '../../mcp-tool-profiles.js';
import { workspaceHasApps } from '../../workspace-apps.js';
import { writingOffer } from '../../connected-writing.js';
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
  // Without an App, its tools have nothing to work on. A call to one still runs.
  // A guest's list is the same either way: it does not tell whether there is one.
  const hasApps = ctx.role === 'guest' || await workspaceHasApps(ctx.org_id);
  // Listed, and named among what needs a permission, only for who may use it now.
  const writes = humanToolHasRequiredScope(ctx.scopes, 'defty_write') && await writingOffer(ctx) !== null;
  const native = buildHumanToolSchemas(toolSchemas as unknown as Record<string, unknown>[])
    .filter(({ name }) => {
      if (name === 'agent_employee_update_state') return canManageWorkspace(ctx);
      if (name === 'defty_write') return writes;
      if (!hasApps && APP_TOOL_NAMES.has(String(name))) return false;
      return ctx.role !== 'guest' || !unavailableToGuests.has(String(name));
    });
  const granted = native.filter(tool => humanToolHasRequiredScope(ctx.scopes, String(tool.name)));
  const installed = await discoverPersonalInstalledTools(ctx, Object.keys(HUMAN_TOOLS));
  const authorized = [...granted, ...installed, ...(ctx.private_tools ?? [])];
  return { profile, hasApps, native, authorized, available: filterHumanCatalogByProfile(authorized, profile) };
}

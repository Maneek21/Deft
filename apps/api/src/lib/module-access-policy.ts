import type { moduleInstallations } from '@deft/db/schema';
import type { ModuleActor } from '@deft/shared/modules';
import { ModuleError } from './module-errors.js';

// Who may read or write a module installation. Kept apart from
// module-service.ts, which imports the app's database client, so offline
// tools (the workspace exporter) apply the same rule.

type InstallationRow = typeof moduleInstallations.$inferSelect;
type AccessMode = 'read' | 'write';

export function isAdmin(actor: ModuleActor): boolean {
  return actor.kind === 'human' && (actor.role === 'owner' || actor.role === 'admin');
}

export function assertBaseReadAccess(actor: ModuleActor): void {
  if ((actor.kind === 'human' || actor.kind === 'defty') && actor.role === 'guest') {
    throw new ModuleError('Guests cannot access workspace apps', 'MODULE_ACCESS_DENIED', 403);
  }
  if (
    actor.kind === 'human'
    && actor.source === 'mcp'
    && !actor.scopes.includes('read:modules')
  ) {
    throw new ModuleError('Missing MCP scope: read:modules', 'MODULE_SCOPE_REQUIRED', 403);
  }
}

// A guest asking for one App or one App record by its id gets the answer a
// missing App gets, before anything is looked up, so the answer never says
// which ids are real. (Lists still answer guests with a plain refusal.)
export function assertNotGuestLookup(actor: ModuleActor): void {
  if ((actor.kind === 'human' || actor.kind === 'defty') && actor.role === 'guest') {
    throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
  }
}

const isAgent = (actor: ModuleActor): boolean => actor.kind === 'defty' || actor.kind === 'agent_employee';

/** Whether a tool of an agent asks: Defty, an agent employee, or an AI client with a person's own key. */
export const isAgentCaller = (actor: ModuleActor): boolean => isAgent(actor) || actor.source === 'mcp';

// An agent asking for one record of an app that is set to No access gets the
// answer a missing record gets, so the answer never says which ids are real.
// Asking by the app itself still says that access is not turned on.
export function assertRecordNotClosedToAgent(actor: ModuleActor, installation: Pick<InstallationRow, 'agent_access'>): void {
  if (isAgent(actor) && installation.agent_access === 'none') {
    throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  }
}

export function assertBaseWriteAccess(actor: ModuleActor): void {
  if ((actor.kind === 'human' || actor.kind === 'defty') && actor.role === 'guest') {
    throw new ModuleError('Guests cannot access workspace apps', 'MODULE_ACCESS_DENIED', 403);
  }
  if (
    actor.kind === 'human'
    && actor.source === 'mcp'
    && !actor.scopes.includes('write:modules')
  ) {
    throw new ModuleError('Missing MCP scope: write:modules', 'MODULE_SCOPE_REQUIRED', 403);
  }
}

export function assertInstallationAccess(
  actor: ModuleActor,
  installation: Pick<InstallationRow, 'is_enabled' | 'agent_access'>,
  mode: AccessMode,
  options?: { allowDisabledForAdmin?: boolean },
): void {
  if (mode === 'write') assertBaseWriteAccess(actor);
  else assertBaseReadAccess(actor);

  if (!installation.is_enabled) {
    if (!(options?.allowDisabledForAdmin && isAdmin(actor))) {
      throw new ModuleError('This app is turned off', 'MODULE_DISABLED', 409);
    }
  }

  if (isAgent(actor)) {
    if (installation.agent_access === 'none') {
      throw new ModuleError('Agent access is not turned on for this app', 'MODULE_ACCESS_DENIED', 403);
    }
    if (mode === 'write' && installation.agent_access !== 'write') {
      throw new ModuleError('Agent write access is not turned on for this app', 'MODULE_ACCESS_DENIED', 403);
    }
  }
}

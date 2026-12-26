/**
 * Where an agent's 1:1 conversation is listed in the side menu (Q08). An agent employee has its own row under
 * "Agent employees", so its conversation is not also listed under "Direct messages". Defty stays pinned in Direct
 * messages, and so does any agent that is not an employee (or every agent while the employee list could not be loaded):
 * a conversation is never left with no row at all.
 */
export type EmployeeListState = 'loading' | 'ready' | 'failed';

export function isListedUnderAgentEmployees(
  other: { id: string; kind?: string | null } | undefined,
  deftyUserId: string | null,
  employeeUserIds: ReadonlySet<string>,
  state: EmployeeListState,
): boolean {
  if (!other || other.kind !== 'agent' || other.id === deftyUserId) return false;
  // While the list loads the row is held back, so it does not appear in Direct messages and jump out of it.
  if (state === 'loading') return true;
  return state === 'ready' && employeeUserIds.has(other.id);
}

/** Whether the side menu lists an agent: a shared one, or your own Claude or Codex. Other people's are in the member lists, as Private. */
export function isListedInSideMenu(agent: { personal_agent?: string | null; access_profile?: { owner_user_id?: string | null } | null }, viewerId: string | undefined): boolean {
  return !agent.personal_agent || (viewerId !== undefined && agent.access_profile?.owner_user_id === viewerId);
}

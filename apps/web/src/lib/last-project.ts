/** The project this person last worked in, in this browser: the first choice for a task made where no project is open. */
const key = (who: { orgId: string; userId: string }) => `tasks:last-project:${who.orgId}:${who.userId}`;

export function lastProject(who: { orgId: string; userId: string } | null): string | null {
  try { return who && localStorage.getItem(key(who)); } catch { return null; }
}

export function rememberProject(who: { orgId: string; userId: string } | null, projectId: string): void {
  try { if (who) localStorage.setItem(key(who), projectId); } catch { /* storage unavailable: they choose next time */ }
}

// What GET /api/usage (Settings, Usage) and GET /api/agent-employees/:id/usage answer, and how the numbers read.

export type ActionCounts = { actions: number; waited: number; refused: number; failed: number };
export type AgentUsage = {
  id: string;
  name: string;
  avatar_url: string | null;
  /** A member's own Claude or Codex: today's count only. */
  personal: boolean;
  state: 'paused' | 'stopped' | null;
  today: { actions: number; limit: number } | null;
  last_7_days: ActionCounts | null;
  last_30_days: ActionCounts | null;
  last_active_at: string | null;
  /** Its numbers are for the workspace owner only. */
  owner_only: boolean;
};
export type DeftyTokens = { answers: number; tokens_in: number; tokens_out: number };
export type DeftyDay = DeftyTokens & { date: string };
export type WorkspaceUsage = {
  agents: AgentUsage[];
  resets_at: string;
  defty: { timezone: string; days: DeftyDay[]; models: Array<DeftyTokens & { model: string }> };
};

const number = new Intl.NumberFormat('en-US');
export const formatCount = (value: number) => number.format(value);

/** "3 waited for approval, 1 refused, 1 failed": what there was of each; empty when there was none. */
export function outcomesText(counts: ActionCounts): string {
  return ([[counts.waited, 'waited for approval'], [counts.refused, 'refused'], [counts.failed, 'failed']] as const)
    .filter(([count]) => count > 0).map(([count, what]) => `${formatCount(count)} ${what}`).join(', ');
}

/** "Dec 5", of a calendar day. */
export function formatUsageDay(date: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
}

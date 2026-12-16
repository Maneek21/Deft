/**
 * An agent's daily action limit, as the agent list and its usage page (settings/agent-employees/[id]/heartbeats) say
 * it. The count and the limit are the ones both pages already receive (`daily_action_count`, `max_daily_actions`).
 */

/** At the limit: the agent can take no more actions today until the count is reset. A limit of 0 or less is none. */
export function atDailyLimit(count: number | null | undefined, max: number | null | undefined): boolean {
  return typeof max === 'number' && max > 0 && (count ?? 0) >= max;
}

export const DAILY_LIMIT_REACHED = 'Daily limit reached';

/** "N of M actions today". */
export function dailyActionsText(count: number | null | undefined, max: number | null | undefined): string {
  return `${count ?? 0} of ${max ?? 0} actions today`;
}

/** What the usage page asks before it resets today's count. */
export function resetCountQuestion(name: string, max: number): { title: string; message: string; confirmLabel: string } {
  return {
    title: 'Reset today’s count?',
    message: `Reset today’s count for ${name}? It can use up to ${max} more ${max === 1 ? 'action' : 'actions'} today.`,
    confirmLabel: 'Reset count',
  };
}

/** Task rules as the settings page shows and saves them (routes/workflows.ts). */
export type RuleStep = { kind: string; [field: string]: unknown };

export type TaskRule = {
  id: string;
  name: string;
  trigger_type: string;
  trigger_config: Record<string, unknown> | null;
  action_type: string;
  action_config: Record<string, unknown> | null;
  is_active: boolean;
  created_at: string;
  /** Null or absent: every project. */
  project_id?: string | null;
  project_name?: string | null;
};

export const RULE_STARTS = [
  { value: 'task.status_changed', label: 'A task moves to' },
  { value: 'task.created', label: 'A task is created' },
  { value: 'task.assigned', label: 'A task is assigned' },
] as const;

export const TARGET_STATUSES = [
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'done', label: 'Done' },
  { value: 'cancelled', label: 'Cancelled' },
] as const;

const STATUS_NAMES: Record<string, string> = { backlog: 'Backlog', ...Object.fromEntries(TARGET_STATUSES.map((status) => [status.value, status.label])) };
const STEP_NAMES: Record<string, string> = {
  add_comment: 'add a comment', assign_to: 'assign it', add_label: 'add a label', notify: 'notify someone', unblock_dependents: 'tell who was waiting for it',
};
/** The steps the form has a line for. */
const FORM_STEPS = new Set(['add_comment', 'assign_to', 'add_label', 'notify']);

export function ruleSteps(rule: Pick<TaskRule, 'action_type' | 'action_config'>): RuleStep[] {
  const config = rule.action_config ?? {};
  return Array.isArray(config.actions) ? config.actions as RuleStep[] : [{ ...config, kind: rule.action_type }];
}

/** Whether the form can show every step. One it can't is left as it is. */
export function stepsFitForm(steps: RuleStep[]): boolean {
  return steps.every((step) => FORM_STEPS.has(step.kind)) && new Set(steps.map((step) => step.kind)).size === steps.length;
}

/** What starts the rule and where, as one line: "When a task moves to Done in Launch". */
export function ruleStartText(rule: Pick<TaskRule, 'trigger_type' | 'trigger_config' | 'project_name'>): string {
  const to = rule.trigger_config?.to_status;
  const start = rule.trigger_type === 'task.created' ? 'a task is created'
    : rule.trigger_type === 'task.assigned' ? 'a task is assigned'
      : typeof to === 'string' && to ? `a task moves to ${STATUS_NAMES[to] ?? to}` : 'a task’s status changes';
  return `When ${start}${rule.project_name ? ` in ${rule.project_name}` : ''}`;
}

export function ruleStepsText(rule: Pick<TaskRule, 'action_type' | 'action_config'>): string {
  return ruleSteps(rule).map((step) => STEP_NAMES[step.kind] ?? step.kind).join(', ');
}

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
  project_deleted?: boolean;
  /** Whether it also sends to a web address; the address itself only for owners and admins. */
  sends_to_address?: boolean;
  web_address?: WebAddress;
};

/** The action_type of a rule whose only step is its web address. */
export const SEND_STEP = 'send_to_address';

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
  if (rule.action_type === SEND_STEP) return [];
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

export function ruleStepsText(rule: Pick<TaskRule, 'action_type' | 'action_config' | 'sends_to_address' | 'web_address'>): string {
  const sends = rule.web_address ? `send to ${webAddressHost(rule.web_address.url)}` : rule.sends_to_address ? 'send to a web address' : null;
  return [...ruleSteps(rule).map((step) => STEP_NAMES[step.kind] ?? step.kind), ...(sends ? [sends] : [])].join(', ');
}

/** What a rule can no longer do, because the person or label it names is gone; null when nothing is missing. */
export function ruleGapText(rule: Pick<TaskRule, 'action_type' | 'action_config'>, people: ReadonlyArray<{ id: string }>, labels: ReadonlyArray<{ id: string }>): string | null {
  const gone = (list: ReadonlyArray<{ id: string }>, id: unknown) => typeof id === 'string' && id !== '' && !list.some((entry) => entry.id === id);
  const missing = ruleSteps(rule).flatMap((step) => {
    if (step.kind === 'assign_to' && gone(people, step.user_id)) return ['the person it assigns tasks to is no longer in the workspace'];
    if (step.kind === 'notify' && gone(people, step.user_id)) return ['the person it notifies is no longer in the workspace'];
    return step.kind === 'add_label' && gone(labels, step.label_id) ? ['its label was deleted'] : [];
  });
  return missing.length === 0 ? null : `Part of this rule does nothing: ${[...new Set(missing)].join(', and ')}. Edit the rule to choose again.`;
}

export type WebAddress = {
  url: string;
  /** Why nothing is sent: too many failures in a row, or who saved the rule last is no longer an owner or admin. */
  stopped: 'failures' | 'saver' | null;
  saved_by_name: string | null;
};

/** One message to a rule's web address. */
export type WebSend = {
  id: string;
  kind: string;
  time: string;
  status: 'waiting' | 'sent' | 'failed' | 'stopped';
  attempts: number;
  response_status: number | null;
  reason: string | null;
  /** Null for a test, and for a task the reader can't open. */
  task: { key: string; title: string } | null;
};

export function webAddressHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export function stoppedText(address: Pick<WebAddress, 'stopped' | 'saved_by_name'>): string {
  return address.stopped === 'saver'
    ? `Sending stopped: ${address.saved_by_name ?? 'who saved this rule last'} is no longer an owner or admin. Turned on again, the rule sends the tasks you can open.`
    : 'Sending is paused after 20 failed messages in a row. The rule’s other actions still run.';
}

const NOT_SENT: Record<string, string> = {
  paused: 'Not sent, sending was paused', rule_off: 'Not sent, the rule was paused', address_removed: 'Not sent, the address was removed',
  saver: 'Not sent, who saved the rule is no longer an owner or admin', task_unavailable: 'Not sent, who saved the rule can’t open the task',
  limit: 'Not sent, this workspace made too many outside requests',
};

export function sendResultText(send: Pick<WebSend, 'status' | 'attempts' | 'response_status' | 'reason'>): string {
  const last = send.response_status !== null ? `answer ${send.response_status}` : 'no answer';
  const tries = send.attempts > 1 ? `, ${send.attempts} tries` : '';
  if (send.status === 'sent') return `Arrived${tries}`;
  if (send.status === 'waiting') return send.attempts === 0 ? 'On its way' : `Will be tried again, ${last}${tries}`;
  if (send.status === 'stopped') return NOT_SENT[send.reason ?? ''] ?? 'Not sent';
  return `Failed, ${last}${tries}`;
}

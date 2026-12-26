type RecordValue = Record<string, unknown>;
export type TaskReviewTarget = { kind: 'members' | 'projects' | 'tasks'; id: string };
export type TaskReviewLabels = { key: string; names: Record<string, string> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const id = (params: RecordValue, field: string) => text(params[field]) || text(object(params.patch)[field]);

export function taskReviewTargets(params: RecordValue): TaskReviewTarget[] {
  const targets: TaskReviewTarget[] = [];
  const add = (kind: TaskReviewTarget['kind'], value: string) => {
    if (UUID.test(value) && !targets.some(target => target.kind === kind && target.id === value)) targets.push({ kind, id: value });
  };
  add('members', id(params, 'assignee_id'));
  add('projects', id(params, 'project_id'));
  for (const subtask of Array.isArray(params.subtasks) ? params.subtasks : []) add('members', id(object(subtask), 'assignee_id'));
  // Presentation lookups are bounded; remaining targets still show their exact IDs.
  return targets.slice(0, 32);
}

/** As many as the tasks of one bulk change. One that was not looked up is said by its id. */
const LOOK_UPS = 50;

/** Which of an action's fields hold a task by its raw id, each task once. */
export type TaskIdField = { key: string; id: string };
type MayHoldTasks = { action: string; params: RecordValue; connected_tool?: boolean; content_redacted?: boolean; content_withheld?: boolean };
const TASK_FIELD = /(?:^|_)task_(?:id|identifier)s?$/;

/** A task's key, as a proposal names it, in any case: BCN-17, 9RC-1 (apps/api lib/task-key.ts). */
export const TASK_KEY = /^(?=[0-9]*[A-Z])[A-Z0-9]+-\d+$/i;
const isTaskKey = (value: unknown): value is string => typeof value === 'string' && TASK_KEY.test(value.trim());
export const isRawId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value.trim());
export const isTaskField = (key: string) => TASK_FIELD.test(key);
/** A step of a plan that goes to a connected tool: its input is the tool's, whatever its fields are called. */
export const isConnectedStep = (step: RecordValue) => [step.tool, step.action].some(name => text(name).startsWith('mcp__'));

/** An App's own fields and what a connected tool is sent can be called the same, and are not Deft's tasks. */
export function namesDeftTasks({ action, connected_tool }: Pick<MayHoldTasks, 'action' | 'connected_tool'>) {
  return connected_tool !== true && !/^(?:mcp__|module_record|app_run)/.test(action);
}

/** The fields that hold a task by its raw id. */
export const taskIdFields = (action: MayHoldTasks): TaskIdField[] => taskFields(action, isRawId);
/** The fields that hold a task by its key. */
export const taskKeyFields = (action: MayHoldTasks): TaskIdField[] => taskFields(action, isTaskKey);

function taskFields(action: MayHoldTasks, names: (value: unknown) => value is string): TaskIdField[] {
  const found: TaskIdField[] = [];
  if (!namesDeftTasks(action) || action.content_redacted || action.content_withheld) return found;
  const add = (key: string, value: unknown) => {
    if (names(value) && !found.some(field => field.id === value.trim())) found.push({ key, id: value.trim() });
  };
  const read = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(read); return; }
    const fields = object(value);
    for (const [key, next] of Object.entries(fields)) {
      if (key === 'metadata' || key === 'data' || (key === 'params' && isConnectedStep(fields))) continue;
      if (isTaskField(key)) (Array.isArray(next) ? next : [next]).forEach(item => add(key, item));
      else read(next);
    }
  };
  if (/(?:^|_)task(?:_|$)/.test(action.action)) add('id', action.params.id);
  read(action.params);
  return found;
}

export function taskReviewTargetLabel(kind: TaskReviewTarget['kind'], targetId: string, labels?: TaskReviewLabels | null) {
  const name = labels?.names[`${kind}:${targetId}`];
  return name ? `${name} (ID: ${targetId})` : `ID: ${targetId}`;
}

export function taskReviewAssignmentLines(params: RecordValue, labels?: TaskReviewLabels | null) {
  return ([['Assignee', 'members', 'assignee_id'], ['Project', 'projects', 'project_id']] as const)
    .flatMap(([label, kind, field]) => {
      const targetId = id(params, field);
      return targetId ? [`${label}: ${taskReviewTargetLabel(kind, targetId, labels)}`] : [];
    }).join('\n');
}

/** Display-only copy. Never pass this to approval or persist it as action params. */
export function taskReviewDisplayParams(params: RecordValue, labels?: TaskReviewLabels | null): RecordValue {
  const display: RecordValue & { patch: RecordValue } = { ...params, patch: { ...object(params.patch) } };
  const assigneeId = id(params, 'assignee_id'), projectId = id(params, 'project_id');
  if (assigneeId) {
    delete display.assignee;
    delete display.patch.assignee_name;
    display.assignee_name = labels?.names[`members:${assigneeId}`];
  }
  if (projectId) {
    delete display.project;
    delete display.project_title;
    display.project_name = labels?.names[`projects:${projectId}`];
  }
  return display;
}

/** `BCN-11 "Press embargo list"`, or nothing when the answer does not say which one it is. */
function taskName(row: RecordValue) {
  const key = taskKey(row), words = text(row.title).replace(/\s+/g, ' ');
  return key && words ? `${key} "${words}"` : '';
}
const taskKey = ({ project_prefix, number }: RecordValue) => text(project_prefix) && Number.isSafeInteger(number) ? `${text(project_prefix)}-${number}` : '';

const HEADLINE_TITLE = 80;
/** The name of a task for a line that has to stay short: its key, and the start of a long title. */
export function shortTaskName(name: string): string {
  const [, key, title] = /^(\S+) "([\s\S]*)"$/.exec(name) ?? [];
  return key && title && title.length > HEADLINE_TITLE ? `${key} "${title.slice(0, HEADLINE_TITLE - 1).trimEnd()}…"` : name;
}

export function loadTaskReviewLabels(options: {
  key: string;
  targets: TaskReviewTarget[];
  current: () => boolean;
  request: (path: string, options: { signal: AbortSignal }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
  publish: (labels: TaskReviewLabels) => void;
}) {
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && options.current();
  const finished = (async () => {
    const names: Record<string, string> = {};
    const once = options.targets.filter((target, index, all) => all.findIndex(other => other.kind === target.kind && other.id === target.id) === index);
    const targets = once.filter(target => UUID.test(target.id)).slice(0, LOOK_UPS);
    const keys = once.filter(target => target.kind === 'tasks' && isTaskKey(target.id)).map(target => target.id).slice(0, LOOK_UPS);
    const byKey = async () => {
      if (!keys.length || !current()) return;
      try {
        const response = await options.request(`/api/tasks/by-key?keys=${encodeURIComponent(keys.join(','))}`, { signal: controller.signal });
        if (!current() || !response.ok) return;
        const rows = await response.json();
        for (const row of Array.isArray(rows) ? rows.map(object) : []) {
          const key = taskKey(row), name = taskName(row);
          if (name) for (const asked of keys) if (asked.toUpperCase() === key.toUpperCase()) names[`tasks:${asked}`] = name;
        }
      } catch { /* As below: the key stays. */ }
    };
    await Promise.all([byKey(), ...targets.map(async target => {
      try {
        if (!current()) return;
        const response = await options.request(`/api/${target.kind}/${encodeURIComponent(target.id)}`, { signal: controller.signal });
        if (!current() || !response.ok) return;
        const value = object(await response.json());
        if (!current() || value.id !== target.id || value.is_deleted === true || value.is_active === false) return;
        const name = target.kind === 'tasks' ? taskName(value) : text(value.name);
        if (name) names[`${target.kind}:${target.id}`] = name;
      } catch { /* Names are optional display metadata; canonical targets stay reviewable. */ }
    })]);
    if (current()) options.publish({ key: options.key, names });
  })();
  return { finished, dispose: () => controller.abort() };
}

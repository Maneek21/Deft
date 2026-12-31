// One way to approve or dismiss an action, for every place that shows its
// card: Notifications, the bell, a chat and a thread. It sends the decision,
// and says only what the server is known to have answered:
//  - an answer that cannot be read is never taken for the decision that was
//    asked: the action is read again, and until then the card says so;
//  - when somebody else was first, the action is read again and shown as it is;
//  - what comes back after another person has signed in on this screen is dropped.
//
// What was decided here stays on screen after the list it came from drops it,
// until the person leaves the app: an action that is still running among them,
// which settles when a later read of it says how it ended.
import type { AgentAction } from '@/components/agent-action-card';
import { getAgentActionDisplayStatus, getAppRunReference, settledApprovalSnapshot } from '@/lib/agent-action-presentation';
import { api, storedAccount } from '@/lib/api';
import { actionFromApproval } from '@/lib/approval-action';
import { getActiveSessionCacheScope } from '@/lib/session-cache';

export type ApprovalDecision = 'approve' | 'reject';

/** Kept only by the card showing this warning, never by the shared decision cache. */
export class TaskChangedError extends Error {
  constructor(message: string, readonly actionId: string, readonly mark: string) {
    super(message);
  }
}

/** The server's answer, with what the card needs to say about it. `unknown`: nobody could read how it ended. */
export type ApprovalAnswer = Record<string, unknown> & {
  status?: string;
  success?: boolean;
  result?: unknown;
  error?: string;
  receipt?: AgentAction['receipt'];
  /** "Someone else already decided this." */
  decision_note?: string;
};

const OTHERS_DECISION = 'Someone else already decided this.';
const OWN_DECISION = 'You already decided this.';
const DECIDED = 'This was already decided.';
/** The refusals that mean the action no longer waits. */
const NO_LONGER_WAITING: readonly unknown[] = ['INVALID_STATE', 'APPROVAL_SUPERSEDED'];
/** How often a running action is read again: as often as a room reads its approvals (use-room-pending-approvals-refresh.ts). */
export const RUNNING_ACTION_READ_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const path = (id: string) => `/api/agent/actions/${encodeURIComponent(id)}`;

// ── How the action stands now ──

export type ActionNow = AgentAction & { undone_at?: string | null; decided_by_viewer?: boolean };

/** What the server says of the action, as it came and as the card reads it. One that does not answer in ten seconds cannot be read. */
async function readRow(id: string): Promise<{ row: Record<string, unknown>; now: ActionNow } | 'gone' | null> {
  try {
    const response = await api.fetch(path(id), { requestTimeoutMs: 10_000 });
    if (response.status === 403 || response.status === 404) return 'gone';
    if (!response.ok) return null;
    const row: unknown = await response.json();
    if (!isRecord(row) || typeof row.approval_status !== 'string' || typeof row.action !== 'string') return null;
    return { row, now: actionFromApproval(row as Parameters<typeof actionFromApproval>[0]) as ActionNow };
  } catch {
    return null;
  }
}

/** The action as the server has it. Null when that cannot be read; `gone` when it is not there for this person. */
export async function readActionNow(id: string): Promise<ActionNow | 'gone' | null> {
  const read = await readRow(id);
  return read === null || read === 'gone' ? read : read.now;
}

/**
 * The whole of an action of which the list sent a part. An answer about
 * anything else, or with less than the list had, is no answer: null, as when
 * it cannot be read. A known total the answer leaves out stays with it.
 */
export async function readRestOf(sent: AgentAction): Promise<ActionNow | 'gone' | null> {
  const read = await readRow(sent.id);
  if (read === null || read === 'gone') return read;
  const { row, now } = read;
  if (now.id !== sent.id || now.action !== sent.action) return null;
  // Decided already: that is the answer, whatever is kept of its content.
  if (now.approval_status !== 'pending') return DECIDED_STATES.includes(now.approval_status) ? now : null;
  if (!isRecord(row.params)) return null;
  if (now.content_redacted || now.content_withheld) return now;
  const params = withWhatIsKnown(sent.params, row.params);
  return params && { ...now, params };
}

/** Every state an action can have once it no longer waits (packages/db approvalStatusEnum). */
const DECIDED_STATES: readonly unknown[] = ['approved', 'rejected', 'expired'];

type Params = Record<string, unknown>;
const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** Whether `read` still has everything that is in `known`: every field of it, at any depth, and every entry in its place. */
function holds(known: unknown, read: unknown): boolean {
  if (known === undefined || known === null || known === '') return true;
  if (Array.isArray(known)) return Array.isArray(read) && known.every((entry, index) => holds(entry, read[index]));
  if (isRecord(known)) return isRecord(read) && Object.entries(known).every(([key, value]) => holds(value, read[key]));
  return known === read;
}

/** A text as the server writes its start (apps/api lib/document-send.ts): on one line. */
const onOneLine = (value: unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';

/** `read` with the totals known from `sent`, or null when it holds less than `sent` does. */
function withWhatIsKnown(sent: Params, read: Params): Params | null {
  const counted = (from: Params, to: Params, list: string, count: string): Params | null => {
    if (!holds(listOf(from[list]), listOf(to[list])) || listOf(to[list]).length < listOf(from[list]).length) return null;
    const totals = [from[count], to[count]].filter((total): total is number => typeof total === 'number');
    return totals.length ? { ...to, [count]: Math.max(...totals) } : to;
  };
  const started = (params: Params) => Boolean(params.content_preview || params.content_sha256);
  if (started(sent) && typeof read.content !== 'string' && !started(read)) return null;
  if (!onOneLine(read.content ?? read.content_preview).startsWith(onOneLine(sent.content_preview))) return null;
  const rows = counted(sent, read, 'rows', 'row_count');
  const [before, after] = [listOf(sent.projects), listOf(read.projects)];
  if (!rows || after.length < before.length) return null;
  if (before.length === 0) return rows;
  const projects = after.map((project, index) => {
    const known = before[index];
    if (!isRecord(known)) return project;
    const { tasks: _tasks, task_count: _count, ...own } = known;
    return isRecord(project) && holds(own, project) ? counted(known, project, 'tasks', 'task_count') : null;
  });
  return projects.includes(null) ? null : { ...rows, projects };
}

/** What a read that finds the action decided already says of it, as after a press that came second. It stays in `group`, when one is given. */
export function decidedMeanwhile(scope: string | null, group: string | undefined, action: AgentAction, now: ActionNow): ApprovalAnswer {
  const answer = { ...answerOf(now), ...noted(now) };
  if (group !== undefined) keep(scope, group, action, answer);
  return answer;
}

const isAppRun = (action: Pick<AgentAction, 'action' | 'source'>) => action.action === 'app_run_invoke' || action.source === 'app_run';

/** What the read says, in the shape of an answer to a press. */
function answerOf(now: ActionNow): ApprovalAnswer {
  const shown = getAgentActionDisplayStatus(now);
  const unfinished = shown === 'approved' && !isAppRun(now) && !now.executed_at && now.result == null;
  return {
    status: now.undone_at ?? now.receipt?.undone_at ? 'undone' : unfinished ? 'executing' : shown,
    ...(now.result == null ? {} : { result: now.result }),
    ...(now.error ? { error: now.error } : {}),
    ...(now.receipt ? { receipt: now.receipt } : {}),
    ...(now.target === undefined ? {} : { target: now.target }),
  };
}

// ── "We could not read the answer. Checking…" ──

const checking = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => { for (const tell of watchers) tell(); };
export const isCheckingApproval = (id: string): boolean => checking.has(id);
export function watchApprovals(tell: () => void): () => void {
  watchers.add(tell);
  follow();
  return () => { watchers.delete(tell); };
}

async function check(id: string): Promise<ActionNow | 'gone' | null> {
  checking.add(id);
  changed();
  try {
    return await readActionNow(id);
  } finally {
    checking.delete(id);
    changed();
  }
}

// ── What stays on screen ──

export type KeptAction = { group: string; action: AgentAction };
/** Enough for a day of approvals in one tab. */
const KEPT = 50;
const NONE: readonly KeptAction[] = [];
// Beside the components, so opening a task and coming back finds them, and
// tied to who is signed in where, so nobody else reads them in this tab.
let kept: { scope: string | null; entries: readonly KeptAction[] } = { scope: null, entries: NONE };
export const keptActions = (): readonly KeptAction[] => {
  const scope = getActiveSessionCacheScope();
  return scope !== null && kept.scope === scope ? kept.entries : NONE;
};

/** Keeps the action as this answer leaves it, for the person who pressed: nothing for anyone else, or for nobody. */
function keep(scope: string | null, group: string, action: AgentAction, answer: ApprovalAnswer, replaces = false): void {
  if (scope === null || scope !== getActiveSessionCacheScope()) return;
  const settled = settledApprovalSnapshot(action, answer, replaces);
  if (!settled) return;
  kept = { scope, entries: [...keptActions().filter((entry) => entry.action.id !== action.id), { group, action: { ...settled, decided_here: true } }].slice(-KEPT) };
  changed();
  follow();
}

/** Still to be settled: it runs, or nobody could read how it ended. */
function isOpen(action: AgentAction): boolean {
  if (action.status === 'executing' || action.status === 'unknown') return true;
  if (action.status !== 'approved' || !isAppRun(action)) return false;
  // Approving only lets the run go: it stays 'pending_approval' until a worker takes it.
  return ['pending_approval', 'pending', 'running', 'waiting_external'].includes(getAppRunReference(action.params ?? {}, action.result)?.runState ?? '');
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** One timer for all of them, and only while one is on a screen. */
function follow(): void {
  if (timer !== null || watchers.size === 0 || !keptActions().some((entry) => isOpen(entry.action))) return;
  timer = setTimeout(() => {
    timer = null;
    if (watchers.size === 0) return;
    void Promise.all(keptActions().filter((entry) => isOpen(entry.action)).map((entry) => settle(entry.action.id))).finally(follow);
  }, RUNNING_ACTION_READ_MS);
}

/** Puts a read of the action in the place of what was kept of it. One that waits again belongs to its list. */
function settleWith(scope: string | null, id: string, now: ActionNow | 'gone' | null): void {
  if (now === null || scope === null || scope !== getActiveSessionCacheScope()) return;
  const entry = keptActions().find((one) => one.action.id === id);
  if (!entry) return;
  if (now === 'gone' || now.approval_status === 'pending') {
    kept = { scope, entries: keptActions().filter((one) => one !== entry) };
    changed();
    return;
  }
  const note = entry.action.decision_note;
  keep(scope, entry.group, entry.action, { ...answerOf(now), ...(note ? { decision_note: note } : {}) }, true);
}

async function settle(id: string): Promise<void> {
  const scope = getActiveSessionCacheScope();
  settleWith(scope, id, await readActionNow(id));
}

/**
 * A suggested edit of which some changes were accepted on its card. That goes
 * through the document and not through `decideApproval`, and stays in `group`
 * like any other decision; its receipt is read from the action. `scope` is who
 * was signed in when it was pressed.
 */
export function keepAcceptedInPart(scope: string | null, group: string, action: AgentAction): void {
  keep(scope, group, action, { status: 'approved', result: { status: 'partially_accepted' } });
  if (keptActions().some((entry) => entry.action.id === action.id)) void settle(action.id);
}

/** "Check again", for an action whose answer could not be read. */
export async function checkApproval(id: string): Promise<ApprovalAnswer> {
  const scope = getActiveSessionCacheScope();
  const now = await check(id);
  if (scope !== getActiveSessionCacheScope()) throw new Error('Someone else is signed in now.');
  settleWith(scope, id, now);
  if (now === 'gone') throw new Error('This is no longer here.');
  return now === null ? { status: 'unknown' } : answerOf(now);
}

// ── The decision ──

const BUSY_MIN_WAIT_MS = 1_000;
const BUSY_MAX_WAIT_MS = 10_000;
const BUSY_JITTER_MS = 500;

/** Wait before retrying a 503 APPROVAL_BUSY response: Retry-After clamped to 1–10 s plus a small random spread. */
function approvalBusyWaitMs(retryAfter: string | null): number {
  const seconds = retryAfter !== null && /^\s*\d+(?:\.\d+)?\s*$/.test(retryAfter) ? Number(retryAfter) : 1;
  const base = Math.min(BUSY_MAX_WAIT_MS, Math.max(BUSY_MIN_WAIT_MS, Math.round(seconds * 1_000)));
  return base + Math.floor(Math.random() * BUSY_JITTER_MS);
}

/**
 * Sends one approval decision request. On exactly 503 with code APPROVAL_BUSY
 * (nothing was claimed or run), waits Retry-After (1–10 s plus a small random
 * spread) and sends the same request once more unless the signed-in session
 * changed meanwhile. Any other status, unreadable body, or network fault is
 * returned without retrying.
 */
export async function postApprovalDecision(
  id: string,
  decision: ApprovalDecision,
  payload?: Record<string, unknown>,
): Promise<{ response: Response | null; body: unknown; error?: unknown; scope: string | null; sessionChanged: boolean }> {
  const scope = getActiveSessionCacheScope();
  // Another tab may have signed somebody else in, and this one not have heard of it yet.
  const account = storedAccount();
  const url = `${path(id)}/${decision}`;
  const send = async () => {
    try {
      const response = payload === undefined ? await api.post(url) : await api.post(url, payload);
      const body: unknown = await response.json().catch(() => null);
      return { response, body };
    } catch (error) {
      return { response: null, body: null, error };
    }
  };

  let attempt = await send();
  if (scope !== getActiveSessionCacheScope()) {
    return { ...attempt, scope, sessionChanged: true };
  }
  if (attempt.response?.status === 503 && isRecord(attempt.body) && attempt.body.code === 'APPROVAL_BUSY') {
    const waitMs = approvalBusyWaitMs(attempt.response.headers.get('Retry-After'));
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    if (scope !== getActiveSessionCacheScope() || account !== storedAccount()) {
      return { ...attempt, scope, sessionChanged: true };
    }
    attempt = await send();
    if (scope !== getActiveSessionCacheScope()) {
      return { ...attempt, scope, sessionChanged: true };
    }
  }
  return { ...attempt, scope, sessionChanged: false };
}

/**
 * Sends the decision and answers with what came of it. Throws what the server
 * said when it refused. `group` is where the card is shown (an Inbox lane, a
 * message id), where what came of it stays.
 */
export async function decideApproval(group: string, action: AgentAction, decision: ApprovalDecision, taskChangeMark?: string): Promise<ApprovalAnswer> {
  // A request that broke off may have arrived all the same.
  const payload = decision === 'approve' && taskChangeMark ? { task_change_mark: taskChangeMark } : {};
  const { response, body: said, scope, sessionChanged } = await postApprovalDecision(action.id, decision, payload);
  const samePerson = () => { if (scope !== getActiveSessionCacheScope()) throw new Error('Someone else is signed in now.'); };
  if (sessionChanged) throw new Error('Someone else is signed in now.');
  samePerson();
  const body: ApprovalAnswer | null = isRecord(said) ? said : null;

  const reread = async (): Promise<ActionNow | 'gone' | null> => {
    const now = await check(action.id);
    samePerson();
    return now;
  };
  /** Decided, and as far as anyone can tell by this press: then there is nothing to add. */
  const cameThrough = (now: ActionNow): ApprovalAnswer => ({
    ...answerOf(now),
    ...(now.approval_status === (decision === 'approve' ? 'approved' : 'rejected') && now.decided_by_viewer !== false ? {} : noted(now)),
  });
  const finish = (answer: ApprovalAnswer): ApprovalAnswer => { keep(scope, group, action, answer); return answer; };

  if (response && !response.ok && typeof body?.error === 'string') {
    if (body.code === 'TASK_CHANGED' && typeof body.task_change_mark === 'string') {
      throw new TaskChangedError(body.error, action.id, body.task_change_mark);
    }
    const broke = response.status >= 500 && !(response.status === 503 && body.code === 'APPROVAL_BUSY');
    const now = broke || NO_LONGER_WAITING.includes(body.code) || response.status === 404 ? await reread() : null;
    if (now === null || now === 'gone' || now.approval_status === 'pending') throw new Error(body.error);
    return finish(broke ? cameThrough(now) : { ...answerOf(now), ...noted(now) });
  }

  const readable = response?.ok === true && body !== null
    && (typeof body.status === 'string' || typeof body.approval_status === 'string' || typeof body.success === 'boolean');
  if (!readable) {
    const now = await reread();
    if (now === 'gone') throw new Error('This is no longer here.');
    if (now === null) return finish({ status: 'unknown' });
    if (now.approval_status === 'pending') {
      if (decision === 'reject') throw new Error('This was not dismissed. Try again.');
      return { status: 'pending', retryable: true };
    }
    return finish(cameThrough(now));
  }

  // What ran on the spot answers `success` and its result, and no status (routes/agent.ts ownedApprovalResponse).
  const status = body.status ?? body.approval_status ?? (body.success === false ? 'failed' : decision === 'approve' ? 'approved' : 'rejected');
  const opposite = decision === 'approve' ? status === 'rejected' : ['approved', 'failed', 'executing'].includes(String(status));
  if (opposite || (status !== 'executing' && typeof body.message === 'string' && /^(?:already|Someone else has already|This request (?:is|was) already)\b/.test(body.message))) {
    const now = await reread();
    return finish(now === null || now === 'gone' || now.approval_status === 'pending'
      ? { status: 'unknown', decision_note: DECIDED }
      : { ...answerOf(now), ...noted(now) });
  }
  // Two answers read the same whoever was first: an approval that failed, and a dismissal that says only `rejected`
  // where this press says `success` (routes/agent.ts). The action says whose it was; what was answered stands.
  if (status === 'failed' || (decision === 'reject' && typeof body.success !== 'boolean')) {
    const now = await readActionNow(action.id);
    samePerson();
    if (now && now !== 'gone' && now.decided_by_viewer === false && now.approval_status !== 'pending') return finish({ ...body, status: String(status), ...noted(now) });
  }
  return finish({ ...body, status: String(status) });
}

/** Who decided it, when that was not this press. Nobody decided one that expired. */
const noted = (now: ActionNow): { decision_note?: string } => now.approval_status === 'expired' ? {}
  : { decision_note: now.decided_by_viewer === true ? OWN_DECISION : now.decided_by_viewer === false ? OTHERS_DECISION : DECIDED };

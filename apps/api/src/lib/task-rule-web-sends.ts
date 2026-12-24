/**
 * "Send to a web address": the step of a task rule that posts one message to
 * an https address an owner or admin gave (workflow_rule_settings.web_url).
 *
 * A run of the rule queues the message with its other steps; the worker sends
 * it (workers/handlers/task-rule-web-send.ts) on a queue of its own, so a slow
 * address never holds up anything else. The message is built when it is sent,
 * from the task as it then is: nothing of the task is kept here, and nothing
 * of the answer but its status.
 *
 * A message goes out only for a task that whoever saved the rule last may open
 * at that moment, and only while they are an owner or admin. A test holds only
 * made-up values, so it goes out for whoever asks for it.
 */
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, sql, type SQLWrapper } from 'drizzle-orm';
import { orgMembers, projects, taskAssignees, tasks, users, workflowRules } from '@deft/db/schema';
import { workflowRuleSettings, workflowWebSends } from '@deft/db/task-rules';
import { db } from './db.js';
import { writableTaskCondition } from './deleted-project.js';
import { decrypt, encrypt } from './encryption.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { isAllowedPublicHttpsAddress, postPublicHttps, PublicFetchError } from './public-http-fetch.js';
import { appPublicUrl } from './public-url.js';
import { enqueue, QUEUE_NAMES, RetryLaterJobError } from './queues.js';
import type { TaskRuleEvent } from './task-rules.js';
import { visibleTaskCondition } from './task-visibility.js';
import { WorkspaceLimitError } from './workspace-limits.js';

export const WEB_SEND_STEP = 'send_to_address';
export const WEB_SEND_JOB = 'task-rule-web-send';
export const WEB_SEND_TIMEOUT_MS = 10_000;
/** How long after each try without an answer, a 429 or a 5xx the next one comes: five tries in about an hour. */
export const WEB_SEND_RETRY_MS = [1, 5, 15, 40].map((minutes) => minutes * 60_000);
export const WEB_SEND_TRIES = WEB_SEND_RETRY_MS.length + 1;
/** Failed messages in a row after which the step pauses. */
export const WEB_SEND_PAUSE_AFTER = 20;
export const WEB_SENDS_SHOWN = 20;
/** Finished messages kept for each rule. */
const WEB_SENDS_KEPT = 50;
/** A message that waited this long for the workspace's limit on outside requests is given up. */
const LIMIT_WAIT_MS = 2 * 60 * 60_000;
const MAX_ADDRESS_LENGTH = 2_000;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Send = typeof workflowWebSends.$inferSelect;
/** Why a message did not arrive. An answer that refuses it has only its status. */
export type WebSendReason = 'no_answer' | 'limit' | 'paused' | 'rule_off' | 'address_removed' | 'saver' | 'task_unavailable';

export function newWebSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}
export const sealWebSecret = encrypt;

/** The address as it is stored, or null when it can't be one. */
export async function checkedWebAddress(address: string): Promise<string | null> {
  const trimmed = address.trim();
  if (trimmed.length > MAX_ADDRESS_LENGTH || !/^https:\/\//i.test(trimmed) || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  url.hash = '';
  return await isAllowedPublicHttpsAddress(url.href) ? url.href : null;
}

/** `sha256=<hex>` over `<time>.<body>`, as sent in x-deft-webhook-signature. */
export function signWebMessage(secret: string, time: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${time}.${body}`).digest('hex')}`;
}

/** Queues the message of one rule for one change, in the transaction of the rule's run. False when there is already one. */
export async function queueWebSend(tx: Transaction, rule: { id: string; org_id: string }, taskId: string | null, event: TaskRuleEvent | { id: string; kind: 'test'; at: string; status: null }): Promise<Send | null> {
  const [send] = await tx.insert(workflowWebSends).values({
    org_id: rule.org_id, rule_id: rule.id, task_id: taskId, event_id: event.id, kind: event.kind, event_at: new Date(event.at), task_status: event.status,
  }).onConflictDoNothing().returning();
  if (!send) return null;
  await enqueue(QUEUE_NAMES.WEB_SENDS, WEB_SEND_JOB, { send_id: send.id, org_id: rule.org_id }, { maxAttempts: 10, executor: tx });
  return send;
}

/** Whether this person is an owner or admin now, as a condition. */
export const managesRulesSql = (orgId: string | SQLWrapper, userId: string | SQLWrapper) => sql<boolean>`EXISTS (SELECT 1 FROM ${orgMembers}
  WHERE ${orgMembers.org_id} = ${orgId} AND ${orgMembers.user_id} = ${userId} AND ${orgMembers.is_active} AND ${orgMembers.role} IN ('owner', 'admin'))`;

/** Whether this person is an owner or admin now. */
export async function stillManagesRules(orgId: string, userId: string, executor: Pick<typeof db, 'execute'> = db): Promise<boolean> {
  const { rows: [row] } = await executor.execute<{ ok: boolean }>(sql`SELECT ${managesRulesSql(orgId, userId)} AS ok`);
  return row?.ok === true;
}

type Message = {
  id: string; kind: string; time: string;
  task: { key: string; title: string; status: string; priority: string; due_date: string | null; assignees: string[]; project: string; url: string };
};

export const testMessage = (id: string, time: string): Message => ({
  id, kind: 'test', time,
  task: {
    key: 'EXAMPLE-1', title: 'An example task', status: 'done', priority: 'p2', due_date: null, assignees: ['An example person'], project: 'An example project',
    url: `${appPublicUrl()}/tasks?task=EXAMPLE-1`,
  },
});

/** What is said of the task: null when `readerId` may not open it. No description, comments, files or addresses of people. */
async function messageFor(send: Send, readerId: string): Promise<Message | null> {
  const [found] = await db.select({
    number: tasks.number, title: tasks.title, status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
    assignee_id: tasks.assignee_id, prefix: projects.prefix, project: projects.name,
  }).from(tasks).innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .where(and(eq(tasks.id, send.task_id!), eq(tasks.org_id, send.org_id), writableTaskCondition(), visibleTaskCondition(readerId))).limit(1);
  if (!found) return null;
  const others = await db.select({ user_id: taskAssignees.user_id }).from(taskAssignees).where(eq(taskAssignees.task_id, send.task_id!)).orderBy(asc(taskAssignees.created_at));
  const ids = [...new Set([found.assignee_id, ...others.map((row) => row.user_id)].filter((id): id is string => id !== null))];
  const names = ids.length === 0 ? [] : await db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, send.org_id))).where(inArray(users.id, ids));
  const key = `${found.prefix}-${found.number}`;
  return {
    id: send.event_id, kind: send.kind, time: send.event_at.toISOString(),
    task: {
      key, title: found.title, status: send.task_status ?? found.status, priority: found.priority,
      due_date: found.due_date?.toISOString().slice(0, 10) ?? null,
      assignees: ids.flatMap((id) => names.find((one) => one.id === id)?.name ?? []),
      project: found.project, url: `${appPublicUrl()}/tasks?task=${encodeURIComponent(key)}`,
    },
  };
}

/** One delivery of the queue: at most one try. Throws RetryLaterJobError when another try comes. */
export async function deliverWebSend(orgId: string, sendId: string): Promise<void> {
  const [send] = await db.select().from(workflowWebSends).where(and(eq(workflowWebSends.id, sendId), eq(workflowWebSends.org_id, orgId))).limit(1);
  if (!send || send.status !== 'waiting') return;
  const [rule] = await db.select({
    name: workflowRules.name, is_active: workflowRules.is_active, saved_by: workflowRuleSettings.saved_by, url: workflowRuleSettings.web_url,
    secret: workflowRuleSettings.web_secret_encrypted, paused_at: workflowRuleSettings.web_paused_at,
  }).from(workflowRules).innerJoin(workflowRuleSettings, and(eq(workflowRuleSettings.rule_id, workflowRules.id), eq(workflowRuleSettings.org_id, workflowRules.org_id)))
    .where(and(eq(workflowRules.id, send.rule_id), eq(workflowRules.org_id, orgId))).limit(1);
  const test = send.kind === 'test';

  if (!rule?.url || !rule.secret) return finish(send, { status: 'stopped', reason: 'address_removed' });
  if (!test && !await stillManagesRules(orgId, rule.saved_by)) {
    await pauseForSaver(orgId, send.rule_id, rule.saved_by);
    return finish(send, { status: 'stopped', reason: 'saver' });
  }
  if (!test && !rule.is_active) return finish(send, { status: 'stopped', reason: 'rule_off' });
  if (!test && rule.paused_at) return finish(send, { status: 'stopped', reason: 'paused' });
  const message = test ? testMessage(send.event_id, send.event_at.toISOString()) : await messageFor(send, rule.saved_by);
  if (!message) return finish(send, { status: 'stopped', reason: 'task_unavailable' });

  // Counted before it goes out: a worker that stops in between has used the try.
  const [tried] = await db.update(workflowWebSends).set({ attempts: sql`${workflowWebSends.attempts} + 1` })
    .where(and(eq(workflowWebSends.id, send.id), eq(workflowWebSends.org_id, orgId), eq(workflowWebSends.status, 'waiting'), sql`${workflowWebSends.attempts} < ${WEB_SEND_TRIES}`))
    .returning({ attempts: workflowWebSends.attempts });
  if (!tried) return finish(send, { status: 'failed', reason: 'no_answer' });

  let answer: number | null = null;
  try {
    const body = JSON.stringify(message);
    const time = String(Math.floor(Date.now() / 1000));
    answer = await postPublicHttps(rule.url, {
      body, timeoutMs: WEB_SEND_TIMEOUT_MS, userAgent: 'Deft-Webhook/1.0',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-deft-webhook-id': message.id,
        'x-deft-webhook-timestamp': time,
        'x-deft-webhook-signature': signWebMessage(decrypt(rule.secret), time, body),
      },
    });
  } catch (error) {
    if (error instanceof WorkspaceLimitError) {
      // Nothing went out, so it was no try.
      await db.update(workflowWebSends).set({ attempts: sql`${workflowWebSends.attempts} - 1` })
        .where(and(eq(workflowWebSends.id, send.id), eq(workflowWebSends.org_id, orgId), eq(workflowWebSends.status, 'waiting')));
      if (Date.now() - send.created_at.getTime() > LIMIT_WAIT_MS) return finish(send, { status: 'stopped', reason: 'limit' });
      throw new RetryLaterJobError('the workspace is at its limit of outside requests', (error.retryAfterSeconds ?? 60) * 1000);
    }
    if (!(error instanceof PublicFetchError)) throw error;
  }
  if (answer !== null && answer >= 200 && answer < 300) return finish(send, { status: 'sent', response_status: answer });
  const again = answer === null || answer === 429 || answer >= 500;
  const outcome = { response_status: answer, reason: answer === null ? 'no_answer' as const : null };
  const wait = WEB_SEND_RETRY_MS[tried.attempts - 1];
  // A test is tried once: the person is waiting for its answer.
  if (!again || test || wait === undefined) return finish(send, { status: 'failed', ...outcome });
  await db.update(workflowWebSends).set(outcome)
    .where(and(eq(workflowWebSends.id, send.id), eq(workflowWebSends.org_id, orgId), eq(workflowWebSends.status, 'waiting')));
  throw new RetryLaterJobError('the web address did not take the message', wait);
}

/** Ends a message once, and counts it for the step: twenty that failed in a row pause it. */
async function finish(send: Send, outcome: { status: 'sent' | 'failed' | 'stopped'; response_status?: number | null; reason?: WebSendReason | null }): Promise<void> {
  await db.transaction(async (tx) => {
    // The rule first: deleting it holds it, and then what belongs to it.
    await tx.select({ id: workflowRules.id }).from(workflowRules).where(and(eq(workflowRules.id, send.rule_id), eq(workflowRules.org_id, send.org_id))).for('key share');
    const [ended] = await tx.update(workflowWebSends)
      .set({ status: outcome.status, response_status: outcome.response_status ?? null, reason: outcome.reason ?? null, finished_at: new Date() })
      .where(and(eq(workflowWebSends.id, send.id), eq(workflowWebSends.org_id, send.org_id), eq(workflowWebSends.status, 'waiting')))
      .returning({ id: workflowWebSends.id });
    if (!ended) return;
    const settings = and(eq(workflowRuleSettings.rule_id, send.rule_id), eq(workflowRuleSettings.org_id, send.org_id));
    if (send.kind !== 'test' && outcome.status === 'sent') {
      await tx.update(workflowRuleSettings).set({ web_failures: 0 }).where(settings);
    } else if (send.kind !== 'test' && outcome.status === 'failed') {
      const [counted] = await tx.update(workflowRuleSettings).set({ web_failures: sql`${workflowRuleSettings.web_failures} + 1` }).where(settings).returning();
      if (counted && counted.web_failures >= WEB_SEND_PAUSE_AFTER && !counted.web_paused_at && counted.web_url) {
        await tx.update(workflowRuleSettings).set({ web_paused_at: new Date(), web_pause_reason: 'failures' }).where(settings);
        await tellSaver(tx, counted);
      }
    }
    await tx.delete(workflowWebSends).where(and(eq(workflowWebSends.rule_id, send.rule_id), eq(workflowWebSends.org_id, send.org_id), isNotNull(workflowWebSends.finished_at),
      sql`${workflowWebSends.id} NOT IN (SELECT kept.id FROM workflow_web_sends kept WHERE kept.rule_id = ${send.rule_id} AND kept.org_id = ${send.org_id} ORDER BY kept.created_at DESC, kept.id DESC LIMIT ${WEB_SENDS_KEPT})`));
  });
}

async function tellSaver(tx: Transaction, settings: typeof workflowRuleSettings.$inferSelect): Promise<void> {
  const [rule] = await tx.select({ name: workflowRules.name }).from(workflowRules)
    .where(and(eq(workflowRules.id, settings.rule_id), eq(workflowRules.org_id, settings.org_id))).limit(1);
  const notice = await createNotificationIfAllowed({
    org_id: settings.org_id, user_id: settings.saved_by, type: 'system',
    title: `“${rule?.name ?? 'A task rule'}” stopped sending`,
    body: `${WEB_SEND_PAUSE_AFTER} messages in a row did not reach ${new URL(settings.web_url!).host}. The rule’s other actions still run. Turn sending back on in Task rules.`,
    link: '/settings/workflows',
    metadata: { workflow_id: settings.rule_id },
  }, { channel: null }, tx);
  if (notice) {
    await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'notification-attention-sync', {
      orgId: settings.org_id, notificationIds: [notice.id], enqueuedAt: new Date().toISOString(),
    }, { maxAttempts: 5, executor: tx });
  }
}

/** Stops the step of a rule whose last saver is no longer an owner or admin, until one saves it again. */
export async function pauseForSaver(orgId: string, ruleId: string, savedBy: string, executor: Pick<typeof db, 'update'> = db): Promise<void> {
  await executor.update(workflowRuleSettings).set({ web_paused_at: new Date(), web_pause_reason: 'saver' })
    .where(and(eq(workflowRuleSettings.rule_id, ruleId), eq(workflowRuleSettings.org_id, orgId), eq(workflowRuleSettings.saved_by, savedBy),
      isNotNull(workflowRuleSettings.web_url), sql`${workflowRuleSettings.web_paused_at} IS NULL`));
}

/** The rule's newest messages. The task of one is named only to who may open it. */
export async function listWebSends(orgId: string, ruleId: string, viewerId: string) {
  const rows = await db.select({ send: workflowWebSends, number: tasks.number, title: tasks.title, prefix: projects.prefix,
    may_open: sql<boolean>`coalesce(${visibleTaskCondition(viewerId)}, false)` })
    .from(workflowWebSends)
    .leftJoin(tasks, and(eq(tasks.id, workflowWebSends.task_id), eq(tasks.org_id, workflowWebSends.org_id), eq(tasks.is_deleted, false)))
    .leftJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id), eq(projects.is_deleted, false)))
    .where(and(eq(workflowWebSends.rule_id, ruleId), eq(workflowWebSends.org_id, orgId)))
    .orderBy(desc(workflowWebSends.created_at), desc(workflowWebSends.id))
    .limit(WEB_SENDS_SHOWN);
  return rows.map(({ send, number, title, prefix, may_open }) => ({
    id: send.id, event_id: send.event_id, kind: send.kind, time: send.event_at, status: send.status, attempts: send.attempts,
    response_status: send.response_status, reason: send.reason, finished_at: send.finished_at,
    task: prefix !== null && may_open ? { key: `${prefix}-${number}`, title } : null,
  }));
}

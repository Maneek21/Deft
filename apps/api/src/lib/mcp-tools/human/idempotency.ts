import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../db.js';
import { oauthAuditEvents } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../types.js';
import { peopleViewer } from '../../people-visibility.js';
import { type HumanToolContext } from './shared.js';

function normalizeIdempotencyKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key) return null;
  return key.slice(0, 160);
}

/**
 * A replayed result was computed for the view the caller had then, which may
 * have been wider than a guest's view now (a person they no longer share a
 * space with, a role changed during the call). A guest is therefore told only
 * that the request was already completed, never the stored result; the
 * request is not run again either way (lib/people-visibility.ts).
 */
async function replayForViewer(result: ToolResult, ctx: HumanToolContext): Promise<ToolResult> {
  if (!(await peopleViewer(ctx.org_id, ctx.user_id)).guest) return result;
  return textResult({
    status: 'already_completed',
    replayed: true,
    message: 'This request was already completed. Read the current state with the matching read tool.',
  });
}

export function isAlreadyCompletedReceipt(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object'
    && (payload as Record<string, unknown>).status === 'already_completed'
    && (payload as Record<string, unknown>).replayed === true);
}

function storedToolResult(value: unknown): ToolResult | null {
  if (!value || typeof value !== 'object') return null;
  const maybe = value as Partial<ToolResult>;
  if (!Array.isArray(maybe.content)) return null;
  if (!maybe.content.every((item) => item && item.type === 'text' && typeof item.text === 'string')) return null;
  return { content: maybe.content, isError: maybe.isError };
}

function normalizedText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined && key !== 'idempotency_key')
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`;
}

function fallbackDedupeInput(toolName: string, args: Record<string, unknown>): Record<string, unknown> | null {
  switch (toolName) {
    case 'task_create':
      return {
        title: normalizedText(args.title),
        project_id: args.project_id ?? null,
        project_name: normalizedText(args.project_name),
        project_identifier: normalizedText(args.project_identifier),
        assignee_id: args.assignee_id ?? null,
        assignee_name: normalizedText(args.assignee_name),
        assignee_email: normalizedText(args.assignee_email),
        priority: args.priority ?? null,
        due_date: args.due_date ?? null,
        start_date: args.start_date ?? null,
        estimation: normalizedText(args.estimation),
        source_message_id: args.source_message_id ?? null,
      };
    case 'wiki_upsert':
      return {
        title: normalizedText(args.title),
        slug: normalizedText(args.slug),
        content: normalizedText(args.content ?? args.body),
        scope: args.scope ?? null,
        space_id: args.space_id ?? null,
        space_name: normalizedText(args.space_name),
      };
    case 'task_update':
      return { task_id: args.task_id ?? null, patch: args.patch ?? null };
    case 'task_bulk_update':
      return { task_ids: args.task_ids ?? null, updates: args.updates ?? null };
    case 'task_transition':
      return { task_id: args.task_id ?? null, status: args.status ?? null };
    case 'comment_on_task':
      return { task_id: args.task_id ?? null, content: normalizedText(args.content) };
    case 'message_post':
      return { space_id: args.space_id ?? null, parent_id: args.parent_id ?? null, content: normalizedText(args.content) };
    case 'send_message':
      return { target: args.target ?? null, space_id: args.space_id ?? null, space_name: normalizedText(args.space_name), thread_id: args.thread_id ?? null, user_id: args.user_id ?? null, email: normalizedText(args.email), person_name: normalizedText(args.person_name), content: normalizedText(args.content) };
    case 'note_create':
      return { title: normalizedText(args.title), content: normalizedText(args.content), visibility: args.visibility ?? 'private', visibility_space_id: args.visibility_space_id ?? null };
    case 'note_update':
      // M8 consult O-F2: a content change carries its own request identity (the note's state as the call
      // starts, with the content: editNoteContentAsPerson), so it isn't answered from its arguments alone:
      // A, B, then A again within two minutes would otherwise replay the first answer and write nothing.
      if (typeof args.content === 'string') return null;
      return { note_id: args.note_id ?? null, fields: args };
    case 'note_archive':
      return { note_id: args.note_id ?? null };
    case 'calendar_event_create':
      return { title: normalizedText(args.title), start: args.start ?? null, end: args.end ?? null, all_day: args.all_day ?? false };
    case 'calendar_event_update':
      return { event_id: args.event_id ?? null, fields: args };
    case 'calendar_event_cancel':
      // Two dates of one repeating event are two requests.
      return { event_id: args.event_id ?? null, ...(args.date === undefined ? {} : { date: args.date }), ...(args.all_dates === undefined ? {} : { all_dates: args.all_dates }) };
    case 'inbox_mark_read':
      return { notification_id: args.notification_id ?? null };
    case 'inbox_mark_all_read':
      return { all: true };
    case 'attention_acknowledge':
    case 'attention_resolve':
      return { attention_id: args.attention_id ?? null, resolution: normalizedText(args.resolution) };
    case 'attention_snooze':
      return { attention_id: args.attention_id ?? null, until: args.until ?? null };
    case 'approval_approve':
    case 'approval_reject':
      return { action_id: args.action_id ?? null, reason: normalizedText(args.reason) };
    case 'project_create':
      return { name: normalizedText(args.name), prefix: normalizedText(args.prefix) };
    case 'project_update':
      return { project_id: args.project_id ?? null, fields: args };
    case 'project_archive':
      return { project_id: args.project_id ?? null, archived: args.archived ?? true };
    case 'task_saved_view_create':
      return { name: normalizedText(args.name), project_id: args.project_id ?? null, config: args.config ?? null, is_shared: args.is_shared ?? false };
    case 'agent_employee_update_state':
      // Repeating a state change is safe. Pause after resume must run again
      // unless the caller explicitly identifies a retry with a key.
      return null;
    default:
      return null;
  }
}

function fallbackDedupeSignature(toolName: string, args: Record<string, unknown>): string | null {
  const input = fallbackDedupeInput(toolName, args);
  if (!input) return null;
  return createHash('sha256').update(`${toolName}:${stableJson(input)}`).digest('hex');
}

class ReservationLost extends Error {
  constructor(readonly completed: ToolResult | null) {
    super('Idempotency reservation superseded');
  }
}

export async function withIdempotency(
  toolName: string,
  args: { idempotency_key?: unknown } & Record<string, unknown>,
  ctx: HumanToolContext,
  execute: (saveReceipt: (tx: DbTransaction, result: ToolResult) => Promise<void>) => Promise<ToolResult>,
  options: {
    bind?: string;
    store?: (result: ToolResult) => Promise<boolean>;
    /** What is kept for replay, when not the answer itself (rule C4: no document text). */
    storedAs?: (result: ToolResult) => ToolResult;
    /** How a stored answer is replayed, when not as it was kept (a fresh read with the caller's access now). */
    replay?: (stored: ToolResult) => Promise<ToolResult>;
  } = {},
): Promise<ToolResult> {
  // A bound result answers only a call for the same target (`bind`); `store`
  // keeps an unsettled answer from being stored for replay.
  const bind = options.bind ?? null;
  const idempotencyKey = normalizeIdempotencyKey(args.idempotency_key);
  const fallbackSignature = idempotencyKey ? null : fallbackDedupeSignature(toolName, args);

  const clientId = ctx.client_id ?? `personal-token:${ctx.token_id ?? 'unknown'}`;
  if (!idempotencyKey && !fallbackSignature) return execute(async () => {});

  const principal = { org_id: ctx.org_id, user_id: ctx.user_id, client_id: clientId };
  const metadata = {
    tool_name: toolName,
    idempotency_key: idempotencyKey,
    fallback_signature: fallbackSignature,
    fallback_window_seconds: fallbackSignature ? 120 : null,
    grant_id: ctx.grant_id ?? null,
    principal_kind: ctx.principal_kind ?? 'human',
    ...(bind === null ? {} : { bind }),
  };
  const lockKey = JSON.stringify([ctx.org_id, ctx.user_id, clientId, toolName, bind, idempotencyKey, fallbackSignature]);
  const token = randomUUID();
  const deadline = Date.now() + 5_000;
  const audit = oauthAuditEvents;
  // A message transaction may have begun minutes ago. Use wall time both
  // here and at commit, and retire stale tokens when replacing a reservation.
  const recent = sql`${audit.created_at} >= clock_timestamp() - interval '2 minutes'`;
  const sameRequest = and(
    eq(audit.org_id, ctx.org_id), eq(audit.user_id, ctx.user_id), eq(audit.client_id, clientId),
    sql`${audit.metadata}->>'tool_name' = ${toolName}`,
    sql`${audit.metadata}->>'bind' IS NOT DISTINCT FROM ${bind}::text`,
    idempotencyKey
      ? sql`${audit.metadata}->>'idempotency_key' = ${idempotencyKey}`
      : sql`${audit.metadata}->>'fallback_signature' = ${fallbackSignature}`,
  );
  async function lockedRequest(tx: DbTransaction) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const [row] = await tx.select({ id: audit.id, event: audit.event, metadata: audit.metadata, recent })
      .from(audit)
      .where(and(sameRequest, sql`(
        (${audit.event} = 'mcp_idempotency_result' AND ${idempotencyKey ? sql`true` : recent})
        OR ${audit.event} = 'mcp_idempotency_pending'
      )`))
      .orderBy(desc(sql`${audit.event} = 'mcp_idempotency_result'`), desc(audit.created_at))
      .limit(1);
    return row;
  }
  const retry = () => errorResult('in_progress: Request still running. Retry with the same arguments.');
  const replay = async (stored: ToolResult) =>
    replayForViewer(options.replay ? await options.replay(stored) : stored, ctx);
  for (;;) {
    const reservation = await db.transaction(async tx => {
      const existing = await lockedRequest(tx);
      if (existing?.event === 'mcp_idempotency_result') return storedToolResult(existing.metadata.result) ?? 'pending';
      if (existing?.recent) return 'pending';
      if (existing) await tx.delete(audit).where(and(sameRequest, eq(audit.event, 'mcp_idempotency_pending')));
      await tx.insert(audit).values({ ...principal, id: token, event: 'mcp_idempotency_pending', metadata });
      return 'reserved';
    });
    if (reservation === 'reserved') break;
    if (reservation !== 'pending') return replay(reservation);
    if (Date.now() >= deadline) return retry();
    await delay(50 + Math.random() * 75);
  }

  let saved = false;
  const writeReceipt = async (writer: DbTransaction, result: ToolResult) => {
    const existing = await lockedRequest(writer);
    if (existing?.event === 'mcp_idempotency_result') {
      throw new ReservationLost(storedToolResult(existing.metadata.result));
    }
    if (existing?.id !== token) throw new ReservationLost(null);
    await writer.insert(audit).values({
      ...principal, event: 'mcp_idempotency_result', created_at: sql`clock_timestamp()`,
      metadata: { ...metadata, result: options.storedAs ? options.storedAs(result) : result },
    });
    saved = true;
  };
  const save = async (writer: DbTransaction | null, result: ToolResult) => {
    // The settlement check may need a pooled connection of its own.
    if (saved || result.isError || (options.store && !await options.store(result))) return;
    if (writer) await writeReceipt(writer, result);
    else await db.transaction(tx => writeReceipt(tx, result));
  };
  try {
    const result = await execute(save);
    await save(null, result);
    return result;
  } catch (err) {
    if (!(err instanceof ReservationLost)) throw err;
    return err.completed ? replay(err.completed) : retry();
  } finally {
    await db.delete(audit).where(and(
      eq(audit.org_id, ctx.org_id), eq(audit.id, token), eq(audit.event, 'mcp_idempotency_pending'),
    ));
  }
}

import { Hono } from 'hono';
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../lib/db.js';
import { taskBasisValues } from '../lib/task-proposal-basis.js';
import { captureEvidenceAvailableSql } from '../lib/capture-evidence.js';
import { agentActions, agentEmployees, messageObservations, messageObservationStatusEnum, messages, spaces, users, workIntents } from '@deft/db/schema';
import { getApprovalTier } from '../lib/agent-approval.js';
import { ensureDeftyEmployee } from '../lib/ensure-defty-membership.js';
import { contentVisibleActionIds } from '../lib/action-content.js';
import { withAgentsTold } from '../lib/agent-action-people.js';
import { actionSinceWikiReadersSql, canonicalDeftyActionSql, visibleModuleActionSql } from '../lib/module-action-visibility.js';
import { currentEmployeeMessageAuthoritySql, currentEmployeeSpaceAuthoritySql } from '../lib/agent-channel-authority.js';
import { readFrozenTarget, TARGET_KEY } from '../lib/wiki-proposal-target.js';
import { actionNamesWorkIntentSql } from '../lib/work-intents.js';
import { raiseApprovalAttention } from '../lib/speed-inbox-refresh.js';
import {
  WIKI_CREATE_TARGET_UNAVAILABLE_ERROR,
  WIKI_TARGET_UNAVAILABLE_ERROR,
  wikiCreateProposalTarget,
  wikiUpdateProposalTarget,
} from '../lib/mcp-tools/wiki-create.js';
import { isGuestRole } from '../lib/people-visibility-sql.js';

export const workIntentRoutes = new Hono();

const VALID_STATUSES = ['proposed', 'converted', 'dismissed', 'expired', 'failed'] as const;
const observationStatusSchema = z.enum(messageObservationStatusEnum.enumValues);
const VALID_KINDS = [
  'task_candidate',
  'blocker_candidate',
  'decision_candidate',
  'resource_candidate',
  'note_candidate',
  'question_candidate',
] as const;

type AuthedUser = { id: string; org_id: string; role?: string };

/** The ids of the intent's actions whose row the user may read. */
function visibleWorkIntentActionsSql(user: AuthedUser) {
  // Work intents come from Defty capture, and only the server writes that action source,
  // so an action's own work_intent_id claim links it to an intent only when it is a capture action.
  const actionIds = sql`array(
    select ${agentActions.id} from ${agentActions}
    where ${agentActions.org_id} = ${workIntents.org_id}
      and ${agentActions.source} = 'defty_capture'
      and (
        ${agentActions.id} = ${workIntents.converted_action_id}
        or (${workIntents.converted_action_id} is null
          and ${actionNamesWorkIntentSql(workIntents.id)})
      )
      and ${visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id })}
  )`;
  // Nested so a single-table select keeps the table-qualified column names inside the subquery.
  return sql<string[]>`(${actionIds})`;
}

type ProjectedRow = {
  id: string;
  kind: string;
  status: string;
  created_at: Date;
  updated_at: Date;
  visible_actions: string[];
  source_message_id: string | null;
  space_id: string | null;
  source_user_id: string | null;
  source_message_content?: string | null;
  space_name?: string | null;
  source_user_name?: string | null;
};

/**
 * An intent repeats the title and params of its action, so it is told to who
 * is told what the action holds (`contentVisibleActionIds`), and names its
 * agent to who is told of it (`withAgentsTold`).
 */
async function projectWorkIntents<T extends ProjectedRow>(user: AuthedUser, rows: T[]) {
  const told = await contentVisibleActionIds(user, rows.flatMap((row) => row.visible_actions));
  return (await withAgentsTold(user, rows)).map((row) => projectWorkIntent(row, row.visible_actions.some((id) => told.has(id))));
}

function projectWorkIntent<T extends ProjectedRow>(row: T, told: boolean) {
  const { visible_actions, ...intent } = row;
  if (told) return intent;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_message_id: row.source_message_id,
    space_id: row.space_id,
    source_user_id: row.source_user_id,
    source_message_content: row.source_message_content,
    space_name: row.space_name,
    source_user_name: row.source_user_name,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function visibleWorkIntentSourceSql(user: AuthedUser) {
  return sql`${captureEvidenceAvailableSql(sql`${workIntents.metadata}`, workIntents.org_id, workIntents.space_id, user.id)}
  AND ${captureEvidenceAvailableSql(sql`${workIntents.proposed_params}->'metadata'`, workIntents.org_id, workIntents.space_id, user.id)}
  AND (
    ${workIntents.agent_employee_id} is null
    or ${canonicalDeftyActionSql(workIntents.agent_employee_id, workIntents.org_id)}
    or (
      exists (
        select 1 from agent_employees wi_employee
        where wi_employee.id = ${workIntents.agent_employee_id}
          and wi_employee.org_id = ${workIntents.org_id}
          and wi_employee.is_active = true and wi_employee.is_deleted = false
      )
      and (${workIntents.source_message_id} is null or ${currentEmployeeMessageAuthoritySql(workIntents.org_id, workIntents.agent_employee_id, workIntents.source_message_id)})
      and (${workIntents.space_id} is null or ${currentEmployeeSpaceAuthoritySql(workIntents.org_id, workIntents.agent_employee_id, workIntents.space_id)})
    )
  ) and (
    (${workIntents.space_id} IS NULL AND ${workIntents.source_message_id} IS NULL
      and (${workIntents.source_user_id} = ${user.id} or ${user.role === 'owner' || user.role === 'admin'}))
    OR (
      ${workIntents.source_message_id} IS NULL
      AND ${workIntents.space_id} IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM space_members wi_sm
        INNER JOIN spaces wi_s ON wi_s.id = wi_sm.space_id
        WHERE wi_sm.space_id = ${workIntents.space_id}
          AND wi_sm.user_id = ${user.id}
          AND wi_s.org_id = ${user.org_id}
          AND wi_s.is_archived = false
      )
    )
    OR (
      ${workIntents.source_message_id} IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM messages wi_m
        INNER JOIN space_members wi_sm ON wi_sm.space_id = wi_m.space_id
        INNER JOIN spaces wi_s ON wi_s.id = wi_m.space_id
        WHERE wi_m.id = ${workIntents.source_message_id}
          AND wi_m.org_id = ${user.org_id}
          AND wi_m.is_deleted = false
          AND wi_sm.user_id = ${user.id}
          AND wi_s.org_id = ${user.org_id}
          AND wi_s.is_archived = false
          AND (${workIntents.space_id} IS NULL OR wi_m.space_id = ${workIntents.space_id})
      )
    )
  )`;
}

function visibleSourceMessageJoinSql(user: AuthedUser) {
  return and(
    eq(workIntents.source_message_id, messages.id),
    eq(messages.org_id, user.org_id),
    eq(messages.is_deleted, false),
    sql`(${workIntents.space_id} IS NULL OR ${messages.space_id} = ${workIntents.space_id})`,
    sql`EXISTS (
      SELECT 1
      FROM space_members wi_msg_sm
      INNER JOIN spaces wi_msg_s ON wi_msg_s.id = wi_msg_sm.space_id
      WHERE wi_msg_sm.space_id = ${messages.space_id}
        AND wi_msg_sm.user_id = ${user.id}
        AND wi_msg_s.org_id = ${user.org_id}
        AND wi_msg_s.is_archived = false
    )`,
  );
}

function visibleSourceUserJoinSql(user: AuthedUser) {
  return and(
    eq(workIntents.source_user_id, users.id),
    sql`EXISTS (
      SELECT 1
      FROM org_members wi_om
      WHERE wi_om.org_id = ${user.org_id}
        AND wi_om.user_id = ${users.id}
        AND wi_om.is_active = true
    )`,
  );
}

function visibleObservationSourceSql(user: AuthedUser) {
  return sql`EXISTS (
    SELECT 1
    FROM messages obs_m
    INNER JOIN space_members obs_sm ON obs_sm.space_id = obs_m.space_id
    INNER JOIN spaces obs_s ON obs_s.id = obs_m.space_id
    WHERE obs_m.id = ${messageObservations.message_id}
      AND obs_m.org_id = ${user.org_id}
      AND obs_m.is_deleted = false
      AND obs_sm.user_id = ${user.id}
      AND obs_s.org_id = ${user.org_id}
      AND obs_s.is_archived = false
  )`;
}

workIntentRoutes.get('/', async (c) => {
  const user = c.get('user') as AuthedUser;
  const rawLimit = parseInt(c.req.query('limit') ?? '50', 10);
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 50, 1), 100);
  const status = c.req.query('status');
  const kind = c.req.query('kind');
  const spaceId = c.req.query('space_id')?.trim();

  const filters = [eq(workIntents.org_id, user.org_id), visibleWorkIntentSourceSql(user)];
  if (spaceId) {
    filters.push(sql`(
      ${workIntents.space_id} = ${spaceId}
      OR EXISTS (
        SELECT 1
        FROM messages wi_filter_m
        WHERE wi_filter_m.id = ${workIntents.source_message_id}
          AND wi_filter_m.org_id = ${user.org_id}
          AND wi_filter_m.space_id = ${spaceId}
          AND wi_filter_m.is_deleted = false
      )
    )`);
  }
  if (status && (VALID_STATUSES as readonly string[]).includes(status)) {
    filters.push(eq(workIntents.status, status as typeof VALID_STATUSES[number]));
  }
  if (kind && (VALID_KINDS as readonly string[]).includes(kind)) {
    filters.push(eq(workIntents.kind, kind as typeof VALID_KINDS[number]));
  }

  const rows = await db
    .select({
      id: workIntents.id,
      kind: workIntents.kind,
      status: workIntents.status,
      title: workIntents.title,
      summary: workIntents.summary,
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      confidence: workIntents.confidence,
      source_message_id: workIntents.source_message_id,
      source_message_content: messages.content,
      space_id: workIntents.space_id,
      space_name: spaces.name,
      source_user_id: workIntents.source_user_id,
      source_user_name: users.name,
      agent_employee_id: workIntents.agent_employee_id,
      agent_employee_name: agentEmployees.name,
      converted_action_id: workIntents.converted_action_id,
      converted_task_id: workIntents.converted_task_id,
      converted_at: workIntents.converted_at,
      dismissed_at: workIntents.dismissed_at,
      failure_reason: workIntents.failure_reason,
      metadata: workIntents.metadata,
      created_at: workIntents.created_at,
      updated_at: workIntents.updated_at,
      visible_actions: visibleWorkIntentActionsSql(user),
    })
    .from(workIntents)
    .leftJoin(messages, visibleSourceMessageJoinSql(user))
    .leftJoin(spaces, and(
      eq(workIntents.space_id, spaces.id),
      eq(spaces.org_id, user.org_id),
    ))
    .leftJoin(users, visibleSourceUserJoinSql(user))
    .leftJoin(agentEmployees, and(
      eq(workIntents.agent_employee_id, agentEmployees.id),
      eq(agentEmployees.org_id, user.org_id),
    ))
    .where(and(...filters))
    .orderBy(desc(workIntents.created_at))
    .limit(limit);

  return c.json({ intents: await projectWorkIntents(user, rows) });
});

workIntentRoutes.get('/observations', async (c) => {
  const user = c.get('user') as AuthedUser;
  const rawLimit = parseInt(c.req.query('limit') ?? '50', 10);
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 50, 1), 500);
  const rawStatus = c.req.query('status')?.trim();
  let status: z.infer<typeof observationStatusSchema> | undefined;
  if (rawStatus) {
    const parsedStatus = observationStatusSchema.safeParse(rawStatus);
    if (!parsedStatus.success) {
      return c.json({ error: 'Invalid observation status', code: 'VALIDATION_ERROR' }, 400);
    }
    status = parsedStatus.data;
  }
  const marker = c.req.query('marker')?.trim();

  const filters = [
    eq(messageObservations.org_id, user.org_id),
    visibleObservationSourceSql(user),
  ];
  if (status) {
    filters.push(eq(messageObservations.status, status));
  }
  if (marker) {
    filters.push(sql`${messages.content} ILIKE ${`%${marker}%`}`);
  }

  const rows = await db
    .select({
      id: messageObservations.id,
      message_id: messageObservations.message_id,
      space_id: messageObservations.space_id,
      user_id: messageObservations.user_id,
      observation_version: messageObservations.observation_version,
      status: messageObservations.status,
      ignored_reason: messageObservations.ignored_reason,
      classifier_result: messageObservations.classifier_result,
      downstream_jobs: messageObservations.downstream_jobs,
      capture_count: messageObservations.capture_count,
      last_error: user.role === 'owner' || user.role === 'admin'
        ? messageObservations.last_error : sql<null>`null`,
      started_at: messageObservations.started_at,
      completed_at: messageObservations.completed_at,
      created_at: messageObservations.created_at,
      updated_at: messageObservations.updated_at,
      source_message_content: messages.content,
      source_user_name: users.name,
      space_name: spaces.name,
    })
    .from(messageObservations)
    .innerJoin(messages, and(
      eq(messageObservations.message_id, messages.id),
      eq(messages.org_id, user.org_id),
      eq(messages.is_deleted, false),
    ))
    .innerJoin(spaces, and(
      eq(messages.space_id, spaces.id),
      eq(spaces.org_id, user.org_id),
    ))
    .leftJoin(users, and(
      eq(messageObservations.user_id, users.id),
      sql`EXISTS (
        SELECT 1
        FROM org_members obs_om
        WHERE obs_om.org_id = ${user.org_id}
          AND obs_om.user_id = ${users.id}
          AND obs_om.is_active = true
      )`,
    ))
    .where(and(...filters))
    .orderBy(desc(messageObservations.created_at))
    .limit(limit);

  return c.json({ observations: rows });
});

workIntentRoutes.get('/:id', async (c) => {
  const user = c.get('user') as AuthedUser;
  const id = c.req.param('id');

  const [row] = await db
    .select({ ...getTableColumns(workIntents), visible_actions: visibleWorkIntentActionsSql(user) })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, user.org_id),
      eq(workIntents.id, id),
      visibleWorkIntentSourceSql(user),
    ))
    .limit(1);

  if (!row) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json({ intent: (await projectWorkIntents(user, [row]))[0] });
});

workIntentRoutes.post('/:id/retry', async (c) => {
  const user = c.get('user') as AuthedUser;
  if (isGuestRole(user.role)) return c.json({ error: 'Guests cannot repeat a capture. Ask a member.', code: 'FORBIDDEN' }, 403);
  const id = c.req.param('id');

  const [row] = await db
    .select({
      id: workIntents.id,
      org_id: workIntents.org_id,
      space_id: workIntents.space_id,
      source_message_id: workIntents.source_message_id,
      source_user_id: workIntents.source_user_id,
      agent_employee_id: workIntents.agent_employee_id,
      kind: workIntents.kind,
      status: workIntents.status,
      title: workIntents.title,
      summary: workIntents.summary,
      confidence: workIntents.confidence,
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      dedupe_key: workIntents.dedupe_key,
      failure_reason: workIntents.failure_reason,
      metadata: workIntents.metadata,
      agent_user_id: agentEmployees.user_id,
      agent_slug: agentEmployees.slug,
      visible_actions: visibleWorkIntentActionsSql(user),
    })
    .from(workIntents)
    .leftJoin(agentEmployees, and(
      eq(workIntents.agent_employee_id, agentEmployees.id),
      eq(agentEmployees.org_id, user.org_id),
    ))
    .where(and(
      eq(workIntents.org_id, user.org_id),
      eq(workIntents.id, id),
      visibleWorkIntentSourceSql(user),
    ))
    .limit(1);

  // Repeated only by who is told what it holds.
  if (!row || (await contentVisibleActionIds(user, row.visible_actions)).size === 0) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  if (row.status !== 'failed') {
    return c.json(
      { error: 'Only failed work intents can be retried', code: 'INVALID_STATE' },
      409,
    );
  }

  const [convertedRetry] = await db
    .select({ id: workIntents.id })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, user.org_id),
      eq(workIntents.status, 'converted'),
      sql`${workIntents.metadata}->>'retry_of_work_intent_id' = ${row.id}`,
    ))
    .limit(1);

  if (convertedRetry) {
    return c.json(
      {
        error: 'This capture already has a converted retry',
        code: 'RETRY_ALREADY_CONVERTED',
        retry_intent_id: convertedRetry.id,
      },
      409,
    );
  }

  const fallbackDefty = row.agent_employee_id && row.agent_user_id && row.agent_slug
    ? null
    : await ensureDeftyEmployee(user.org_id);
  const employeeId = row.agent_employee_id && row.agent_user_id ? row.agent_employee_id : fallbackDefty!.employeeId;
  const employeeUserId = row.agent_user_id ?? fallbackDefty!.userId;
  const employeeSlug = row.agent_slug ?? fallbackDefty!.slug;

  // A knowledge-update retry repeats the original proposal against the page
  // revision it was built on. The original is the capture action this
  // employee queued for this intent with the same page and patch.
  let frozenWikiTarget: Record<string, unknown> | null = null;
  if (row.proposed_action === 'wiki_update') {
    const proposed = asRecord(row.proposed_params);
    const jsonParam = (key: string) => JSON.stringify(proposed[key] ?? null);
    // A proposal that repeats others is as old as the first of them.
    const { rows: [first] } = await db.execute<{ at: string | null }>(sql`WITH RECURSIVE repeated(created_at, repeats) AS (
      SELECT earlier.created_at, earlier.metadata->>'retry_of_work_intent_id' FROM work_intents earlier
      WHERE earlier.org_id = ${user.org_id} AND earlier.id = ${asRecord(row.metadata).retry_of_work_intent_id ?? null}
      UNION SELECT earlier.created_at, earlier.metadata->>'retry_of_work_intent_id' FROM repeated
      JOIN work_intents earlier ON earlier.org_id = ${user.org_id} AND earlier.id = repeated.repeats
    ) SELECT min(repeated.created_at)::text AS at FROM repeated`);
    const [original] = await db
      .select({
        before_state: agentActions.before_state,
        since_readers: sql<boolean>`${actionSinceWikiReadersSql(user.org_id, sql`LEAST(${agentActions.created_at}, ${first?.at ?? null}::timestamp)`)}`,
      })
      .from(agentActions)
      .where(and(
        eq(agentActions.org_id, user.org_id),
        eq(agentActions.source, 'defty_capture'),
        eq(agentActions.action, 'wiki_update'),
        eq(agentActions.agent_employee_id, employeeId),
        actionNamesWorkIntentSql(row.id),
        sql`coalesce(${agentActions.params}->'page_id', 'null'::jsonb) = ${jsonParam('page_id')}::jsonb`,
        sql`coalesce(${agentActions.params}->'slug', 'null'::jsonb) = ${jsonParam('slug')}::jsonb`,
        sql`coalesce(${agentActions.params}->'patch', 'null'::jsonb) = ${jsonParam('patch')}::jsonb`,
        sql`coalesce(${agentActions.params}->'expected_version', 'null'::jsonb) = ${jsonParam('expected_version')}::jsonb`,
      ))
      .orderBy(desc(agentActions.created_at))
      .limit(1);
    const target = readFrozenTarget(original?.before_state);
    // The words of one from before the page's present readers are not written again with a new date.
    if (!original?.since_readers || !target || target.mode !== 'update' || !target.page_id || !target.revision) {
      return c.json(
        {
          error: 'This knowledge update cannot be retried. Capture it again against the current page.',
          code: 'RETRY_UNAVAILABLE',
        },
        409,
      );
    }
    // The employee must still reach the page; the original revision is kept.
    if (!(await wikiUpdateProposalTarget(proposed, user.org_id, employeeId))) {
      return c.json({ error: WIKI_TARGET_UNAVAILABLE_ERROR, code: 'WIKI_TARGET_UNAVAILABLE' }, 409);
    }
    frozenWikiTarget = { [TARGET_KEY]: target };
  }
  // A knowledge-create retry is a new proposal with its own frozen slug; it
  // takes nothing from earlier action rows.
  if (row.proposed_action === 'wiki_create') {
    const frozen = await wikiCreateProposalTarget(asRecord(row.proposed_params), user.org_id, employeeId);
    if (!frozen) {
      return c.json({ error: WIKI_CREATE_TARGET_UNAVAILABLE_ERROR, code: 'WIKI_TARGET_UNAVAILABLE' }, 409);
    }
    frozenWikiTarget = frozen.values.before_state;
  }

  const retry = await db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT id
      FROM work_intents
      WHERE id = ${row.id}
        AND org_id = ${user.org_id}
      FOR UPDATE
    `);

    let [intent] = await tx
      .select({
        id: workIntents.id,
        dedupe_key: workIntents.dedupe_key,
      })
      .from(workIntents)
      .where(and(
        eq(workIntents.org_id, user.org_id),
        eq(workIntents.status, 'proposed'),
        sql`${workIntents.metadata}->>'retry_of_work_intent_id' = ${row.id}`,
      ))
      .orderBy(desc(workIntents.created_at))
      .limit(1);

    if (!intent) {
      const attempts = await tx
        .select({ id: workIntents.id })
        .from(workIntents)
        .where(and(
          eq(workIntents.org_id, user.org_id),
          sql`${workIntents.metadata}->>'retry_of_work_intent_id' = ${row.id}`,
        ));
      const retryDedupeKey = attempts.length === 0
        ? `${row.dedupe_key}:retry`
        : `${row.dedupe_key}:retry:${attempts.length + 1}`;

      [intent] = await tx
        .insert(workIntents)
        .values({
          org_id: user.org_id,
          space_id: row.space_id,
          source_message_id: row.source_message_id,
          source_user_id: row.source_user_id,
          agent_employee_id: employeeId,
          kind: row.kind,
          status: 'proposed',
          title: row.title,
          summary: row.summary,
          confidence: row.confidence,
          proposed_action: row.proposed_action,
          proposed_params: row.proposed_params,
          dedupe_key: retryDedupeKey,
          metadata: {
            ...asRecord(row.metadata),
            retry_of_work_intent_id: row.id,
            retry_of_dedupe_key: row.dedupe_key,
            retry_failure_reason: row.failure_reason ?? null,
            retried_by: user.id,
          },
        })
        .onConflictDoNothing({
          target: [workIntents.org_id, workIntents.dedupe_key],
        })
        .returning({
          id: workIntents.id,
          dedupe_key: workIntents.dedupe_key,
        });
    }

    if (!intent) {
      throw new Error('Failed to create retry work intent');
    }

    await tx.execute(sql`
      SELECT id
      FROM work_intents
      WHERE id = ${intent.id}
        AND org_id = ${user.org_id}
      FOR UPDATE
    `);

    const params = {
      ...asRecord(row.proposed_params),
      caller_employee_slug: employeeSlug,
      work_intent_id: intent.id,
      work_intent_status: 'proposed',
      retry_of_work_intent_id: row.id,
      retry_failure_reason: row.failure_reason ?? null,
      retried_by: user.id,
      dedupe_key: intent.dedupe_key,
      proposed_by: 'defty',
    };

    const [existingAction] = await tx
      .select({
        id: agentActions.id,
        approval_tier: agentActions.approval_tier,
      })
      .from(agentActions)
      .where(and(
        eq(agentActions.org_id, user.org_id),
        eq(agentActions.source, 'defty_capture'),
        eq(agentActions.approval_status, 'pending'),
        actionNamesWorkIntentSql(intent.id),
        sql`${agentActions.params}->>'retry_of_work_intent_id' = ${row.id}`,
      ))
      .orderBy(desc(agentActions.created_at))
      .limit(1);

    if (existingAction) {
      return {
        intent_id: intent.id,
        action_id: existingAction.id,
        saved: 'existing' as const,
        approval_tier: existingAction.approval_tier,
      };
    }

    const [action] = await tx
      .insert(agentActions)
      .values({
        org_id: user.org_id,
        user_id: employeeUserId,
        agent_employee_id: employeeId,
        conversation_id: row.space_id,
        action: row.proposed_action,
        message_id: row.source_message_id,
        params,
        ...(frozenWikiTarget ? { before_state: frozenWikiTarget } : await taskBasisValues(tx, row.proposed_action, params, user.org_id)),
        approval_tier: getApprovalTier(row.proposed_action),
        approval_status: 'pending',
        source: 'defty_capture',
      })
      .returning({ id: agentActions.id });

    if (!action) {
      throw new Error('Failed to create retry approval');
    }

    return {
      intent_id: intent.id,
      action_id: action.id,
      saved: 'new' as const,
      approval_tier: getApprovalTier(row.proposed_action),
    };
  });

  await raiseApprovalAttention(user.org_id, retry.action_id, retry.saved);
  return c.json({
    success: true,
    intent: {
      id: retry.intent_id,
      status: 'proposed',
      retry_of_work_intent_id: row.id,
    },
    action: {
      id: retry.action_id,
      approval_tier: retry.approval_tier,
    },
  });
});

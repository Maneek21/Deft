/**
 * Phase 4 — memory_update MCP tool.
 *
 * Logic:
 *   1. Look up the page by slug + org_id + not-deleted. A space page the
 *      employee cannot reach through its space is answered as not found.
 *   2. Reject if the page belongs to a different employee (cross-employee
 *      isolation). Org-scoped pages are shared knowledge even when
 *      agent_employee_id is retained for audit.
 *   3. A change to an org page, whoever wrote it, and a promotion to org
 *      (patch.scope === 'org') follow the approval rule wiki_update has: the
 *      same 'quick' tier, so a conservative employee queues and a standard
 *      or autonomous one runs at once.
 *   4. Else → direct update. Raw SQL with explicit column list to dodge the
 *      deferred pgvector column (same pattern as Phase 3 `memory_write`).
 *   5. Invalidate platform_context cache on successful auto-executes.
 *
 * Phase 6.5 refactor: extracted the side-effecting write into
 * `executeMemoryUpdate` so the approval resolver can re-invoke it when a
 * queued scope-promotion action is approved. The public `memoryUpdate`
 * handler still does the gating + cross-employee isolation check.
 */
import { sql, eq, and } from 'drizzle-orm';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { db } from '../db.js';
import { wikiPages, wikiPageVersions, wikiOpsLog, agentActions, agentEmployees } from '@deft/db/schema';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import {
  shouldAutoExecute,
  getApprovalTier,
  asPseudoResult,
} from '../agent-approval.js';
import { invalidatePlatformContextCacheFor } from './context.js';
import { generateReceipt } from '../receipts.js';
import { employeeCanAccessSpace } from './employee-space-access.js';
import { PERSONAL_NOTES_REFUSAL } from './personal-access.js';
import { askedInValues, requestPlaces, textRoom } from './request-space.js';
import { raiseApprovalAttention } from '../speed-inbox-refresh.js';

type Executor = Pick<typeof db, 'select'>;

const pageNotFound = (slug: string) => `memory_update: page "${slug}" not found`;

/**
 * A space page is reached through its space, as reading it is: the employee
 * must be able to open the space (employee-space-access.ts). A space page
 * with no space belongs to whoever wrote it. Other scopes are judged by the
 * ownership rules below. A page the employee cannot reach is answered as
 * not found, so the answer does not tell it apart from a missing page.
 */
async function employeeReachesPage(
  page: { scope: string; space_id: string | null; agent_employee_id: string | null; user_id: string | null },
  ctx: ToolContext,
  shadowUserId: string | null,
  options: { executor?: Executor; lock?: boolean } = {},
): Promise<boolean> {
  if (page.scope !== 'space') return true;
  if (!page.space_id) {
    return page.agent_employee_id === ctx.employee_id
      || (shadowUserId !== null && page.user_id === shadowUserId);
  }
  return employeeCanAccessSpace(ctx.employee_id, ctx.org_id, page.space_id, options);
}

export type MemoryUpdateArgs = {
  caller_employee_slug: string;
  slug: string;
  patch: {
    title?: string;
    body?: string;
    confidence?: number;
    scope?: 'user' | 'org';
  };
  /** Server-stamped when a promotion is queued; callers should not set this. */
  _approval_guard?: MemoryUpdateApprovalGuard;
};

type MemoryUpdateApprovalGuard = {
  page_id: string;
  version: number;
};

export function memoryUpdateApprovalGuardError(
  page: { id: string; version: number },
  guard?: MemoryUpdateApprovalGuard,
): string | null {
  // Pending rows created before version fencing remain executable.
  if (!guard) return null;
  if (page.id !== guard.page_id) {
    return 'memory_update: target changed since approval was requested; request a fresh promotion approval';
  }
  if (page.version !== guard.version) {
    return 'memory_update: page changed since approval was requested; review the current version and request a fresh promotion approval';
  }
  return null;
}

/**
 * Inner executor — performs the actual wiki_pages update. It re-runs the
 * target-lookup + cross-employee isolation check because callers may be
 * invoking with stale approval payloads where another employee has since
 * claimed the page. Returns an error ToolResult if the page is now missing
 * or owned by someone else.
 *
 * Deliberately does NOT gate on trust_level — if the caller decided to
 * run this (either because of auto-exec at handler time or because a
 * user approved the queued action), we trust their decision.
 */
export async function executeMemoryUpdate(
  args: MemoryUpdateArgs,
  ctx: ToolContext,
  /** `refuseOrgPage`: the caller saw a page that needs no approval; one made workspace-wide since does. */
  opts?: { skipReceipt?: boolean; refuseOrgPage?: boolean; actionId?: string | null },
): Promise<ToolResult> {
  if (!args.slug) return errorResult('memory_update requires slug');
  if (!args.patch || Object.keys(args.patch).length === 0) {
    return errorResult('memory_update requires a non-empty patch');
  }

  try {
    const shadowUserId = await getShadowUserIdForEmployee(ctx.employee_id);
    // The space check and the write share one transaction. It holds the page
    // row, then the space row (employeeCanAccessSpace reads the membership
    // without a lock; every membership change takes the space row), so a
    // move or a removal from the space either comes first (and is refused
    // here) or waits for the write.
    const outcome = await db.transaction(async (tx): Promise<{ error: string } | { pageId: string; isPromotion: boolean }> => {
      const [page] = await tx
        .select({
          id: wikiPages.id,
          agent_employee_id: wikiPages.agent_employee_id,
          user_id: wikiPages.user_id,
          title: wikiPages.title,
          content: wikiPages.content,
          summary: wikiPages.summary,
          scope: wikiPages.scope,
          space_id: wikiPages.space_id,
          origin_space_id: wikiPages.origin_space_id,
          version: wikiPages.version,
        })
        .from(wikiPages)
        .where(
          and(
            eq(wikiPages.slug, args.slug),
            eq(wikiPages.org_id, ctx.org_id),
            eq(wikiPages.is_deleted, false),
          ),
        )
        .limit(1)
        // The page row first, then its space (employeeCanAccessSpace): a move
        // to another space waits for this update, or is seen by the check.
        .for('no key update');

      if (!page || !(await employeeReachesPage(page, ctx, shadowUserId, { executor: tx, lock: true }))) {
        return { error: pageNotFound(args.slug) };
      }

      // Checked before (personal-access.ts), and again here: a note can move meanwhile.
      if (ctx.room?.personal && page.scope !== 'user') return { error: PERSONAL_NOTES_REFUSAL };

      const guardError = memoryUpdateApprovalGuardError(
        page,
        args._approval_guard,
      );
      if (guardError) return { error: guardError };
      if (opts?.refuseOrgPage && page.scope === 'org') {
        return { error: 'memory_update: the page has just become workspace-wide. Try again to ask for approval.' };
      }

      if (page.scope === 'user') {
        const ownedByEmployee = page.agent_employee_id === ctx.employee_id;
        const ownedByShadowUser = page.user_id === shadowUserId;
        if (!ownedByEmployee && !ownedByShadowUser) {
          return { error: `memory_update: cannot update another user's memory (page is owned by a different user or employee)` };
        }
      } else if (
        page.scope !== 'org' &&
        page.agent_employee_id !== null &&
        page.agent_employee_id !== ctx.employee_id
      ) {
        return { error: `memory_update: cannot update another employee's memory (page is owned by a different employee)` };
      }

      if (isKnowledgePageTooLong(args.patch.body, page.content)) {
        return { error: KNOWLEDGE_PAGE_TOO_LONG_ERROR };
      }

      const isPromotion = args.patch.scope === 'org' && page.scope !== 'org';

      const setFragments: ReturnType<typeof sql>[] = [];
      if (typeof args.patch.title === 'string') {
        setFragments.push(sql`title = ${args.patch.title}`);
      }
      if (typeof args.patch.body === 'string') {
        setFragments.push(sql`content = ${args.patch.body}`);
        setFragments.push(sql`summary = ${args.patch.body.slice(0, 240)}`);
      }
      if (typeof args.patch.confidence === 'number') {
        const c = Math.max(0, Math.min(1, args.patch.confidence));
        setFragments.push(sql`confidence = ${c}`);
      }
      if (isPromotion) {
        setFragments.push(sql`scope = 'org'`);
        // An org page is in no room; the room it leaves is kept as where it came from (as wiki_update does).
        setFragments.push(sql`origin_space_id = COALESCE(space_id, origin_space_id)`);
        setFragments.push(sql`origin_message_id = CASE WHEN origin_space_id <> space_id THEN NULL ELSE origin_message_id END`);
        setFragments.push(sql`space_id = NULL`);
        setFragments.push(sql`agent_employee_id = NULL`);
        // Its new readers get the page as it is now, not the text before.
        setFragments.push(sql`previous_content = NULL`);
      }
      setFragments.push(sql`updated_at = now()`);
      setFragments.push(sql`version = version + 1`);

      const setClause = sql.join(setFragments, sql`, `);

      await tx.execute(sql`
        UPDATE wiki_pages SET ${setClause}
        WHERE id = ${page.id}
      `);
      // A page everyone reads keeps the version before. A private or room page does not: made
      // workspace-wide later, it would bring its earlier text with it.
      if (page.scope === 'org') {
        await tx.insert(wikiPageVersions).values({
          page_id: page.id,
          version: page.version,
          title: page.title,
          content: page.content,
          summary: page.summary,
          edited_by: shadowUserId,
        }).onConflictDoNothing();
      }
      // Every change is in the page's log, with the room its text came from: where the agent was asked, else the
      // page's own (as wiki_update does). For a page with new readers the history starts here (firstReadableWikiVersionSql,
      // which tells this entry from one of wiki_update by the source message it does not name).
      const pageRoom = page.space_id ?? page.origin_space_id;
      await tx.insert(wikiOpsLog).values({
        org_id: ctx.org_id,
        operation: 'update',
        page_id: page.id,
        details: {
          changed_fields: [
            ...(typeof args.patch.title === 'string' && args.patch.title !== page.title ? ['title'] : []),
            ...(typeof args.patch.body === 'string' && args.patch.body !== page.content ? ['content', 'summary'] : []),
            ...(typeof args.patch.confidence === 'number' ? ['confidence'] : []),
            ...(isPromotion ? ['scope', 'space_id'] : []),
          ],
          previous_version: page.version,
          version: page.version + 1,
          source_space_id: await textRoom(tx, ctx.org_id, await requestPlaces(tx, ctx, opts?.actionId), pageRoom) ?? pageRoom,
        },
        performed_by: shadowUserId,
      });

      // Refresh search_vector so memory_recall sees the edit.
      await tx.execute(sql`
        UPDATE wiki_pages SET search_vector =
          setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
          setweight(to_tsvector('english', COALESCE(summary, '')), 'B') ||
          setweight(to_tsvector('english', COALESCE(content, '')), 'C')
        WHERE id = ${page.id}
      `);
      return { pageId: page.id, isPromotion };
    });
    if ('error' in outcome) return errorResult(outcome.error);
    const { isPromotion } = outcome;

    invalidatePlatformContextCacheFor(ctx.employee_id);

    const resultPayload = {
      slug: args.slug,
      updated: true,
      promoted: isPromotion,
    };

    if (!opts?.skipReceipt) {
      // Insert a synthetic agent_actions row so the receipt FK has a real
      // target. Matches the pattern in writes.ts — auto-exec rows are
      // stamped approved+executed so the action log UI can render them.
      let actionId: string | null = null;
      try {
        const shadowUserId = await getShadowUserIdForEmployee(ctx.employee_id);
        if (shadowUserId) {
          const now = new Date();
          const [insertedAction] = await db
            .insert(agentActions)
            .values({
              org_id: ctx.org_id,
              user_id: shadowUserId,
              agent_employee_id: ctx.employee_id,
              channel_event_id: ctx.channel_event_id,
              runtime_request_key: ctx.runtime_request_key,
              source: 'mcp',
              action: 'memory_update',
              params: args as unknown as Record<string, unknown>,
              approval_tier: getApprovalTier('memory_update'),
              approval_status: 'approved',
              approved_at: now,
              executed_at: now,
              result: resultPayload as any,
            })
            .returning({ id: agentActions.id });
          actionId = insertedAction?.id ?? null;
        }
      } catch (err) {
        console.error('[memory_update] auto-exec action row insert failed:');
      }
      if (actionId) {
        await generateReceipt({
          actionId,
          orgId: ctx.org_id,
          employeeId: ctx.employee_id,
          proposer: 'employee',
          proposerId: ctx.employee_id,
          decision: 'auto_executed',
          actionName: 'memory_update',
          actionParams: args as unknown,
          resultJson: resultPayload,
        });
      }
    }

    return textResult(resultPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`memory_update failed: ${msg}`);
  }
}

export async function memoryUpdate(
  args: MemoryUpdateArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args.slug) return errorResult('memory_update requires slug');
  if (!args.patch || Object.keys(args.patch).length === 0) {
    return errorResult('memory_update requires a non-empty patch');
  }

  try {
    // Look up the page to check if this changes what the whole workspace
    // reads (an org page, or a promotion to one), which may need approval.
    // We intentionally duplicate the lookup with executeMemoryUpdate
    // so the gating decision can run before we queue vs execute.
    const [page] = await db
      .select({
        id: wikiPages.id,
        agent_employee_id: wikiPages.agent_employee_id,
        user_id: wikiPages.user_id,
        content: wikiPages.content,
        scope: wikiPages.scope,
        space_id: wikiPages.space_id,
        version: wikiPages.version,
      })
      .from(wikiPages)
      .where(
        and(
          eq(wikiPages.slug, args.slug),
          eq(wikiPages.org_id, ctx.org_id),
          eq(wikiPages.is_deleted, false),
        ),
      )
      .limit(1);

    // Checked before anything is queued, so no approval is asked for a page
    // the employee cannot reach; the executor checks again when it runs.
    const shadowUserId = await getShadowUserIdForEmployee(ctx.employee_id);
    if (!page || !(await employeeReachesPage(page, ctx, shadowUserId))) {
      return errorResult(pageNotFound(args.slug));
    }

    if (page.scope === 'user') {
      const ownedByEmployee = page.agent_employee_id === ctx.employee_id;
      const ownedByShadowUser = page.user_id === shadowUserId;
      if (!ownedByEmployee && !ownedByShadowUser) {
        return errorResult(
          `memory_update: cannot update another user's memory (page is owned by a different user or employee)`,
        );
      }
    } else if (
      page.scope !== 'org' &&
      page.agent_employee_id !== null &&
      page.agent_employee_id !== ctx.employee_id
    ) {
      return errorResult(
        `memory_update: cannot update another employee's memory (page is owned by a different employee)`,
      );
    }

    if (isKnowledgePageTooLong(args.patch.body, page.content)) {
      return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
    }

    const isPromotion = args.patch.scope === 'org' && page.scope !== 'org';
    const runsAtOnce = shouldAutoExecute('memory_update', ctx.trust_level, args);
    if ((isPromotion || page.scope === 'org') && !runsAtOnce) {
      if (!shadowUserId) {
        return errorResult(
          `memory_update: no shadow user for employee ${ctx.employee_id}`,
        );
      }
      const [actionRow] = await db
        .insert(agentActions)
        .values({
          org_id: ctx.org_id,
          user_id: shadowUserId,
          agent_employee_id: ctx.employee_id,
          channel_event_id: ctx.channel_event_id,
          runtime_request_key: ctx.runtime_request_key,
          source: 'mcp',
          action: 'memory_update',
          params: {
            ...args,
            _approval_guard: {
              page_id: page.id,
              version: page.version,
            },
          } as unknown as Record<string, unknown>,
          ...askedInValues(ctx),
          approval_tier: getApprovalTier('memory_update'),
          approval_status: 'pending',
        })
        .returning({ id: agentActions.id });
      if (!actionRow?.id) {
        return errorResult('memory_update: failed to queue approval');
      }
      await raiseApprovalAttention(ctx.org_id, actionRow.id);
      return asPseudoResult(
        actionRow.id,
        isPromotion
          ? 'Scope promotion to org-wide requires human approval. Tell the user the change is pending review.'
          : 'Changing a workspace-wide page requires human approval. Tell the user the change is pending review.',
      );
    }

    return executeMemoryUpdate(args, ctx, { refuseOrgPage: !runsAtOnce });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`memory_update failed: ${msg}`);
  }
}

async function getShadowUserIdForEmployee(
  employeeId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(eq(agentEmployees.id, employeeId))
    .limit(1);
  return row?.user_id ?? null;
}

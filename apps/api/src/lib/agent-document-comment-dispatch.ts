import { and, eq, inArray, ne } from 'drizzle-orm';
import { agentEmployees, users } from '@deft/db/schema';
import { documentComments, type DocumentCommentAnchor } from '@deft/db/documents';
import { db } from './db.js';
import {
  documentRoleFor,
  roleAtLeast,
  type DocRole,
  type Executor as DocumentAccessExecutor,
} from './document-access.js';
import {
  publishAgentChannelEvent,
  type PublishAgentChannelEventInput,
} from './agent-channel.js';
import {
  employeeNotPostingOnlyCondition,
  isPostMessagesOnly,
} from './agent-posting-only.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { liveDocumentState } from './agent-document-write-tools.js';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { ownerOfPersonalAccount } from './agent-owner-rule.js';

export const DOCUMENT_COMMENT_EVENT_KIND = 'document.commented' as const;
export const DOCUMENT_COMMENT_SOURCE_KIND = 'document_comment' as const;

export type DocumentCommentAnchorPosition = {
  block_id?: string | null;
  from?: string;
  to?: string;
  kind?: 'sheet_range';
  label?: string;
  startRowId?: string;
  endRowId?: string;
  startColId?: string;
  endColId?: string;
  version?: number | string | null;
};

export type CandidateDocumentCommentEmployee = {
  id: string;
  user_id: string;
  is_active: boolean;
  is_deleted: boolean;
  runtime_kind: string;
  disabled_tools: readonly string[] | null;
  is_byoa?: boolean | null;
  created_by?: string | null;
  heartbeat_overrides?: unknown;
  project_ids?: readonly string[] | null;
};

export type DocumentCommentDispatchExecutor = Pick<typeof db, 'select' | 'insert' | 'execute'>;

export type DispatchMentionedAgentsOnDocumentCommentParams = {
  orgId: string;
  documentId: string;
  commentId: string;
  replyId?: string | null;
  actorUserId: string;
  text: string;
  blockId?: string | null;
  anchorQuote?: string | null;
  anchorPosition?: DocumentCommentAnchorPosition | Record<string, unknown> | null;
  mentionedUserIds: readonly string[];
  /** Nobody was mentioned: `mentionedUserIds` is the agent the thread continues with. */
  followed?: boolean;
  executor?: DocumentCommentDispatchExecutor;
};

export type DocumentCommentDispatchSkipReason =
  | 'self_mention'
  | 'defty_system'
  | 'inactive'
  | 'deleted'
  | 'posting_only'
  | 'not_mentioned'
  | 'invoke_not_allowed'
  | 'no_document_access';

export type DispatchedDocumentCommentAgent = {
  employeeId: string;
  userId: string;
  documentRole: DocRole;
  canComment: boolean;
  canEdit: boolean;
  idempotencyKey: string;
  created: boolean;
};

export type SkippedDocumentCommentAgent = {
  employeeId: string;
  userId: string;
  reason: DocumentCommentDispatchSkipReason;
};

export type DispatchMentionedAgentsOnDocumentCommentResult = {
  dispatched: DispatchedDocumentCommentAgent[];
  skipped: SkippedDocumentCommentAgent[];
};

export type DispatchMentionedAgentsOnDocumentCommentDeps = {
  loadCandidateEmployees?: (
    orgId: string,
    actorUserId: string,
    userIds: readonly string[],
    executor?: Pick<typeof db, 'select'>,
  ) => Promise<CandidateDocumentCommentEmployee[]>;
  getDocumentRole?: (
    userId: string,
    orgId: string,
    documentId: string,
    executor?: DocumentAccessExecutor,
  ) => Promise<DocRole | null>;
  publishChannelEvent?: (
    input: PublishAgentChannelEventInput,
  ) => Promise<{ event: unknown; created: boolean }>;
  canInvokeEmployee?: typeof canActorInvokeEmployee;
};

export type DocumentCommentThreadSnapshot = {
  id: string;
  org_id: string;
  document_id: string;
  block_id: string | null;
  anchor: DocumentCommentAnchor | null;
  is_deleted: boolean;
};

export type LiveDocumentAnchorState = {
  revision: number;
  blockIds: readonly string[];
  /** Optional pre-extracted per-block text map (primarily for tests). */
  blockTexts?: Readonly<Record<string, string>>;
  /** Optional pre-extracted full document text (primarily for tests). */
  fullText?: string;
  /** Live ProseMirror/TipTap JSON document returned by liveDocumentState. */
  json?: { content?: Array<{ attrs?: Record<string, unknown>; [key: string]: unknown }> };
};

export type VerifyDocumentCommentReplyAnchorParams = {
  orgId: string;
  documentId: string;
  commentId: string;
  employeeUserId: string;
  /** Minimum role required on the document; defaults to 'view' (any live access). */
  requiredRole?: DocRole;
  expectedBlockId?: string | null;
  expectedAnchorQuote?: string | null;
  expectedAnchorPosition?: DocumentCommentAnchorPosition | null;
  expectedDocumentRevision?: number | null;
  executor?: Pick<typeof db, 'select' | 'execute'>;
};

export type VerifyDocumentCommentReplyAnchorResult =
  | {
      ok: true;
      role: DocRole;
      canComment: boolean;
      canEdit: boolean;
      blockId: string | null;
      anchor: DocumentCommentAnchor | null;
      documentRevision: number | null;
    }
  | {
      ok: false;
      reason: 'access_revoked' | 'comment_missing' | 'anchor_stale';
      detail: string;
    };

export type VerifyDocumentCommentReplyAnchorDeps = {
  getPersonalOwner?: typeof ownerOfPersonalAccount;
  getDocumentRole?: (
    userId: string,
    orgId: string,
    documentId: string,
    executor?: DocumentAccessExecutor,
  ) => Promise<DocRole | null>;
  loadCommentThread?: (
    orgId: string,
    documentId: string,
    commentId: string,
    executor?: Pick<typeof db, 'select'>,
  ) => Promise<DocumentCommentThreadSnapshot | null>;
  loadLiveDocumentState?: (
    orgId: string,
    documentId: string,
  ) => Promise<LiveDocumentAnchorState | null>;
};

/** Deterministic idempotency key for a document comment/reply mention event. */
export function documentCommentEventIdempotencyKey(params: {
  documentId: string;
  commentId: string;
  replyId?: string | null;
  employeeId: string;
}): string {
  return `${DOCUMENT_COMMENT_EVENT_KIND}:${params.documentId}:${params.commentId}:${params.replyId ?? 'root'}:employee:${params.employeeId}`;
}

function isSheetRangeAnchor(
  anchor: DocumentCommentAnchor | null | undefined,
): anchor is Extract<DocumentCommentAnchor, { kind: 'sheet_range' }> {
  return !!anchor && typeof anchor === 'object' && 'kind' in anchor && anchor.kind === 'sheet_range';
}

/** Extracts normalized anchor quote + position metadata from a stored thread anchor. */
export function extractDocumentCommentAnchorMetadata(
  blockId: string | null | undefined,
  anchor: DocumentCommentAnchor | null | undefined,
): {
  anchorQuote: string | null;
  anchorPosition: DocumentCommentAnchorPosition | null;
} {
  if (isSheetRangeAnchor(anchor)) {
    return {
      anchorQuote: anchor.label || null,
      anchorPosition: {
        kind: 'sheet_range',
        block_id: blockId ?? null,
        label: anchor.label,
        startRowId: anchor.startRowId,
        endRowId: anchor.endRowId,
        startColId: anchor.startColId,
        endColId: anchor.endColId,
      },
    };
  }

  const rawQuote = anchor && 'quote' in anchor && typeof anchor.quote === 'string'
    ? anchor.quote
    : null;
  const anchorQuote = rawQuote && rawQuote.trim().length > 0 ? rawQuote : null;
  const from = anchor && 'from' in anchor && typeof anchor.from === 'string' ? anchor.from : undefined;
  const to = anchor && 'to' in anchor && typeof anchor.to === 'string' ? anchor.to : undefined;
  const hasPosition = Boolean(blockId) || from !== undefined || to !== undefined;

  return {
    anchorQuote,
    anchorPosition: hasPosition
      ? {
          block_id: blockId ?? null,
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        }
      : null,
  };
}

async function loadCandidateEmployeesFromDb(
  orgId: string,
  actorUserId: string,
  userIds: readonly string[],
  executor: Pick<typeof db, 'select'> = db,
): Promise<CandidateDocumentCommentEmployee[]> {
  if (userIds.length === 0) return [];
  return executor
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      runtime_kind: agentEmployees.runtime_kind,
      disabled_tools: agentEmployees.disabled_tools,
      is_byoa: agentEmployees.is_byoa,
      created_by: agentEmployees.created_by,
      heartbeat_overrides: agentEmployees.heartbeat_overrides,
      project_ids: agentEmployees.project_ids,
    })
    .from(agentEmployees)
    // An agent may write a comment, but cannot start another agent’s turn.
    .innerJoin(users, and(eq(users.id, actorUserId), eq(users.kind, 'human'), eq(users.is_agent, false)))
    .where(and(
      eq(agentEmployees.org_id, orgId),
      inArray(agentEmployees.user_id, [...userIds]),
      eq(agentEmployees.is_active, true),
      eq(agentEmployees.is_deleted, false),
      ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
      employeeNotPostingOnlyCondition(),
    ));
}

async function loadCommentThreadFromDb(
  orgId: string,
  documentId: string,
  commentId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<DocumentCommentThreadSnapshot | null> {
  const [thread] = await executor
    .select({
      id: documentComments.id,
      org_id: documentComments.org_id,
      document_id: documentComments.document_id,
      block_id: documentComments.block_id,
      anchor: documentComments.anchor,
      is_deleted: documentComments.is_deleted,
    })
    .from(documentComments)
    .where(and(
      eq(documentComments.id, commentId),
      eq(documentComments.org_id, orgId),
      eq(documentComments.document_id, documentId),
    ))
    .limit(1);
  return thread ?? null;
}

/**
 * Dispatches Agent Channel events to active, non-deleted, non-posting-only
 * BYOA agent employees @-mentioned on a document comment or reply.
 *
 * Fail-closed access rule: every candidate employee's live document role is
 * checked via `documentRoleFor(employee.user_id, orgId, documentId)`. An agent
 * without current access is skipped and is NEVER auto-granted view or edit
 * permissions. `can_edit` reflects only live `edit`/`full` access.
 */
export async function dispatchMentionedAgentsOnDocumentComment(
  params: DispatchMentionedAgentsOnDocumentCommentParams,
  deps: DispatchMentionedAgentsOnDocumentCommentDeps = {},
): Promise<DispatchMentionedAgentsOnDocumentCommentResult> {
  const targetUserIds = [...new Set(
    params.mentionedUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== params.actorUserId),
  )];
  if (targetUserIds.length === 0) {
    return { dispatched: [], skipped: [] };
  }

  const targetUserIdSet = new Set(targetUserIds);
  const loadCandidates = deps.loadCandidateEmployees ?? loadCandidateEmployeesFromDb;
  const getRole = deps.getDocumentRole ?? documentRoleFor;
  const publishEvent = deps.publishChannelEvent ?? publishAgentChannelEvent;
  const checkInvoke = deps.canInvokeEmployee ?? canActorInvokeEmployee;

  const candidates = await loadCandidates(params.orgId, params.actorUserId, targetUserIds, params.executor);
  const dispatched: DispatchedDocumentCommentAgent[] = [];
  const skipped: SkippedDocumentCommentAgent[] = [];

  const resolvedBlockId = params.blockId
    ?? (params.anchorPosition && typeof params.anchorPosition.block_id === 'string'
      ? params.anchorPosition.block_id
      : null);

  for (const employee of candidates) {
    if (employee.user_id === params.actorUserId) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'self_mention' });
      continue;
    }
    if (!targetUserIdSet.has(employee.user_id)) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'not_mentioned' });
      continue;
    }
    if (employee.runtime_kind === DEFTY_SYSTEM_RUNTIME_KIND) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'defty_system' });
      continue;
    }
    if (!employee.is_active) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'inactive' });
      continue;
    }
    if (employee.is_deleted) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'deleted' });
      continue;
    }
    if (isPostMessagesOnly(employee.disabled_tools)) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'posting_only' });
      continue;
    }

    // Enforce private/team invoke-ACL across document comments as well as chat.
    // eslint-disable-next-line no-await-in-loop
    if (!(await checkInvoke(params.orgId, employee, params.actorUserId))) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'invoke_not_allowed' });
      continue;
    }

    // Check LIVE document access (fail closed; never auto-grant permissions).
    // eslint-disable-next-line no-await-in-loop
    const role = await getRole(employee.user_id, params.orgId, params.documentId, params.executor);
    if (!role) {
      skipped.push({ employeeId: employee.id, userId: employee.user_id, reason: 'no_document_access' });
      continue;
    }

    const canEdit = roleAtLeast(role, 'edit');
    const canComment = roleAtLeast(role, 'comment');
    const idempotencyKey = documentCommentEventIdempotencyKey({
      documentId: params.documentId,
      commentId: params.commentId,
      replyId: params.replyId ?? null,
      employeeId: employee.id,
    });

    // eslint-disable-next-line no-await-in-loop
    const published = await publishEvent({
      orgId: params.orgId,
      employeeId: employee.id,
      kind: DOCUMENT_COMMENT_EVENT_KIND,
      sourceKind: DOCUMENT_COMMENT_SOURCE_KIND,
      sourceId: params.commentId,
      actorUserId: params.actorUserId,
      idempotencyKey,
      payload: {
        event_type: DOCUMENT_COMMENT_EVENT_KIND,
        document_id: params.documentId,
        comment_id: params.commentId,
        reply_id: params.replyId ?? null,
        block_id: resolvedBlockId,
        anchor_quote: params.anchorQuote ?? null,
        anchor_position: params.anchorPosition ?? null,
        document_role: role,
        can_comment: canComment,
        can_edit: canEdit,
        text: params.text,
        actor_user_id: params.actorUserId,
        ...(params.followed ? { followed: true } : {}),
      },
      ...(params.executor ? { executor: params.executor } : {}),
    });

    dispatched.push({
      employeeId: employee.id,
      userId: employee.user_id,
      documentRole: role,
      canComment,
      canEdit,
      idempotencyKey,
      created: published.created,
    });
  }

  return { dispatched, skipped };
}

function extractNodePlainText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const record = node as { text?: unknown; content?: unknown };
  if (typeof record.text === 'string') return record.text;
  if (Array.isArray(record.content)) {
    return record.content.map(extractNodePlainText).join('');
  }
  return '';
}

function normalizeAnchorText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function extractTextForBlock(state: LiveDocumentAnchorState, blockId: string | null): string | null {
  if (blockId) {
    if (state.blockTexts && Object.prototype.hasOwnProperty.call(state.blockTexts, blockId)) {
      return state.blockTexts[blockId] ?? '';
    }
    const nodes = state.json?.content;
    if (Array.isArray(nodes)) {
      const match = nodes.find((node) => typeof node?.attrs?.id === 'string' && node.attrs.id === blockId);
      if (match) return extractNodePlainText(match);
    }
    return null;
  }

  if (typeof state.fullText === 'string') return state.fullText;
  if (state.blockTexts) return Object.values(state.blockTexts).join('\n');
  const nodes = state.json?.content;
  if (Array.isArray(nodes)) {
    return nodes.map(extractNodePlainText).join('\n');
  }
  return null;
}

/**
 * Re-verifies before an agent posts a reply to a document comment thread:
 * 1) the employee still holds live document access (`documentRoleFor`),
 * 2) the comment thread still exists and is not deleted, and
 * 3) if an anchor block/quote/position/revision was recorded, the anchor has
 *    not moved, gone missing, or become stale.
 */
export async function verifyDocumentCommentReplyAnchor(
  params: VerifyDocumentCommentReplyAnchorParams,
  deps: VerifyDocumentCommentReplyAnchorDeps = {},
): Promise<VerifyDocumentCommentReplyAnchorResult> {
  const getRole = deps.getDocumentRole ?? documentRoleFor;
  const loadThread = deps.loadCommentThread ?? loadCommentThreadFromDb;
  const loadLiveState = deps.loadLiveDocumentState ?? liveDocumentState;

  const requiredRole = params.requiredRole ?? 'view';
  // A member's own agent writes only where its owner may. Asked first, so a document its owner cannot open is not found whatever its own right is.
  const ownerId = await (deps.getPersonalOwner ?? ownerOfPersonalAccount)(params.executor ?? db, params.orgId, params.employeeUserId);
  if (ownerId !== undefined) {
    const ownerRole = ownerId && await getRole(ownerId, params.orgId, params.documentId, params.executor);
    if (!ownerRole || !roleAtLeast(ownerRole, requiredRole)) {
      return { ok: false, reason: 'access_revoked', detail: ownerRole ? 'You can only view this document' : 'Document not found' };
    }
  }
  const role = await getRole(params.employeeUserId, params.orgId, params.documentId, params.executor);
  if (!role || !roleAtLeast(role, requiredRole)) {
    return {
      ok: false,
      reason: 'access_revoked',
      detail: role
        ? `Employee document role "${role}" does not meet required role "${requiredRole}"`
        : 'Employee no longer has access to this document',
    };
  }

  const thread = await loadThread(params.orgId, params.documentId, params.commentId, params.executor);
  if (!thread || thread.is_deleted) {
    return {
      ok: false,
      reason: 'comment_missing',
      detail: 'Comment thread does not exist or has been deleted',
    };
  }

  const threadAnchorMeta = extractDocumentCommentAnchorMetadata(thread.block_id, thread.anchor);
  const expectedBlockId = params.expectedBlockId ?? null;
  if (expectedBlockId !== null && thread.block_id !== expectedBlockId) {
    return {
      ok: false,
      reason: 'anchor_stale',
      detail: 'Comment thread block anchor changed',
    };
  }

  const expectedQuote = params.expectedAnchorQuote?.trim() ? params.expectedAnchorQuote : null;
  if (
    expectedQuote !== null
    && threadAnchorMeta.anchorQuote !== null
    && normalizeAnchorText(threadAnchorMeta.anchorQuote) !== normalizeAnchorText(expectedQuote)
  ) {
    return {
      ok: false,
      reason: 'anchor_stale',
      detail: 'Comment thread anchor quote changed',
    };
  }

  if (params.expectedAnchorPosition) {
    const pos = params.expectedAnchorPosition;
    const currentPos = threadAnchorMeta.anchorPosition;
    if (pos.block_id !== undefined && pos.block_id !== null && thread.block_id !== pos.block_id) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Comment thread anchor block moved',
      };
    }
    if (pos.from !== undefined && currentPos?.from !== pos.from) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Comment thread anchor start offset moved',
      };
    }
    if (pos.to !== undefined && currentPos?.to !== pos.to) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Comment thread anchor end offset moved',
      };
    }
    if (pos.label !== undefined && currentPos?.label !== pos.label) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Comment thread sheet range anchor changed',
      };
    }
  }

  const isSheetAnchor = isSheetRangeAnchor(thread.anchor);
  const effectiveBlockId = isSheetAnchor ? null : (thread.block_id ?? expectedBlockId);
  const effectiveQuote = expectedQuote ?? (isSheetAnchor ? null : threadAnchorMeta.anchorQuote);
  const needsLiveStateCheck =
    effectiveBlockId !== null
    || effectiveQuote !== null
    || (params.expectedDocumentRevision !== undefined && params.expectedDocumentRevision !== null);

  let documentRevision: number | null = null;
  if (needsLiveStateCheck) {
    const liveState = await loadLiveState(params.orgId, params.documentId);
    if (!liveState) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Live document state is unavailable to verify comment anchor',
      };
    }
    documentRevision = liveState.revision;

    if (
      params.expectedDocumentRevision !== undefined
      && params.expectedDocumentRevision !== null
      && liveState.revision !== params.expectedDocumentRevision
    ) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Document revision changed since anchor was recorded',
      };
    }

    if (effectiveBlockId !== null && !liveState.blockIds.includes(effectiveBlockId)) {
      return {
        ok: false,
        reason: 'anchor_stale',
        detail: 'Anchored block was deleted or is no longer present in the document',
      };
    }

    if (effectiveQuote !== null) {
      const targetText = extractTextForBlock(liveState, effectiveBlockId);
      if (
        targetText === null
        || !normalizeAnchorText(targetText).includes(normalizeAnchorText(effectiveQuote))
      ) {
        return {
          ok: false,
          reason: 'anchor_stale',
          detail: 'Anchored quote is no longer present at the anchor location',
        };
      }
    }
  }

  return {
    ok: true,
    role,
    canComment: roleAtLeast(role, 'comment'),
    canEdit: roleAtLeast(role, 'edit'),
    blockId: thread.block_id,
    anchor: thread.anchor,
    documentRevision,
  };
}

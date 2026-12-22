import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DOCUMENT_COMMENT_EVENT_KIND,
  DOCUMENT_COMMENT_SOURCE_KIND,
  dispatchMentionedAgentsOnDocumentComment,
  documentCommentEventIdempotencyKey,
  extractDocumentCommentAnchorMetadata,
  verifyDocumentCommentReplyAnchor,
  type CandidateDocumentCommentEmployee,
  type DispatchMentionedAgentsOnDocumentCommentDeps,
  type LiveDocumentAnchorState,
} from '../src/lib/agent-document-comment-dispatch.js';
import type { PublishAgentChannelEventInput } from '../src/lib/agent-channel.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import type { DocRole } from '../src/lib/document-access.js';

const here = dirname(fileURLToPath(import.meta.url));
const documentCommentsSource = readFileSync(
  resolve(here, '..', 'src', 'lib', 'document-comments.ts'),
  'utf8',
);

function makeEmployee(
  overrides: Partial<CandidateDocumentCommentEmployee> = {},
): CandidateDocumentCommentEmployee {
  return {
    id: 'emp_1',
    user_id: 'user_agent_1',
    is_active: true,
    is_deleted: false,
    runtime_kind: 'openclaw',
    disabled_tools: null,
    is_byoa: true,
    ...overrides,
  };
}

function workspaceAgents(...employees: CandidateDocumentCommentEmployee[]): DispatchMentionedAgentsOnDocumentCommentDeps {
  return {
    loadCandidateEmployees: async () => employees,
    canInvokeEmployee: async (orgId, employee, actorId) =>
      orgId === 'org_1' && actorId === 'user_human_1' && employees.some(row => row.id === employee.id),
  };
}

describe('anchored document comment agent mentions', () => {
  test('mentioning an active agent with view access dispatches the anchored comment event with can_edit: false (never auto-grants edit rights)', async () => {
    const published: PublishAgentChannelEventInput[] = [];
    const roleChecks: Array<{ userId: string; orgId: string; documentId: string }> = [];

    const result = await dispatchMentionedAgentsOnDocumentComment(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        replyId: null,
        actorUserId: 'user_human_1',
        text: 'Hey [[deft:person:user_agent_1]] please check this paragraph',
        blockId: 'blk_intro',
        anchorQuote: 'Q3 revenue target is $2M',
        anchorPosition: { block_id: 'blk_intro', from: '12', to: '36' },
        mentionedUserIds: ['user_agent_1'],
      },
      {
        ...workspaceAgents(makeEmployee()),
        getDocumentRole: async (userId, orgId, documentId) => {
          roleChecks.push({ userId, orgId, documentId });
          return 'view';
        },
        publishChannelEvent: async (input) => {
          published.push(input);
          return { event: { id: 'evt_1' }, created: true };
        },
      },
    );

    assert.equal(roleChecks.length, 1);
    assert.deepEqual(roleChecks[0], {
      userId: 'user_agent_1',
      orgId: 'org_1',
      documentId: 'doc_1',
    });

    assert.equal(result.skipped.length, 0);
    assert.equal(result.dispatched.length, 1);
    assert.equal(result.dispatched[0]?.employeeId, 'emp_1');
    assert.equal(result.dispatched[0]?.documentRole, 'view');
    assert.equal(result.dispatched[0]?.canEdit, false);
    assert.equal(result.dispatched[0]?.canComment, false);
    assert.equal(
      result.dispatched[0]?.idempotencyKey,
      'document.commented:doc_1:cmt_1:root:employee:emp_1',
    );

    assert.equal(published.length, 1);
    const event = published[0]!;
    assert.equal(event.kind, DOCUMENT_COMMENT_EVENT_KIND);
    assert.equal(event.sourceKind, DOCUMENT_COMMENT_SOURCE_KIND);
    assert.equal(event.sourceId, 'cmt_1');
    assert.equal(event.actorUserId, 'user_human_1');
    assert.equal(event.idempotencyKey, 'document.commented:doc_1:cmt_1:root:employee:emp_1');
    assert.deepEqual(event.payload, {
      event_type: 'document.commented',
      document_id: 'doc_1',
      comment_id: 'cmt_1',
      reply_id: null,
      block_id: 'blk_intro',
      anchor_quote: 'Q3 revenue target is $2M',
      anchor_position: { block_id: 'blk_intro', from: '12', to: '36' },
      document_role: 'view',
      can_comment: false,
      can_edit: false,
      text: 'Hey [[deft:person:user_agent_1]] please check this paragraph',
      actor_user_id: 'user_human_1',
    });
  });

  test('reply mention uses deterministic reply idempotency key and maps comment/edit/full roles accurately', async () => {
    const rolesByUser: Record<string, DocRole> = {
      user_agent_comment: 'comment',
      user_agent_edit: 'edit',
      user_agent_full: 'full',
    };
    const published: PublishAgentChannelEventInput[] = [];

    const result = await dispatchMentionedAgentsOnDocumentComment(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        replyId: 'rep_9',
        actorUserId: 'user_human_1',
        text: 'Following up on this thread',
        blockId: 'blk_2',
        anchorQuote: 'launch checklist',
        mentionedUserIds: ['user_agent_comment', 'user_agent_edit', 'user_agent_full'],
      },
      {
        ...workspaceAgents(
          makeEmployee({ id: 'emp_comment', user_id: 'user_agent_comment' }),
          makeEmployee({ id: 'emp_edit', user_id: 'user_agent_edit' }),
          makeEmployee({ id: 'emp_full', user_id: 'user_agent_full' }),
        ),
        getDocumentRole: async (userId) => rolesByUser[userId] ?? null,
        publishChannelEvent: async (input) => {
          published.push(input);
          return { event: { id: 'evt' }, created: true };
        },
      },
    );

    assert.equal(result.dispatched.length, 3);
    assert.deepEqual(
      result.dispatched.map((d) => ({
        employeeId: d.employeeId,
        role: d.documentRole,
        canComment: d.canComment,
        canEdit: d.canEdit,
        key: d.idempotencyKey,
      })),
      [
        {
          employeeId: 'emp_comment',
          role: 'comment',
          canComment: true,
          canEdit: false,
          key: documentCommentEventIdempotencyKey({
            documentId: 'doc_1',
            commentId: 'cmt_1',
            replyId: 'rep_9',
            employeeId: 'emp_comment',
          }),
        },
        {
          employeeId: 'emp_edit',
          role: 'edit',
          canComment: true,
          canEdit: true,
          key: 'document.commented:doc_1:cmt_1:rep_9:employee:emp_edit',
        },
        {
          employeeId: 'emp_full',
          role: 'full',
          canComment: true,
          canEdit: true,
          key: 'document.commented:doc_1:cmt_1:rep_9:employee:emp_full',
        },
      ],
    );
    assert.equal(published[0]?.payload?.reply_id, 'rep_9');
  });

  test('mentioning an agent with NO access to a private document dispatches nothing (fail closed)', async () => {
    const published: PublishAgentChannelEventInput[] = [];

    const result = await dispatchMentionedAgentsOnDocumentComment(
      {
        orgId: 'org_1',
        documentId: 'doc_private_secret',
        commentId: 'cmt_2',
        replyId: null,
        actorUserId: 'user_human_1',
        text: 'Looping in [[deft:person:user_agent_1]] on this private spec',
        anchorQuote: 'Confidential budget',
        mentionedUserIds: ['user_agent_1'],
      },
      {
        ...workspaceAgents(makeEmployee()),
        getDocumentRole: async () => null,
        publishChannelEvent: async (input) => {
          published.push(input);
          return { event: { id: 'evt_should_not_exist' }, created: true };
        },
      },
    );

    assert.equal(published.length, 0);
    assert.equal(result.dispatched.length, 0);
    assert.deepEqual(result.skipped, [
      { employeeId: 'emp_1', userId: 'user_agent_1', reason: 'no_document_access' },
    ]);
  });

  test('mentioning paused, deleted, posting-only, defty_system, or self-authored agents dispatches nothing', async () => {
    const published: PublishAgentChannelEventInput[] = [];
    let roleCheckCalls = 0;

    const result = await dispatchMentionedAgentsOnDocumentComment(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_3',
        replyId: null,
        actorUserId: 'user_actor',
        text: 'Mentions of ineligible agents',
        mentionedUserIds: [
          'user_paused',
          'user_deleted',
          'user_posting_only',
          'user_defty',
          'user_actor',
        ],
      },
      {
        loadCandidateEmployees: async () => [
          makeEmployee({ id: 'emp_paused', user_id: 'user_paused', is_active: false }),
          makeEmployee({ id: 'emp_deleted', user_id: 'user_deleted', is_deleted: true }),
          makeEmployee({
            id: 'emp_posting_only',
            user_id: 'user_posting_only',
            disabled_tools: [POST_MESSAGES_ONLY_MARKER],
          }),
          makeEmployee({
            id: 'emp_defty',
            user_id: 'user_defty',
            runtime_kind: DEFTY_SYSTEM_RUNTIME_KIND,
            is_byoa: false,
          }),
          makeEmployee({ id: 'emp_actor', user_id: 'user_actor' }),
        ],
        getDocumentRole: async () => {
          roleCheckCalls += 1;
          return 'edit';
        },
        publishChannelEvent: async (input) => {
          published.push(input);
          return { event: { id: 'evt_nope' }, created: true };
        },
      },
    );

    assert.equal(roleCheckCalls, 0);
    assert.equal(published.length, 0);
    assert.equal(result.dispatched.length, 0);
    assert.deepEqual(result.skipped, [
      { employeeId: 'emp_paused', userId: 'user_paused', reason: 'inactive' },
      { employeeId: 'emp_deleted', userId: 'user_deleted', reason: 'deleted' },
      { employeeId: 'emp_posting_only', userId: 'user_posting_only', reason: 'posting_only' },
      { employeeId: 'emp_defty', userId: 'user_defty', reason: 'defty_system' },
      { employeeId: 'emp_actor', userId: 'user_actor', reason: 'self_mention' },
    ]);
  });

  test('verifyDocumentCommentReplyAnchor rejects when access is revoked or below required role', async () => {
    const revoked = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        expectedBlockId: 'blk_1',
        expectedAnchorQuote: 'exact quote',
      },
      {
        getDocumentRole: async () => null,
        loadCommentThread: async () => {
          throw new Error('should not read thread once access is revoked');
        },
        loadLiveDocumentState: async () => {
          throw new Error('should not read document state once access is revoked');
        },
      },
    );

    assert.equal(revoked.ok, false);
    if (!revoked.ok) assert.equal(revoked.reason, 'access_revoked');

    const insufficientRole = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        requiredRole: 'comment',
      },
      {
        getDocumentRole: async () => 'view',
        loadCommentThread: async () => {
          throw new Error('should not read thread when role is below requiredRole');
        },
      },
    );

    assert.equal(insufficientRole.ok, false);
    if (!insufficientRole.ok) assert.equal(insufficientRole.reason, 'access_revoked');
  });

  test('verifyDocumentCommentReplyAnchor rejects when comment thread is missing or soft-deleted', async () => {
    const missing = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_missing',
        employeeUserId: 'user_agent_1',
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => null,
      },
    );
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, 'comment_missing');

    const deleted = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_deleted',
        employeeUserId: 'user_agent_1',
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => ({
          id: 'cmt_deleted',
          org_id: 'org_1',
          document_id: 'doc_1',
          block_id: 'blk_1',
          anchor: { quote: 'hello' },
          is_deleted: true,
        }),
      },
    );
    assert.equal(deleted.ok, false);
    if (!deleted.ok) assert.equal(deleted.reason, 'comment_missing');
  });

  test('verifyDocumentCommentReplyAnchor rejects when anchor block is deleted, quote changed, position moved, or document revision drifted', async () => {
    const baseThread = {
      id: 'cmt_1',
      org_id: 'org_1',
      document_id: 'doc_1',
      block_id: 'blk_1',
      anchor: { from: '4', to: '20', quote: 'quarterly target' },
      is_deleted: false,
    };

    // 1. Anchored block removed from live document
    const missingBlock = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        expectedBlockId: 'blk_1',
        expectedAnchorQuote: 'quarterly target',
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => baseThread,
        loadLiveDocumentState: async (): Promise<LiveDocumentAnchorState> => ({
          revision: 5,
          blockIds: ['blk_other'],
          blockTexts: { blk_other: 'unrelated text' },
        }),
      },
    );
    assert.equal(missingBlock.ok, false);
    if (!missingBlock.ok) assert.equal(missingBlock.reason, 'anchor_stale');

    // 2. Anchored quote edited out of the block
    const staleQuote = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        expectedBlockId: 'blk_1',
        expectedAnchorQuote: 'quarterly target',
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => baseThread,
        loadLiveDocumentState: async (): Promise<LiveDocumentAnchorState> => ({
          revision: 6,
          blockIds: ['blk_1'],
          blockTexts: { blk_1: 'Our annual roadmap is finalized.' },
        }),
      },
    );
    assert.equal(staleQuote.ok, false);
    if (!staleQuote.ok) assert.equal(staleQuote.reason, 'anchor_stale');

    // 3. Anchor position moved
    const movedPosition = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        expectedAnchorPosition: { block_id: 'blk_1', from: '10', to: '26' },
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => baseThread,
        loadLiveDocumentState: async () => ({
          revision: 5,
          blockIds: ['blk_1'],
          blockTexts: { blk_1: 'Our quarterly target is $2M.' },
        }),
      },
    );
    assert.equal(movedPosition.ok, false);
    if (!movedPosition.ok) assert.equal(movedPosition.reason, 'anchor_stale');

    // 4. Document revision drifted when expectedDocumentRevision was recorded
    const staleRevision = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        expectedBlockId: 'blk_1',
        expectedAnchorQuote: 'quarterly target',
        expectedDocumentRevision: 5,
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => baseThread,
        loadLiveDocumentState: async () => ({
          revision: 6,
          blockIds: ['blk_1'],
          blockTexts: { blk_1: 'Our quarterly target is $2M.' },
        }),
      },
    );
    assert.equal(staleRevision.ok, false);
    if (!staleRevision.ok) assert.equal(staleRevision.reason, 'anchor_stale');
  });

  test('verifyDocumentCommentReplyAnchor succeeds when live access, thread, and ProseMirror block anchor all match', async () => {
    const result = await verifyDocumentCommentReplyAnchor(
      {
        orgId: 'org_1',
        documentId: 'doc_1',
        commentId: 'cmt_1',
        employeeUserId: 'user_agent_1',
        requiredRole: 'comment',
        expectedBlockId: 'blk_1',
        expectedAnchorQuote: 'quarterly target',
        expectedAnchorPosition: { block_id: 'blk_1', from: '4', to: '20' },
        expectedDocumentRevision: 5,
      },
      {
        getDocumentRole: async () => 'comment',
        loadCommentThread: async () => ({
          id: 'cmt_1',
          org_id: 'org_1',
          document_id: 'doc_1',
          block_id: 'blk_1',
          anchor: { from: '4', to: '20', quote: 'quarterly target' },
          is_deleted: false,
        }),
        loadLiveDocumentState: async () => ({
          revision: 5,
          blockIds: ['blk_1', 'blk_2'],
          json: {
            content: [
              {
                type: 'paragraph',
                attrs: { id: 'blk_1' },
                content: [
                  { type: 'text', text: 'Our ' },
                  { type: 'text', text: 'quarterly target' },
                  { type: 'text', text: ' is $2M.' },
                ],
              },
            ],
          },
        }),
      },
    );

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.role, 'comment');
      assert.equal(result.canComment, true);
      assert.equal(result.canEdit, false);
      assert.equal(result.blockId, 'blk_1');
      assert.equal(result.documentRevision, 5);
    }
  });

  test('extractDocumentCommentAnchorMetadata normalizes text and sheet_range anchors and document-comments.ts keeps human notifications isolated', () => {
    assert.deepEqual(
      extractDocumentCommentAnchorMetadata('blk_1', { from: '1', to: '9', quote: 'hello' }),
      {
        anchorQuote: 'hello',
        anchorPosition: { block_id: 'blk_1', from: '1', to: '9' },
      },
    );

    assert.deepEqual(
      extractDocumentCommentAnchorMetadata('r1:c1', {
        kind: 'sheet_range',
        startRowId: 'r1',
        endRowId: 'r2',
        startColId: 'c1',
        endColId: 'c2',
        colIds: ['c1', 'c2'],
        label: 'A1:B2',
      }),
      {
        anchorQuote: 'A1:B2',
        anchorPosition: {
          kind: 'sheet_range',
          block_id: 'r1:c1',
          label: 'A1:B2',
          startRowId: 'r1',
          endRowId: 'r2',
          startColId: 'c1',
          endColId: 'c2',
        },
      },
    );

    // Ensure canBeToldInTx remains strictly human-only and createComment/replyToComment/updateComment wire agent dispatch.
    assert.match(documentCommentsSource, /async function canBeToldInTx[\s\S]*?eq\(users\.kind,\s*'human'\)/);
    assert.match(documentCommentsSource, /export async function createComment[\s\S]*?tryDispatchMentionedAgentsOnDocumentComment/);
    assert.match(documentCommentsSource, /export async function replyToComment[\s\S]*?tryDispatchMentionedAgentsOnDocumentComment/);
    assert.match(documentCommentsSource, /export async function updateComment[\s\S]*?tryDispatchMentionedAgentsOnDocumentComment/);

    // Verify agent-channel-authority.ts enforces live document visibility for queued document.commented events.
    const authoritySource = readFileSync(
      resolve(here, '..', 'src', 'lib', 'agent-channel-authority.ts'),
      'utf8',
    );
    assert.match(authoritySource, /chain\.kind = 'document\.commented'/);
    assert.match(authoritySource, /visibleDocumentIdSql\(/);
  });
});

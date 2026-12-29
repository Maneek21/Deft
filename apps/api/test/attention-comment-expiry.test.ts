import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { agentActions, attentionItems } from '@deft/db/schema';
import { documentComments } from '@deft/db/documents';

test('approval expiry clears only hidden comments for newly expired comment actions in the transaction', async (t) => {
  t.after(() => mock.restoreAll());
  const now = new Date('2026-01-03T00:00:00Z');
  const old = new Date('2026-01-01T00:00:00Z');
  const pending = { org_id: 'one', action: 'comment_on_document', approval_status: 'pending', created_at: old };
  const actions = [
    { ...pending, id: 'expired' },
    { ...pending, id: 'fresh', created_at: now },
    { ...pending, id: 'approved', approval_status: 'approved' },
    { ...pending, id: 'other', action: 'create_task' },
  ];
  const hidden = { org_id: 'one', is_deleted: true, body_text: 'Draft', body_json: { type: 'doc', content: [{ type: 'paragraph' }] } };
  const comments = [
    { ...hidden, action_id: 'expired' },
    { ...hidden, action_id: 'expired', is_deleted: false },
    { ...hidden, action_id: 'expired', org_id: 'two' },
    { ...hidden, action_id: 'fresh' },
    { ...hidden, action_id: 'approved' },
    { ...hidden, action_id: 'other' },
  ];
  const preserved = structuredClone(comments.slice(1));

  // Run the real expiry and rejection-cleanup predicates against in-memory rows.
  type Row = Record<string, unknown>;
  type Predicate = (row: Row) => boolean;
  mock.module('drizzle-orm', { namedExports: {
    and: (...conditions: Predicate[]) => (row: Row) => conditions.every((matches) => matches(row)),
    eq: ({ name }: { name: string }, value: unknown) => (row: Row) => row[name] === value,
    isNull: ({ name }: { name: string }) => (row: Row) => row[name] === null,
    lt: ({ name }: { name: string }, value: Date) => (row: Row) => (row[name] as Date) < value,
    notInArray: ({ name }: { name: string }, values: unknown[]) => (row: Row) => !values.includes(row[name]),
    asc: mock.fn(), desc: mock.fn(), ne: mock.fn(), inArray: mock.fn(), sql: mock.fn(),
  } });
  const tx = {
    update(table: unknown) {
      assert.ok(table === agentActions || table === documentComments);
      const rows = table === agentActions ? actions : comments;
      return { set: (patch: Row) => ({
        where: (matches: Predicate) => {
          const changed = rows.filter(matches);
          for (const row of changed) Object.assign(row, patch);
          return { returning: () => changed };
        },
      }) };
    },
  };
  const select = () => ({ from: () => ({ where: () => [] }) });
  function retention(table: unknown) {
    assert.equal(table, attentionItems);
    const where = () => ({ returning: () => [] });
    return { set: () => ({ where }), where };
  }
  function stub(name: string, namedExports: Record<string, unknown>) {
    mock.module(new URL(`../src/lib/${name}.ts`, import.meta.url).href, { namedExports });
  }
  stub('db', { db: {
    transaction: (run: (executor: typeof tx) => Promise<unknown>) => run(tx),
    select, selectDistinct: select, execute: async () => ({ rows: [] }),
    update: (table: unknown) => {
      if (table !== agentActions) return retention(table);
      // External decisions have a separate expiry pass outside the comment transaction.
      return { set: () => ({ where: () => ({ returning: () => [] }) }) };
    },
  } });
  stub('agent-actions', { keepEndedModuleProposalDigests: mock.fn() });
  stub('work-intents', { markWorkIntentsExpiredForActions: mock.fn() });
  stub('attention', { resolveApprovalItemsWithoutReviewer: mock.fn(), resolveAttentionBySource: mock.fn(), transitionAttentionItem: mock.fn() });
  stub('module-action-visibility', { MODULE_WRITE_ACTION_NAMES: [] });
  stub('module-action-terminalization', { terminalizePendingModuleActions: mock.fn() });
  stub('thread-turns', { THREAD_TURN_LIMIT: 50 });
  stub('comment-words', { threadsWithoutTheirWords: mock.fn() });
  stub('employee-thread-follow', { commentFollowUserId: mock.fn() });
  stub('agent-access-hint', { agentAccessNotice: mock.fn(), agentsThatCannotOpen: mock.fn() });
  stub('agent-owner-rule', { ownerOfPersonalAccount: mock.fn() });
  stub('agent-channel-authority', { actionAskerAuthoritySql: mock.fn(), agentMayActOnEventSql: mock.fn(), ASKER_LOST_ACCESS_REASON: 'Access changed' });
  stub('agent-stopped-work', { sweepStoppedAgentWork: mock.fn(async () => 0) });
  stub('lost-room-action-cancellation', { cancelLostRoomActions: mock.fn() });
  stub('agent-document-comment-dispatch', { dispatchMentionedAgentsOnDocumentComment: mock.fn(), extractDocumentCommentAnchorMetadata: mock.fn() });
  stub('document-suggestions', { DOCUMENT_EDIT_ACTION: 'edit_document' });
  stub('document-draft-params', { isDraftTextAction: () => false, scrubDocumentDraftItems: mock.fn(), settledDocumentDraftParamsSql: mock.fn() });
  stub('sheets', { readCurrentSheetAxes: mock.fn() });
  stub('sheet-agent-tools', { resolveSheetCommentA1Target: mock.fn() });
  stub('sheets-flag', { sheetsEnabled: mock.fn() });
  stub('document-access', { documentRoleFor: mock.fn(), roleAtLeast: mock.fn() });
  stub('document-edit-landing', { guestCanOpenDocument: mock.fn() });
  stub('agent-document-write-tools', { liveBlockIds: mock.fn() });
  stub('notification-policy', { createNotificationIfAllowed: mock.fn() });
  stub('notification-types', { asStoredNotificationType: mock.fn() });
  stub('people-visibility', { peopleViewer: mock.fn(), visiblePersonIds: mock.fn() });
  stub('people-visibility-sql', { canSeePerson: mock.fn() });
  stub('legacy-notes', { deftyUserId: mock.fn() });
  stub('agent-action-requester', { actionReviewerSql: mock.fn() });
  stub('document-notices', { deliverNotices: mock.fn(), enqueueDocumentNoticeInTx: mock.fn(), writeNoticeOnce: mock.fn() });

  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  assert.equal((await maintainAttentionSystem(now)).expired, 2);
  assert.deepEqual(actions.map((row) => row.approval_status), ['expired', 'pending', 'approved', 'expired']);
  assert.equal(comments[0]!.body_text, '');
  assert.deepEqual(comments[0]!.body_json, { type: 'doc', content: [] });
  assert.equal(comments[0]!.is_deleted, true);
  assert.deepEqual(comments.slice(1), preserved);
});

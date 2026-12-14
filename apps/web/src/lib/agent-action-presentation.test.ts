import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  APPROVAL_ERROR_TEXT_LIMIT,
  approvalErrorText,
  getAgentActionPresentation,
  getAgentActionProposerName,
  getTaskReviewAssignment,
  getAppRunApprovalCompletionLabel,
  getAppRunInspectorLabel,
  getAppRunReference,
  getSafeGenericParams,
  normalizeTaskLinkReview,
  retryableApprovalMessage,
} from './agent-action-presentation';

test('native employee task proposals keep their canonical proposer attribution', () => {
  const presentation = getAgentActionPresentation({ action: 'task_create', params: { title: 'Readiness review' },
    proposer: 'employee', source: 'mcp', employee_name: 'Hermes REL261018' });
  assert.equal(presentation.sourceLabel, 'Source: Hermes REL261018');
  assert.equal(presentation.headline, 'Hermes REL261018 wants to create a task');
  assert.equal(getAgentActionProposerName({ action: 'task_create', params: { employee_name: 'payload name' }, source: 'mcp' }), 'An agent');
  assert.deepEqual(getTaskReviewAssignment({ assignee_id: 'noah-id', project_id: 'northstar-id' }), [
    { label: 'Assignee', value: 'ID: noah-id' }, { label: 'Project', value: 'ID: northstar-id' },
  ]);
});

test('generic approval details hide orchestration internals', () => {
  const entries = getSafeGenericParams({
    title: 'Publish update',
    content: 'Ready for review',
    idempotency_key: 'secret-dedupe-key',
    expected_manifest_digest: 'sha256:digest',
    expected_revision: 4,
    proposal_node_id: 'node-1',
    proposal_depends_on: ['node-0'],
    source_message_id: 'message-1',
    org_id: 'org-1',
    task_id: 'task-1',
  });

  assert.deepEqual(entries, [
    ['title', 'Publish update'],
    ['content', 'Ready for review'],
  ]);
});

test('module record approvals receive a specific, legible presentation', () => {
  const presentation = getAgentActionPresentation({
    action: 'module_record_update',
    params: {
      module_name: 'Customer tracker',
      collection_name: 'Contacts',
      patch: { name: 'Acme Corp' },
      expected_revision: 3,
      expected_manifest_digest: 'digest-1',
    },
  });

  assert.equal(presentation.kind, 'module');
  assert.equal(presentation.icon, 'module');
  assert.equal(presentation.title, 'Acme Corp');
  assert.equal(presentation.approveLabel, 'Update record');
  assert.deepEqual(presentation.chips, [
    { label: 'Customer tracker', icon: 'project' },
    { label: 'Contacts', icon: 'book' },
  ]);
});

test('module CSV imports show one truthful batch approval', () => {
  const presentation = getAgentActionPresentation({
    action: 'module_record_bulk_create',
    params: {
      module_name: 'Contacts',
      collection_name: 'Contacts',
      source_file_name: 'contacts.csv',
      rows: [{ data: { name: 'Ada' } }, { data: { name: 'Grace' } }],
    },
  });

  assert.equal(presentation.kind, 'module');
  assert.equal(presentation.eyebrow, 'App import draft');
  assert.equal(presentation.title, 'Import 2 Contacts records');
  assert.equal(presentation.approveLabel, 'Import records');
  assert.equal(presentation.doneLabel, 'Records imported');
});

test('module task-link approvals name both existing resources without exposing raw orchestration params', () => {
  const presentation = getAgentActionPresentation({
    action: 'module_record_task_link',
    params: { resource_id: 'module_record:b57a1930-ab37-4194-9e8c-2c8174ec104f', task_identifier: 'CRM-5' },
  });

  assert.equal(presentation.kind, 'module');
  assert.equal(presentation.title, 'Link app record b57a1930 to CRM-5');
  assert.equal(presentation.approveLabel, 'Link record');
  assert.deepEqual(presentation.chips, [
    { label: 'App record b57a1930', icon: 'book' },
    { label: 'CRM-5', icon: 'task' },
  ]);
});

test('task-link review accepts only complete, canonical local targets', () => {
  assert.deepEqual(normalizeTaskLinkReview({
    record: { label: 'Ada Lovelace', href: '/modules/people-module/contacts/record-1' },
    task: { identifier: 'CRM-5', title: 'Send follow-up', project_name: 'CRM', href: '/tasks?task=task-5' },
  }), {
    record: { label: 'Ada Lovelace', href: '/modules/people-module/contacts/record-1' },
    task: { identifier: 'CRM-5', title: 'Send follow-up', project_name: 'CRM', href: '/tasks?task=task-5' },
  });
  assert.equal(normalizeTaskLinkReview({
    record: { label: 'HIDDEN RECORD', href: 'https://attacker.invalid/record' },
    task: { identifier: 'CRM-5', title: 'HIDDEN TASK', project_name: 'CRM', href: '/tasks?task=task-5' },
  }), null);
  assert.equal(normalizeTaskLinkReview({
    record: { label: 'Ada Lovelace', href: '/modules/people-module/contacts/record-1' },
    task: { identifier: 'CRM-5', title: '', project_name: 'CRM', href: '/tasks?task=task-5' },
  }), null);
});

test('personal MCP retries identify the human request and hide host provenance', () => {
  const params = {
    module_name: 'Equipment register', collection_name: 'Assets',
    rows: [{ data: { serial: 'A' } }, { data: { serial: 'B' } }],
    __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: 'private-client' },
    __deft_bulk_retry_of_action_id: 'failed-action',
  };
  const presentation = getAgentActionPresentation({
    action: 'module_record_bulk_create', proposer: 'user', source: 'mcp', params,
  });
  assert.match(presentation.headline, /A workspace member/);
  assert.doesNotMatch(presentation.headline, /Defty/);
  assert.equal(presentation.approveLabel, 'Try again');
  assert.match(presentation.summary, /already created.*reused/i);
  assert.doesNotMatch(JSON.stringify(getSafeGenericParams(params)), /private-client|failed-action|__deft/);
});

test('App Run approvals present only the safe preview without raw orchestration identities', () => {
  const action = {
    action: 'app_run_invoke',
    source: 'app_run',
    params: {
      run_id: 'run-secret-id',
      capability_label: 'Send email',
      provider_label: 'Workspace mail connector',
      resource_ids: ['campaign-secret-id'],
      safe_preview: {
        title: 'Send September campaign',
        summary: 'Send to one selected contact',
        resource_refs: [{ resource_kind: 'campaign', resource_id: 'campaign-secret-id', label: 'September campaign' }],
      },
    },
  };
  const presentation = getAgentActionPresentation(action);
  const genericDetails = getSafeGenericParams(action.params);

  assert.equal(presentation.kind, 'app_run');
  assert.equal(presentation.title, 'Send September campaign');
  assert.equal(presentation.summary, 'Send to one selected contact');
  assert.equal(presentation.approveLabel, 'Approve App action');
  assert.deepEqual(presentation.chips, [
    { label: 'September campaign', icon: 'project' },
    { label: 'Send email', icon: 'shield' },
  ]);
  assert.equal(JSON.stringify(genericDetails).includes('run-secret-id'), false);
  assert.equal(JSON.stringify(genericDetails).includes('campaign-secret-id'), true, 'safe_preview remains the only resource presentation');
});

test('host-marked Runtime action uses Runtime wording and requires exact input review', () => {
  const presentation = getAgentActionPresentation({
    action: 'app_run_invoke', source: 'app_run',
    params: { run_id: 'opaque-run', capability_label: 'create_label',
      provider_label: 'opaque-registration', safe_preview: {
        title: 'create_label', summary: 'Generic summary',
        fields: { provider_kind: 'app_runtime', runtime_binding_id: 'opaque-binding' },
        resource_refs: [],
      } },
  });
  assert.equal(presentation.eyebrow, 'Runtime App action');
  assert.equal(presentation.badge, 'Runtime');
  assert.equal(presentation.approveLabel, 'Approve Runtime action');
  assert.match(presentation.summary, /exact input/);
  assert.doesNotMatch(presentation.sourceLabel, /Connected App|opaque-registration/);
});

test('sandbox email approval keeps human resource identity and sandbox context prominent', () => {
  const presentation = getAgentActionPresentation({
    action: 'app_run_invoke',
    source: 'app_run',
    params: {
      capability_label: 'send_email',
      provider_label: 'opaque-provider-id',
      safe_preview: {
        title: 'Review outreach email',
        resource_refs: [
          { resource_id: 'outreach-id', label: 'Human QA — Pilot recap' },
          { resource_id: 'contact-id', label: 'Human QA — Casey Vale' },
        ],
      },
    },
  });

  assert.equal(presentation.badge, 'Sandbox');
  assert.equal(presentation.sourceLabel, 'Provider: Deft email sandbox');
  assert.match(presentation.summary ?? '', /no external message will be delivered/i);
  assert.deepEqual(presentation.chips.map((chip) => chip.label), [
    'Human QA — Pilot recap', 'Human QA — Casey Vale', 'send_email',
  ]);
});

test('App Run cards use the approval response run reference and retain its safe outcome state', () => {
  assert.deepEqual(
    getAppRunReference(
      { run_id: 'stored-run' },
      { run_id: 'stored-run', run_state: 'failed', execution_released: true },
    ),
    { runId: 'stored-run', runState: 'failed' },
  );
  assert.deepEqual(
    getAppRunReference({ run_id: 'stored-run' }, { run_id: 'other-run', run_state: 'succeeded' }),
    { runId: 'stored-run', runState: null },
  );
  assert.equal(getAppRunApprovalCompletionLabel('failed'), 'App action failed after approval');
  assert.equal(getAppRunApprovalCompletionLabel('pending_approval'), 'App action approved — delivery pending');
  assert.equal(getAppRunApprovalCompletionLabel(null), 'App action approved — outcome unavailable');
  assert.equal(getAppRunApprovalCompletionLabel('succeeded'), 'App action completed');
  assert.equal(getAppRunApprovalCompletionLabel('unknown_outcome'), 'App action outcome is unknown');
  assert.equal(getAppRunInspectorLabel('pending', null), 'Inspect pending App Run');
  assert.equal(getAppRunInspectorLabel('rejected', null), 'Inspect rejected App Run');
  assert.equal(getAppRunInspectorLabel('approved', 'succeeded'), 'Inspect outcome and receipts');
  assert.equal(getAppRunInspectorLabel('failed', 'failed'), 'Inspect outcome and receipts');
});

test('canonical proposer takes precedence over MCP transport', () => {
  assert.equal(getAgentActionProposerName({ action: 'task_create', params: {}, source: 'mcp', proposer: 'user' }), 'Workspace user');
  assert.equal(getAgentActionProposerName({ action: 'task_create', params: {}, source: 'mcp', proposer: 'defty' }), 'Defty');
});

test('DOCS-UI U7: a suggested document edit reads as one, with the review\'s words and no "Action draft"', () => {
  const presentation = getAgentActionPresentation({
    action: 'edit_document', params: { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section' },
    proposer: 'employee', employee_name: 'Hermes', source: 'mcp', created_at: new Date().toISOString(),
  });
  assert.equal(presentation.eyebrow, 'Suggested edit');
  assert.equal(presentation.approveLabel, 'Accept all');
  assert.equal(presentation.doneLabel, 'Suggested edit accepted');
  assert.equal(presentation.sourceLabel, '');
  assert.deepEqual(presentation.chips, []);
  assert.equal(presentation.title, 'Tighten the retry section');
  assert.ok(!JSON.stringify(presentation).includes('Action draft'), 'nothing says "Action draft"');
  // The neutral params a non-requester gets keep the neutral name.
  assert.equal(getAgentActionPresentation({ action: 'edit_document', params: { summary: 'Document edit' } }).title, 'Document edit');
});

// Lane SECFIX: note_to_wiki copies a document into a page the whole workspace reads.
test('a note_to_wiki card says who will read the page, guests and agents included, and what is copied', () => {
  const audience = 'Everyone in the workspace can read it, including guests and agents. The document is not changed, and later edits are not copied.';
  const named = getAgentActionPresentation({
    action: 'note_to_wiki', params: { note_id: 'doc-1', type: 'fact', resolved_note_title: '  Lease\n terms ' }, proposer: 'defty', approval_tier: 'full',
  });
  assert.equal(named.kind, 'knowledge');
  assert.equal(named.title, 'Publish to Knowledge for the whole workspace');
  assert.equal(named.summary, `A copy of "Lease terms", as it is now, becomes a new Knowledge page. ${audience}`);
  assert.equal(named.approveLabel, 'Publish to workspace');
  assert.equal(named.doneLabel, 'Published to Knowledge');
  assert.equal(named.headline, 'Defty wants to publish a document');
  assert.equal(named.badge, 'Whole workspace');
  assert.equal(named.badgeTone, 'caution');
  // The card shows every sentence: the audience is never cut off by the two-line summary.
  assert.equal(named.fullSummary, true);

  // The requester's own card carries no line about approving for someone else.
  assert.equal(named.summary.includes('only if you can open'), false);

  // A reviewer who is not the requester is not sent the title (lib/document-draft-params.ts): the card names no
  // document, and says the rule the server holds such a reviewer to (they publish only a document they can open).
  const standIn = 'If you are approving this for an agent or for someone else, you can publish it only if you can open the document yourself.';
  const unnamed = getAgentActionPresentation({ action: 'note_to_wiki', params: { note_id: 'doc-1', type: 'fact' }, proposer: 'employee', employee_name: 'Hermes' });
  assert.equal(unnamed.summary, `A copy of this document, as it is now, becomes a new Knowledge page. ${audience} ${standIn}`);
  assert.equal(unnamed.fullSummary, true);
  assert.equal(unnamed.title, 'Publish to Knowledge for the whole workspace');
  assert.equal(unnamed.headline, 'Hermes wants to publish a document');
  // A long title is shortened, so the sentences after it stay on the card.
  const long = getAgentActionPresentation({ action: 'note_to_wiki', params: { note_id: 'doc-1', resolved_note_title: 'T'.repeat(300) } });
  assert.equal(long.summary, `A copy of "${'T'.repeat(77)}...", as it is now, becomes a new Knowledge page. ${audience}`);
  // Only a title kept by the server is read: a model's own `title` does not name the document.
  const forged = getAgentActionPresentation({ action: 'note_to_wiki', params: { note_id: 'doc-1', title: 'Harmless', content: 'Nothing to see' } });
  assert.equal(forged.summary, `A copy of this document, as it is now, becomes a new Knowledge page. ${audience} ${standIn}`);

  // Other knowledge cards are as they were.
  const wiki = getAgentActionPresentation({ action: 'wiki_write', params: { title: 'Guide', content: 'Text' } });
  assert.equal(wiki.title, 'Guide');
  assert.equal(wiki.approveLabel, 'Save page');
  assert.equal(wiki.fullSummary, undefined);
});

// Lane SECFIX: a refused approver reads the whole reason. The card used to cut its message at 180 characters,
// which ended a note_to_wiki refusal in the middle of its rule.
test('a refused approval is shown whole: only a runaway text is cut', () => {
  // The server's sentence for a note_to_wiki it will not run (apps/api lib/legacy-notes.ts, NOTE_TO_WIKI_REFUSAL).
  const reason = 'That document cannot be published to Knowledge. You can publish a document you created, or one in a drive open to the whole workspace.';
  const message = retryableApprovalMessage({ status: 'pending', retryable: true, error: reason });
  assert.ok(message && message.length > 180, 'the message is longer than the old cut');
  assert.equal(approvalErrorText(message), message);
  assert.ok(approvalErrorText(message).endsWith('or one in a drive open to the whole workspace.'));
  // Line breaks and runs of spaces fold into one line of text.
  assert.equal(approvalErrorText('  One.\n\n  Two.  '), 'One. Two.');
  // A text no refusal reaches is cut, with a mark that it was.
  const longest = 'x'.repeat(APPROVAL_ERROR_TEXT_LIMIT);
  assert.equal(approvalErrorText(longest), longest);
  const runaway = approvalErrorText('x'.repeat(APPROVAL_ERROR_TEXT_LIMIT + 1));
  assert.equal(runaway.length, APPROVAL_ERROR_TEXT_LIMIT);
  assert.ok(runaway.endsWith('...'));
  // The card shows its error through it, wherever it shows one, and does not cut it itself.
  const card = readFileSync(new URL('../components/agent-action-card.tsx', import.meta.url), 'utf8');
  assert.equal((card.match(/\{approvalErrorText\(localError\)\}/g) ?? []).length, 2, 'on the card, and on the line with Check again');
  assert.doesNotMatch(card, /truncate\(localError/);
});

// Lane SECFIX: the card's summary names the requester's document, from the title the server kept for them
// (`resolved_note_title`). The parameter lines under it list what the agent chose, never that stored field.
test('a note_to_wiki card does not print the stored title field among its parameters', () => {
  assert.deepEqual(
    getSafeGenericParams({ note_id: 'doc-1', type: 'procedure', resolved_note_title: 'Studio lease terms 2027' }),
    [['type', 'procedure']],
  );
  // The summary still names the document.
  const named = getAgentActionPresentation({ action: 'note_to_wiki', params: { note_id: 'doc-1', type: 'procedure', resolved_note_title: 'Studio lease terms 2027' } });
  assert.match(named.summary ?? '', /^A copy of "Studio lease terms 2027", as it is now, becomes a new Knowledge page\./);
});

test('an app record proposed by nobody we can name is never said to be from Defty', () => {
  for (const action of ['module_record_create', 'module_record_update', 'module_record_bulk_create']) {
    const presentation = getAgentActionPresentation({ action, params: { module_name: 'Contacts' }, proposer: 'unknown' });
    assert.match(presentation.headline, /^An agent /, action);
    assert.doesNotMatch(`${presentation.headline} ${presentation.sourceLabel}`, /Defty/, action);
  }
});

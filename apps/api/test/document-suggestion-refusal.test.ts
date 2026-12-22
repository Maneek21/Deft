import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const suggestion = {
  id: 'suggestion', org_id: 'org', document_id: 'document', action_id: 'action',
  asker_user_id: 'asker', status: 'pending', base_revision: 3,
  changed_block_ids: ['block'], proposed_json: {},
};
let refusal: { status: 'error'; code: string; message: string; employeeRefusal?: true };
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    ...await import('../src/lib/db.js'),
    db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [suggestion] }) }) }) },
  },
});
mock.module(new URL('../src/lib/document-access.ts', import.meta.url).href, {
  namedExports: { ...await import('../src/lib/document-access.js'), documentRoleFor: async () => 'edit' },
});
mock.module(new URL('../src/lib/agent-approval-resolver.ts', import.meta.url).href, {
  namedExports: { approveAction: async () => refusal },
});
const { applySuggestion } = await import('../src/lib/document-suggestions.js');

for (const [code, status, message] of [
  ['EMPLOYEE_MISSING', 409, 'Its owner has left. Take it over first.'],
  ['EMPLOYEE_MISSING', 409, 'Robin is paused. An owner or admin can resume it.'],
  ['EMPLOYEE_MISSING', 409, 'This agent was removed. Ask another agent to do this.'],
  ['INVALID_STATE', 409, 'Robin was stopped. Ask the workspace owner to restart it.'],
  ['FORBIDDEN', 403, 'This tool is disabled for Robin. Ask an owner or admin to turn it on.'],
] as const) {
  test('applying a suggestion explains the refusal: ' + message, async () => {
    refusal = { status: 'error', code, message, employeeRefusal: true };
    await assert.rejects(applySuggestion({
      orgId: suggestion.org_id, suggestionId: suggestion.id, userId: suggestion.asker_user_id, blockIds: 'all',
    }), { status, code, message });
  });
}

// Approval codes are shared with reviewer checks, execution errors and races.
// A resolver diagnostic must never become the explanation on a suggestion.
for (const [code, diagnostic, status, message] of [
  ['FORBIDDEN', 'only the reviewer of this action may decide it', 403, 'You can no longer act on this suggestion'],
  ['FORBIDDEN', 'The action source is no longer available', 403, 'You can no longer act on this suggestion'],
  ['NOT_AUTHORIZED', 'only the reviewer of this action may decide it', 403, 'You can no longer act on this suggestion'],
  ['NOT_FOUND', 'agent_actions row private-id not found', 404, 'Suggestion not found'],
  ['NOT_REQUESTER', 'review failed', 403, 'Only the person who asked for this edit can review it'],
  ['EMPLOYEE_MISSING', 'queued MCP action has no agent_employee_id', 409, 'This edit cannot be applied right now'],
  ['INVALID_STATE', 'action private-id is not pending', 409, 'This edit cannot be applied right now'],
  ['SUGGESTION_ALREADY_RESOLVING', 'lease unavailable', 409, 'This suggestion is already being applied, or has been settled'],
] as const) {
  test('applying a suggestion keeps the resolver diagnostic private for ' + code + ' (' + diagnostic + ')', async () => {
    refusal = { status: 'error', code, message: diagnostic };
    await assert.rejects(applySuggestion({
      orgId: suggestion.org_id, suggestionId: suggestion.id, userId: suggestion.asker_user_id, blockIds: 'all',
    }), { status, code: code === 'NOT_AUTHORIZED' ? 'FORBIDDEN' : code, message });
  });
}

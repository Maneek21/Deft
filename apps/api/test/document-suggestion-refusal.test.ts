import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const suggestion = {
  id: 'suggestion', org_id: 'org', document_id: 'document', action_id: 'action',
  asker_user_id: 'asker', status: 'pending', base_revision: 3,
  changed_block_ids: ['block'], proposed_json: {},
};
let refusal: { status: 'error'; code: string; message: string };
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
  ['SUGGESTION_ALREADY_RESOLVING', 409, 'This suggestion is already being applied, or has been settled'],
] as const) {
  test('applying a suggestion explains the refusal: ' + message, async () => {
    refusal = { status: 'error', code, message };
    await assert.rejects(applySuggestion({
      orgId: suggestion.org_id, suggestionId: suggestion.id, userId: suggestion.asker_user_id, blockIds: 'all',
    }), { status, code, message });
  });
}

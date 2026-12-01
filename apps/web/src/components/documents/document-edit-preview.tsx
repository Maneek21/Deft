'use client';

// What stays of M9's approval-card preview of an agent's suggested document
// edit (spec 5.7) after DOCS-UI U7, which moved the card's before and after,
// and its refusal handling, into DocumentSuggestionCard
// (document-suggestion-card.tsx):
// - NEUTRAL_DOCUMENT_EDIT, the name an edit gets for anyone but its asker
//   (rule C4, as the server's document-draft-params.ts gives it);
// - neutralDocumentEditParams, the ids-only params AgentActionCard falls back
//   to once the review route refuses the viewer (fix round 2, I1);
// - BlockChange, a compatibility name for ChangeRow.

// Compatibility name for callers until the review surfaces migrate.
export { ChangeRow as BlockChange } from './change-row';

/** The neutral name of an edit, as the server gives anyone but the asker (C4, document-draft-params.ts). */
export const NEUTRAL_DOCUMENT_EDIT = 'Document edit';

/** An edit_document action's params with its private summary replaced by the neutral name: ids only (fix round 2, I1). */
export function neutralDocumentEditParams(params: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof params.document_id === 'string' ? { document_id: params.document_id } : {}),
    ...(typeof params.suggestion_id === 'string' ? { suggestion_id: params.suggestion_id } : {}),
    summary: NEUTRAL_DOCUMENT_EDIT,
  };
}

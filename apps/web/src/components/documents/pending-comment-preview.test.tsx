import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { AuthContext } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';

// 6b final review I1: an agent's comment on a document (comment_on_document)
// keeps only ids on its action (rule C4), so the approval card reads the
// words from GET /api/agent/actions/:id/comment-preview, which answers only
// the person who asked, while they can open the document. Here the answer
// sits in SWR's fallback and nothing is fetched.

const SCOPE = 'org-1:user-sam:session-a:0';
const PREVIEW_KEY = sessionSWRKey(SCOPE, '/api/agent/actions/act-c/comment-preview')!;
const PREVIEW = {
  comment: {
    document: { id: 'doc-1', title: 'Retry policy' },
    block_id: 'b1',
    quote: 'Retries stop after five attempts',
    body_json: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Please tighten the retry wording for ' },
      { type: 'nativeMention', attrs: { kind: 'person', id: 'u-mia', label: 'Stored Name' } },
      { type: 'text', text: ' before Friday.' },
    ] }] },
  },
};

const action = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'act-c', action: 'comment_on_document', approval_status: 'pending', status: 'pending', approval_tier: 'quick', proposer: 'defty',
  params: { document_id: 'doc-1', block_id: 'b1', comment_id: 'c-1' }, created_at: new Date().toISOString(), ...extra,
});

function render(card: AgentAction, variant: 'review' | 'compact'): string {
  const auth = { user: { id: 'user-sam', name: 'Sam' }, org: { id: 'org-1' }, sessionCacheScope: SCOPE } as never;
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth },
    createElement(SWRConfig, { value: { fallback: { [PREVIEW_KEY]: PREVIEW }, provider: () => new Map() } },
      createElement(AgentActionCard, { action: card, variant, onApprove: () => undefined, onReject: () => undefined }))));
}

const readable = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('6b final review I1: the card shows the requester the comment it would add, where, before they approve it', () => {
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(action({ viewer_can_approve: true, viewer_can_reject: true }), variant);
    const text = readable(markup);
    assert.match(markup, /aria-label="Comment to add"/, `${variant}: the preview section`);
    assert.match(text, /Please tighten the retry wording for/, `${variant}: the proposed words`);
    assert.match(text, /before Friday\./, `${variant}: all of them`);
    assert.match(text, /Retry policy/, `${variant}: the document it goes on`);
    assert.match(text, /Retries stop after five attempts/, `${variant}: the text it is on`);
    // A mention is the authorised chip (resolved in the browser), never a name stored in the body.
    assert.doesNotMatch(text, /Stored Name/, `${variant}: no stored name`);
  }
});

test('6b final review I1: a viewer who doesn\'t review it sees no comment text and no title, even with an answer cached', () => {
  for (const variant of ['review', 'compact'] as const) {
    const text = readable(render(action({ viewer_can_approve: false, viewer_can_reject: false }), variant));
    assert.doesNotMatch(text, /Please tighten the retry wording/, `${variant}: no words`);
    assert.doesNotMatch(text, /Retry policy/, `${variant}: no title`);
    assert.doesNotMatch(text, /Retries stop after five attempts/, `${variant}: no quote`);
  }
});

test('6b final review I1: once the action is settled the card reads no preview', () => {
  const text = readable(render(action({ approval_status: 'approved', status: 'approved', viewer_can_approve: true }), 'review'));
  assert.doesNotMatch(text, /Please tighten the retry wording/);
});

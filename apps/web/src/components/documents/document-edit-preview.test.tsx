import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { AuthContext } from '@/lib/auth-context';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { documentSuggestionKey } from './document-keys';
import type { SuggestionReview } from '@/lib/suggestion-review';

// The approval card for an agent's suggested document edit (spec 5.7: "The
// approval card in chat and the inbox shows the before and after, and links
// to the review"; plan Task M9). Each changed block's before and after come
// from M6's review route, GET /api/documents/:id/suggestions/:sid, which
// answers only the person who asked (403 NOT_REQUESTER, or 404, to anyone
// else), so no one else's card ever holds document text.

const SCOPE = 'org-1:user-sam:session-a:0';
const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const REVIEW: SuggestionReview = {
  id: 'sug-1', status: 'pending', asker: { id: 'user-sam', name: 'Sam' }, revision: 4, summary: 'Tighten the retry section',
  created_at: '2026-11-30T10:00:00.000Z', expires_at: '2026-12-14T10:00:00.000Z',
  blocks: [
    { block_id: 'b1', before: paragraph('b1', 'Retries stop after five attempts or two minutes'), after: paragraph('b1', 'Retries stop after three attempts'), conflict: false },
    { block_id: 'b2', before: null, after: paragraph('b2', 'Every failed attempt is logged'), conflict: false },
    { block_id: 'b3', before: paragraph('b3', 'An outdated note'), after: null, conflict: true },
  ],
};

const action = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'act-1', action: 'edit_document', approval_status: 'pending', status: 'pending', approval_tier: 'quick',
  params: { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section' }, created_at: new Date().toISOString(), ...extra,
});

function render(card: AgentAction, variant: 'review' | 'compact', review: SuggestionReview | null = REVIEW): string {
  const fallback = review ? { [documentSuggestionKey(SCOPE, 'doc-1', 'sug-1')!]: { suggestion: review } } : {};
  const auth = { user: { id: 'user-sam', name: 'Sam' }, org: { id: 'org-1' }, sessionCacheScope: SCOPE } as never;
  const tree: ReactNode = createElement(AgentActionCard, { action: card, variant, onApprove: () => undefined, onReject: () => undefined });
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth },
    createElement(SWRConfig, { value: { fallback, provider: () => new Map() } }, tree)));
}

const readable = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('the approval card for an edit shows each block\'s before and after and links to the review', () => {
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(action(), variant);
    const text = readable(markup);
    assert.match(text, /Retries stop after five attempts or two minutes/, `${variant}: the changed block before`);
    assert.match(text, /Retries stop after three attempts/, `${variant}: and after`);
    assert.match(text, /Every failed attempt is logged/, `${variant}: an added block`);
    assert.match(text, /An outdated note/, `${variant}: a removed block`);
    assert.match(text, /Changed since/, `${variant}: a conflict is marked`);
    assert.match(markup, /<a [^>]*href="\/d\/doc-1\?review=sug-1"[^>]*>[^<]*Review in document/, `${variant}: the review link`);
    // Before is struck through and after is marked as inserted.
    assert.match(markup, /<del[^>]*>[\s\S]*?Retries stop after five attempts or two minutes[\s\S]*?<\/del>/);
    assert.match(markup, /<ins[^>]*>[\s\S]*?Retries stop after three attempts[\s\S]*?<\/ins>/);
  }
});

test('fix round 1 (I3): the card shows every changed block\'s before and after, in a scrolling area, in both variants', () => {
  const many: SuggestionReview = {
    ...REVIEW,
    blocks: Array.from({ length: 7 }, (_, i) => ({
      block_id: `m${i}`, before: paragraph(`m${i}`, `Old line ${i + 1}`), after: paragraph(`m${i}`, `New line ${i + 1}`), conflict: false,
    })),
  };
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(action(), variant, many);
    for (let i = 1; i <= 7; i += 1) {
      assert.match(markup, new RegExp(`<del[^>]*>[\\s\\S]*?Old line ${i}</span></del>`), `${variant}: block ${i} before`);
      assert.match(markup, new RegExp(`<ins[^>]*>[\\s\\S]*?New line ${i}</span></ins>`), `${variant}: block ${i} after`);
    }
    assert.doesNotMatch(readable(markup), /more change/, `${variant}: nothing is hidden behind a count`);
    assert.match(markup, /<ol[^>]*overflow-y-auto/, `${variant}: the list scrolls rather than growing the card`);
  }
});

test('someone who may not review the edit gets no document text and no review link, and nothing is shown before the review loads', () => {
  const other = action({ viewer_can_approve: false, viewer_can_reject: false });
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(other, variant);
    for (const phrase of ['five attempts', 'three attempts', 'failed attempt', 'outdated note']) assert.ok(!markup.includes(phrase), `${variant}: no ${phrase}`);
    assert.ok(!markup.includes('?review='), `${variant}: no review link`);
  }
  const loading = readable(render(action(), 'review', null));
  assert.match(loading, /Loading the changes/);
  assert.ok(!loading.includes('three attempts'));
  // An action that isn't a document edit has no preview.
  const task = readable(render(action({ action: 'create_task', params: { title: 'Ship it' } }), 'review'));
  assert.ok(!task.includes('Review in document'));
});

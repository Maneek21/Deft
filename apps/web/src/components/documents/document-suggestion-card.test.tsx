import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { AuthContext } from '@/lib/auth-context';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { DocumentSuggestionCard } from './document-suggestion-card';
import { documentKey, documentSuggestionKey } from './document-keys';
import type { SuggestionReview } from '@/lib/suggestion-review';

// The approval card for an agent's suggested document edit (spec 5.7; plan
// Task M9; DOCS-UI U7, design 3.9), in chat (`compact`) and the Inbox
// (`review`). Its changes come from M6's review route, GET
// /api/documents/:id/suggestions/:sid, and its document title from GET
// /api/documents/:id; both are read only for the requester (rule C4), so
// here they sit in SWR's fallback and nothing is fetched.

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
const DOCUMENT = { id: 'doc-1', title: 'Retry policy' };

const action = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'act-1', action: 'edit_document', approval_status: 'pending', status: 'pending', approval_tier: 'quick',
  proposer: 'employee', employee_name: 'Hermes', source: 'mcp',
  params: { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section' }, created_at: new Date().toISOString(), ...extra,
});

function fallbackFor(review: SuggestionReview | null) {
  return review ? {
    [documentSuggestionKey(SCOPE, 'doc-1', 'sug-1')!]: { suggestion: review },
    [documentKey(SCOPE, 'doc-1')!]: { document: DOCUMENT },
  } : {};
}

function wrap(tree: ReactNode, review: SuggestionReview | null): string {
  const auth = { user: { id: 'user-sam', name: 'Sam' }, org: { id: 'org-1' }, sessionCacheScope: SCOPE } as never;
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth },
    createElement(SWRConfig, { value: { fallback: fallbackFor(review), provider: () => new Map() } }, tree)));
}

function render(card: AgentAction, variant: 'review' | 'compact', review: SuggestionReview | null = REVIEW): string {
  return wrap(createElement(AgentActionCard, { action: card, variant, onApprove: () => undefined, onReject: () => undefined }), review);
}

function renderCard(props: { error?: string | null; busy?: boolean; canReview?: boolean; variant?: 'review' | 'compact' }): string {
  const noop = async () => undefined;
  return wrap(createElement(DocumentSuggestionCard, {
    action: { id: 'act-1', action: 'edit_document', params: { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section' }, created_at: new Date().toISOString() },
    variant: props.variant ?? 'compact', canReview: props.canReview ?? true, scope: SCOPE, busy: props.busy ?? false,
    error: props.error ?? null, onAcceptAll: noop, onReject: noop, onPartiallyAccepted: () => undefined, onRefused: () => undefined,
  }), REVIEW);
}

const readable = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
/** The opening tag of the button whose text is `label`. */
const buttonTag = (markup: string, label: string) => {
  const match = markup.match(new RegExp(`<button[^>]*>(?:(?!</button>)[\\s\\S])*?${label}(?:(?!</button>)[\\s\\S])*?</button>`));
  assert.ok(match, `a ${label} button`);
  return match[0].slice(0, match[0].indexOf('>') + 1);
};

test('U7: the requester\'s card says who suggests it and who asked, the summary, where, and each change before and after, with the review link', () => {
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(action(), variant);
    const text = readable(markup);
    assert.match(text, /Hermes suggests a change\. You asked, /, `${variant}: who, and who asked`);
    assert.match(text, /Tighten the retry section/, `${variant}: the summary`);
    assert.match(text, /In Retry policy/, `${variant}: where`);
    assert.match(text, /Retries stop after five attempts or two minutes/, `${variant}: the changed block before`);
    assert.match(text, /Retries stop after three attempts/, `${variant}: and after`);
    assert.match(text, /Every failed attempt is logged/, `${variant}: an added block`);
    assert.match(text, /An outdated note/, `${variant}: a removed block`);
    assert.match(text, /Changed since/, `${variant}: a conflict is marked`);
    assert.match(markup, /<a [^>]*href="\/d\/doc-1\?review=sug-1"[^>]*>[^<]*Review in document/, `${variant}: the review link`);
    assert.match(markup, /<del[^>]*>[\s\S]*?Retries stop after five attempts or two minutes[\s\S]*?<\/del>/);
    assert.match(markup, /<ins[^>]*>[\s\S]*?Retries stop after three attempts[\s\S]*?<\/ins>/);
    assert.equal((markup.match(/type="checkbox"/g) ?? []).length, 3, `${variant}: one checkbox per change`);
    assert.equal((markup.match(/<time /g) ?? []).length, 1, `${variant}: one time`);
    assert.match(text, /Accept all/);
    assert.match(text, /Reject/);
    for (const gone of [/Action\s+draft/i, /Source:/, /Dismiss/, /Details/, /Needs approval/]) {
      assert.doesNotMatch(text, gone, `${variant}: no ${gone}`);
    }
    assert.equal((text.match(/Tighten the retry section/g) ?? []).length, 1, `${variant}: the summary is said once`);
  }
});

test('fix round 1 (I3), U7: the card shows the first three changes, then "Show 4 more", and its main button opens them before it accepts anything', () => {
  const many: SuggestionReview = {
    ...REVIEW,
    blocks: Array.from({ length: 7 }, (_, i) => ({
      block_id: `m${i}`, before: paragraph(`m${i}`, `Old line ${i + 1}`), after: paragraph(`m${i}`, `New line ${i + 1}`), conflict: false,
    })),
  };
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(action(), variant, many);
    for (let i = 1; i <= 3; i += 1) {
      assert.match(markup, new RegExp(`<del[^>]*>[\\s\\S]*?Old line ${i}</span></del>`), `${variant}: block ${i} before`);
      assert.match(markup, new RegExp(`<ins[^>]*>[\\s\\S]*?New line ${i}</span></ins>`), `${variant}: block ${i} after`);
    }
    assert.ok(!markup.includes('Old line 4'), `${variant}: the fourth waits behind "Show more"`);
    assert.match(readable(markup), /Show 4 more/, `${variant}: says how many more`);
    buttonTag(markup, 'Review');
    assert.doesNotMatch(readable(markup), /Accept all/, `${variant}: nothing to accept before all seven were shown`);
    assert.doesNotMatch(markup, /overflow-y-auto/, `${variant}: no small box to scroll inside (170)`);
  }
});

test('someone who may not review the edit gets the neutral name and "Waiting for review": no document text, no title, no controls, no review link', () => {
  const other = action({ viewer_can_approve: false, viewer_can_reject: false });
  for (const variant of ['review', 'compact'] as const) {
    const markup = render(other, variant);
    const text = readable(markup);
    for (const phrase of ['five attempts', 'three attempts', 'failed attempt', 'outdated note', 'Tighten the retry section', 'Retry policy', 'Hermes']) {
      assert.ok(!text.includes(phrase), `${variant}: no ${phrase}`);
    }
    assert.match(text, /Document edit/, `${variant}: the neutral name`);
    assert.match(text, /Waiting for review/, `${variant}: says it waits`);
    assert.ok(!markup.includes('?review='), `${variant}: no review link`);
    assert.ok(!markup.includes('type="checkbox"'), `${variant}: no checkbox`);
    assert.ok(!markup.includes('<button'), `${variant}: no button`);
  }
  const loading = readable(render(action(), 'review', null));
  assert.match(loading, /Loading the changes/);
  assert.ok(!loading.includes('three attempts'));
  // An action that isn't a document edit has no suggestion card.
  const task = readable(render(action({ action: 'create_task', params: { title: 'Ship it' } }), 'review'));
  assert.ok(!task.includes('Review in document'));
  assert.ok(!task.includes('Suggested edit'));
});

test('U7 (P5): an error shows as an alert with the buttons still enabled, so the person can try again; busy disables them', () => {
  for (const variant of ['review', 'compact'] as const) {
    const failed = renderCard({ error: 'Approval failed.', variant });
    assert.match(failed, /role="alert"[^>]*>[\s\S]*?Approval failed\./, `${variant}: the alert`);
    assert.doesNotMatch(buttonTag(failed, 'Accept all'), /disabled/, `${variant}: Accept all stays enabled`);
    assert.doesNotMatch(buttonTag(failed, 'Reject'), /disabled/, `${variant}: Reject stays enabled`);
    const long = renderCard({ error: 'x'.repeat(400), variant });
    assert.ok(!long.includes('x'.repeat(181)), `${variant}: at most 180 characters`);

    const busy = renderCard({ busy: true, variant });
    assert.match(buttonTag(busy, 'Accept all'), /disabled/, `${variant}: busy disables Accept all`);
    assert.match(buttonTag(busy, 'Reject'), /disabled/, `${variant}: and Reject`);
    assert.doesNotMatch(busy, /role="alert"/, `${variant}: no alert without an error`);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SuggestionBanner } from './suggestion-banner';
import type { SuggestionList } from '@/lib/suggestion-review';
import { namesWithDefty } from '@/lib/collab-people';

// The document page's suggestion banner (spec 5.7, mockup 2; plan Task M9):
// only the person who asked for the edit sees "{agent} has {N} suggested
// changes for you · Review". GET /api/documents/:id/suggestions gives each
// viewer their own pending suggestions in `mine` and everyone else's only as
// a count and a name in `others`; other people see the suggestion as pending.

const NAMES = new Map([['u-defty', 'Defty'], ['u-sam', 'Sam'], ['u-bot', 'Release bot']]);
const mine = (id: string, agent: string, blocks: number) => ({
  id, status: 'pending', summary: 'Tighten the retry section', created_at: '2026-11-30T10:00:00.000Z',
  expires_at: '2026-12-14T10:00:00.000Z', block_count: blocks, agent_user_id: agent,
});

function text(list: SuggestionList | undefined, names: ReadonlyMap<string, string> = NAMES): string {
  return renderToStaticMarkup(createElement(SuggestionBanner, { suggestions: list, names, onReview: () => {} }))
    .replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

test('the banner renders only when the viewer is the asker', () => {
  // The asker: their own suggestion is in `mine`.
  const asker = text({ mine: [mine('s1', 'u-defty', 2)], others: [] });
  assert.match(asker, /Defty has 2 suggested changes for you/);
  assert.match(asker, /Review/);

  // Someone else who can open the document: no banner and no Review, only that it is pending, with the asker's name as the server gave it.
  const other = text({ mine: [], others: [{ pending: 1, asker_name: 'Sam' }] });
  assert.doesNotMatch(other, /suggested changes for you|Review/);
  assert.match(other, /1 suggested edit is waiting for Sam's review/);
  assert.match(text({ mine: [], others: [{ pending: 2, asker_name: 'A collaborator' }] }), /2 suggested edits are waiting for A collaborator's review/);

  // Nothing pending, or nothing loaded yet: nothing at all.
  assert.equal(text({ mine: [], others: [] }), '');
  assert.equal(text(undefined), '');
});

test('the banner names the agent through the viewer\'s own members list, "An agent" when hidden, and counts every change', () => {
  assert.match(text({ mine: [mine('s1', 'u-defty', 2), mine('s2', 'u-defty', 3)], others: [] }), /Defty has 5 suggested changes for you/);
  assert.match(text({ mine: [mine('s1', 'u-hidden', 1)], others: [] }), /An agent has 1 suggested change for you/);
  assert.match(text({ mine: [mine('s1', 'u-defty', 1), mine('s2', 'u-bot', 1)], others: [] }), /Agents have 2 suggested changes for you/);
  // An older server without agent_user_id still shows the banner, naming nobody.
  const { agent_user_id: _agent, ...legacy } = mine('s1', 'u-defty', 1);
  assert.match(text({ mine: [legacy as never], others: [] }), /An agent has 1 suggested change for you/);
});

test('fix round 1 (I2): a guest whose members list hides Defty still reads "Defty"; a hidden agent stays "An agent"', () => {
  // The guest's own members list: only someone they share a chat with. Defty's id comes from GET /api/auth/me (org.defty_user_id).
  const guestNames = namesWithDefty(new Map([['u-ana', 'Ana']]), 'u-defty');
  assert.match(text({ mine: [mine('s1', 'u-defty', 2)], others: [] }, guestNames), /Defty has 2 suggested changes for you/);
  assert.match(text({ mine: [mine('s1', 'u-bot', 1)], others: [] }, guestNames), /An agent has 1 suggested change for you/);
  // No Defty id known (an older server): nothing is guessed.
  assert.match(text({ mine: [mine('s1', 'u-defty', 2)], others: [] }, namesWithDefty(new Map(), null)), /An agent has 2 suggested changes/);
  // The map passed in is left as it was.
  const base = new Map([['u-ana', 'Ana']]);
  assert.equal(namesWithDefty(base, 'u-defty').get('u-defty'), 'Defty');
  assert.equal(base.has('u-defty'), false);
});

test('fix round 2 (I2): a members list holding another name for Defty\'s id still reads "Defty"; everyone else keeps their own name', () => {
  // A cached or legacy entry for Defty's id ("Deft") never wins over the binding name.
  const conflicting = namesWithDefty(new Map([['u-defty', 'Deft'], ['u-ana', 'Ana'], ['u-bot', 'Release bot']]), 'u-defty');
  assert.equal(conflicting.get('u-defty'), 'Defty');
  assert.equal(conflicting.get('u-ana'), 'Ana');
  assert.equal(conflicting.get('u-bot'), 'Release bot');
  assert.match(text({ mine: [mine('s1', 'u-defty', 3)], others: [] }, conflicting), /Defty has 3 suggested changes for you/);
  assert.doesNotMatch(text({ mine: [mine('s1', 'u-defty', 3)], others: [] }, conflicting), /Deft has/);
  assert.match(text({ mine: [mine('s1', 'u-bot', 1)], others: [] }, conflicting), /Release bot has 1 suggested change for you/);
});

test('DOCS-UI U6: the asker\'s banner is an info Callout with a "Review changes" button and no "· Review"; the others\' line is unchanged', () => {
  const html = renderToStaticMarkup(createElement(SuggestionBanner, {
    suggestions: { mine: [mine('s1', 'u-defty', 2)], others: [] }, names: NAMES, onReview: () => {},
  }));
  assert.match(html, /<button[^>]*class="deft-btn deft-btn-primary deft-btn-sm[^"]*"[^>]*>Review changes<\/button>/);
  assert.doesNotMatch(html, /min-h-/, 'no min-h-* utility: the 44 px floor comes from deft-btn on coarse pointers');
  assert.match(html, /role="status"/, 'the info Callout');
  assert.match(html, /<svg/, 'the icon');
  const asker = text({ mine: [mine('s1', 'u-defty', 2)], others: [] });
  assert.match(asker, /Defty has 2 suggested changes for you/);
  assert.doesNotMatch(asker, /·\s*Review/);
  // The others' line, as before, with no button.
  const others = { mine: [], others: [{ pending: 1, asker_name: 'Sam' }] };
  assert.equal(text(others), "1 suggested edit is waiting for Sam's review");
  assert.doesNotMatch(renderToStaticMarkup(createElement(SuggestionBanner, { suggestions: others, names: NAMES, onReview: () => {} })), /<button/);
});

test('a suggestion made through the asker\'s own app names the app, never the asker', () => {
  const own = (id: string, app: string | null) => ({ ...mine(id, 'u-sam', 1), app_name: app });
  assert.match(text({ mine: [own('s1', 'Claude'), own('s2', 'Claude')], others: [] }), /Claude \(AI app\) has 2 suggested changes for you/);
  assert.match(text({ mine: [own('s1', null)], others: [] }), /^\S* ?AI app has 1 suggested change for you/);
  assert.match(text({ mine: [own('s1', 'Claude'), own('s2', 'Codex')], others: [] }), /Agents have 2 suggested changes for you/);
  assert.match(text({ mine: [own('s1', 'Claude'), mine('s2', 'u-bot', 1)], others: [] }), /Agents have 2 suggested changes for you/);
});

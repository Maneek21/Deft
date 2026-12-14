// The one approval card (170), drawn without a browser: who and what in the
// first line, when and who will see it, everything the action holds, and one
// row of buttons. approval-card-mounted.test.ts has what only a browser knows.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AuthContext } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';

const VARIANTS = ['compact', 'review'] as const;
const post = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'a1', action: 'post_message', approval_status: 'pending', status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
  params: { space_id: 'room-9', content: 'The gate opens at ten.' }, proposer: 'defty', source: 'native', requested_by_name: 'Ines',
  review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false,
  target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, ...extra,
});

function markup(action: AgentAction, variant: 'compact' | 'review') {
  return renderToStaticMarkup(
    <AuthContext.Provider value={{} as ContextType<typeof AuthContext>}>
      <ChatContext.Provider value={{ spaces: [], orgMembers: [] } as unknown as ContextType<typeof ChatContext>}>
        <AgentActionCard action={action} variant={variant} onApprove={() => undefined} onReject={() => undefined} />
      </ChatContext.Provider>
    </AuthContext.Provider>,
  );
}
const read = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join(' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) => read(match[1]!));

test('the first line says who wants to do what, and where; the second when, and who will see it', () => {
  for (const variant of VARIANTS) {
    const html = markup(post(), variant);
    assert.match(read(html), /^Defty wants to post in #beacon-2-launch /, variant);
    assert.match(read(html), /everyone in the channel will see it/, variant);
    assert.match(read(html), /The gate opens at ten\./, variant);
    assert.equal((html.match(/<time /g) ?? []).length, 1, `${variant}: the time is said once`);
    assert.doesNotMatch(read(html), /room-9|Action draft|Needs approval/, variant);
  }
});

test('the card names the agent the server names, and never takes an unknown one for Defty', () => {
  const headline = (extra: Partial<AgentAction>) => read(markup(post(extra), 'review'));
  assert.match(headline({ proposer: 'employee', employee_name: 'Forge' }), /^Forge wants to post in/);
  assert.match(headline({ proposer: 'employee', employee_name: null }), /^Connected agent wants to post in/);
  assert.match(headline({ proposer: 'unknown', source: 'native' }), /^An agent wants to post in/);
  for (const source of [null, 'something-new']) {
    const said = headline({ proposer: undefined, source, employee_name: null });
    assert.match(said, /^An agent wants to post in/, String(source));
    assert.doesNotMatch(said, /Defty/, String(source));
  }
  // What a person asked for themselves carries their name.
  assert.match(headline({ proposer: 'user', requested_by_name: 'Nadia' }), /^Nadia wants to post in/);
});

test('a place Deft cannot name is said, and never guessed from the request', () => {
  for (const variant of VARIANTS) {
    const html = markup(post({ target: { kind: 'space', id: 'room-9', name: null } }), variant);
    assert.match(read(html), /Deft cannot tell where this will go\./, variant);
    assert.doesNotMatch(html, /room-9/, variant);
  }
  const task = read(markup(post({ action: 'create_task', params: { title: 'Book the crane', project_name: 'Harbor' },
    target: { kind: 'project', id: 'p1', name: 'Beacon' } }), 'review'));
  assert.match(task, /wants to create a task in Beacon/);
  assert.doesNotMatch(task, /Harbor/);
});

test('withheld and unseen text is not in the page, and the card says who can read it', () => {
  const secret = 'The lease ends in March';
  for (const variant of VARIANTS) {
    const withheld = markup(post({ content_withheld: true, content_redacted: false, params: { content: secret, content_bytes: 23 } }), variant);
    assert.ok(!withheld.includes(secret), `${variant}: withheld`);
    assert.match(read(withheld), /Only Ines can read this draft\./, variant);
    const unseen = markup(post({ content_redacted: true, params: { content: secret } }), variant);
    assert.ok(!unseen.includes(secret), `${variant}: unseen`);
    assert.match(read(unseen), /Someone who can open this has to approve it\./, variant);
  }
  assert.deepEqual(buttons(markup(post({ content_redacted: true }), 'review')), ['Dismiss', 'Details'], 'nobody approves what they may not see');
});

test('a connected tool says where it runs and that Deft cannot undo it', () => {
  for (const variant of VARIANTS) {
    const html = read(markup(post({ action: 'mcp__Harbormail__send_invoice', connected_tool: true, review_level: 'open', target: null,
      params: { to: 'ap@example.test', amount: 1200 } }), variant));
    assert.match(html, /^Defty wants to send invoice with Harbormail/, variant);
    assert.match(html, /This runs in a connected tool\. Deft cannot undo it\./, variant);
    assert.match(html, /ap@example\.test/, variant);
  }
});

test('the full card has the verb, Dismiss and Details, in that order, and no box to scroll inside', () => {
  const html = markup(post({ params: { content: Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n') } }), 'review');
  assert.deepEqual(buttons(html), ['Post message', 'Dismiss', 'Details']);
  assert.match(html, /Line 80/);
  assert.doesNotMatch(html, /overflow-(?:y-)?(?:auto|scroll|hidden)|line-clamp|max-h-/);
});

test('a server that does not say how far to trust an action gets the box that asks, not a shortcut', () => {
  const { review_level: _level, connected_tool: _tool, content_withheld: _withheld, content_redacted: _redacted, target: _target, ...older } = post();
  assert.deepEqual(buttons(markup(older as AgentAction, 'compact')).slice(0, 2), ['Review', 'Dismiss']);
});

test('an old or thin action still gets a card with its verb', () => {
  // As scripts/seed-product-browser-smoke.ts writes it: a source nobody knows, no message, no plan.
  const thin = post({ source: 'product_browser_smoke', proposer: 'unknown', employee_name: null, target: { kind: 'space', id: 'room-9', name: 'general' } });
  assert.match(read(markup(thin, 'review')), /^An agent wants to post in #general .*The gate opens at ten\./);
  const bare = { id: 'a1', action: 'post_message', approval_status: 'pending', status: 'pending' } as AgentAction;
  for (const action of [thin, { ...bare, params: { content: 'The gate opens at ten.' } }, { ...bare, params: {} }, { ...bare, params: {}, target: null, created_at: undefined }] as AgentAction[]) {
    assert.deepEqual(buttons(markup(action, 'review')), ['Post message', 'Dismiss', 'Details']);
    assert.ok(buttons(markup(action, 'compact')).includes('Dismiss'));
  }
});

test('a reply says how its thread begins; a thread nobody can name is said, and asks once more', () => {
  const thread = (extra: object) => post({ action: 'send_message', target: { kind: 'thread', id: 'm1', name: 'beacon-2-launch', room_name: 'beacon-2-launch', ...extra } });
  const known = read(markup(thread({ starts_with: 'Who brings the list?' }), 'compact'));
  assert.match(known, /^Defty wants to reply in the thread that starts with “Who brings the list\?” in #beacon-2-launch/);
  assert.doesNotMatch(known, /Deft cannot tell/);
  const unknown = read(markup(thread({}), 'compact'));
  assert.match(unknown, /^Defty wants to reply in a thread in #beacon-2-launch/);
  assert.match(unknown, /Deft cannot tell which thread this answers\./);
  assert.deepEqual(buttons(markup(thread({}), 'compact')).slice(0, 1), ['Review']);
});

test('who will read it: a comment those who can open the task, Knowledge by its scope', () => {
  const said = (extra: Partial<AgentAction>) => read(markup(post(extra), 'review'));
  for (const extra of [{ action: 'comment_on_task', params: { task_identifier: 'BCN-4', comment: 'Done' } }, { action: 'task_update', params: { task_identifier: 'BCN-4', patch: { comment: 'Done' } } }]) {
    const line = said({ ...extra, target: { kind: 'project', id: 'p', name: 'Beacon' } });
    assert.match(line, /^Defty wants to comment on BCN-4 in Beacon/);
    assert.match(line, /people with access to this task will see it/);
  }
  const knowledge = { action: 'wiki_create', target: { kind: 'place', id: 'knowledge', name: 'Knowledge' } } as const;
  for (const [scope, words] of [[undefined, /everyone in the workspace will see it/], ['org', /everyone in the workspace will see it.*Team-wide/], ['user', /only Ines will see it.*Personal/], ['private', /only Ines will see it.*Private/]] as const) {
    assert.match(said({ ...knowledge, params: { title: 'Gate times', content: 'Ten.', scope } }), words, String(scope));
  }
  assert.match(said({ ...knowledge, target: { kind: 'space', id: 'r', name: 'beacon' }, params: { title: 'Gate times', scope: 'space' } }), /the people in the chat will see it/);
});

test('a comment only the person who asked may read has no approve button, and says why', () => {
  for (const variant of VARIANTS) {
    const html = markup(post({ action: 'comment_on_document', params: { document_id: 'd', comment_id: 'c' }, target: { kind: 'place', id: 'd', name: null }, viewer_can_approve: false, viewer_can_reject: false }), variant);
    assert.match(read(html), /Only the person who asked can review this\./, variant);
    assert.ok(!buttons(html).some((name) => /Post|Review|Show all/.test(name)), variant);
  }
});

test('a suggested edit taken in part says so also after a reload', () => {
  const edit = { action: 'edit_document', approval_status: 'approved', status: 'approved', target: null, params: { document_id: 'd', suggestion_id: 's' } };
  assert.match(read(markup(post({ ...edit, result: { status: 'partially_accepted', applied_block_ids: ['b1'] } }), 'compact')), /^Part of it accepted/);
  assert.match(read(markup(post({ ...edit, result: { status: 'accepted' } }), 'compact')), /^Suggested edit accepted/);
});

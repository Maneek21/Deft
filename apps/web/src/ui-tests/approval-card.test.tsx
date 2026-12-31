// The one approval card (170), drawn without a browser: who and what in the
// first line, when and who will see it, everything the action holds, and one
// row of buttons. approval-card-mounted.test.ts has what only a browser knows.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { approvalLevel } from '@/lib/agent-action-presentation';
import { approvalContent } from '@/lib/approval-content';
import { AuthContext } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';

const VARIANTS = ['compact', 'review'] as const;
const post = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'a1', action: 'post_message', approval_status: 'pending', status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
  params: { space_id: 'room-9', content: 'The gate opens at ten.' }, proposer: 'defty', source: 'native', requested_by_name: 'Ines',
  review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false,
  target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, ...extra,
});

function markup(action: AgentAction, variant: 'compact' | 'review', me?: string) {
  return renderToStaticMarkup(
    <AuthContext.Provider value={(me ? { user: { id: 'me', name: me } } : {}) as unknown as ContextType<typeof AuthContext>}>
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

test('pending cards show the proposing employee state and still offer rejection', () => {
  for (const variant of VARIANTS) {
    const html = markup(post({ proposer: 'employee', employee_name: 'Robin', employee_state: 'paused' }), variant);
    assert.match(read(html), /agent is paused/i);
    assert.ok(buttons(html).includes('Dismiss'));
  }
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
    assert.match(read(markup(post({ action: 'assign_task', target: null, content_redacted: true, params: { redacted: true } }), variant)), /wants to change who has a task/, variant);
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
  // A page with scope `user` is the agent's own: the person who asked cannot open it either. A word the server does
  // not know is the whole workspace there, so the card says that, never "Private", and asks once more.
  for (const [scope, words, level] of [[undefined, /everyone in the workspace will see it/, 'card'], ['org', /everyone in the workspace will see it.*Team-wide/, 'card'],
    ['user', /only Defty will see it.*Only Defty/, 'card'], ['private', /everyone in the workspace will see it.*Everyone in the workspace/, 'confirm'], ['Org', /everyone in the workspace will see it.*Everyone in the workspace/, 'confirm']] as const) {
    const params = { title: 'Gate times', content: 'Ten.', scope };
    assert.match(said({ ...knowledge, params }), words, String(scope));
    assert.doesNotMatch(said({ ...knowledge, params }), /Private|Personal|Ines will/, String(scope));
    assert.equal(approvalLevel(post({ ...knowledge, params })), level, String(scope));
  }
  assert.match(said({ ...knowledge, proposer: 'employee', employee_name: 'Forge', params: { title: 'Gate times', scope: 'user' } }), /only Forge will see it/);
  assert.match(said({ ...knowledge, target: { kind: 'space', id: 'r', name: 'beacon' }, params: { title: 'Gate times', scope: 'space' } }), /the people in the chat will see it/);
});

test('a card says so when guests will read what is posted', () => {
  const said = (extra: Partial<AgentAction>) => read(markup(post(extra), 'review'));
  assert.match(said({ target: { kind: 'space', id: 'r', name: 'harbour', guests: true } }), /everyone in the channel will see it, guests too/);
  assert.match(said({ action: 'comment_on_task', params: { task_identifier: 'BCN-4', comment: 'Done' }, target: { kind: 'project', id: 'p', name: 'Beacon', guests: true } }), /people with access to this task will see it, guests too/);
  const document = { action: 'comment_on_document', params: { document_id: 'd' } } as const;
  assert.match(said({ ...document, target: { kind: 'place', id: 'd', name: 'Offer', guests: true } }), /everyone who can open the document will see it, guests too/);
  assert.match(said({ ...document, target: { kind: 'place', id: 'd', name: 'Offer' } }), /everyone who can open the document will see it(?!, guests)/);
  assert.doesNotMatch(said({ target: { kind: 'space', id: 'r', name: 'harbour' } }), /guests/);
  const plan = (...names: string[]) => ({ action: 'workspace_plan_import', params: { projects: names.map((name) => ({ name, create_project: true, tasks: [{ title: 'Paint' }] })) } }) as const;
  assert.match(said({ ...plan('Fair'), target: { kind: 'place', id: 'projects', name: 'Fair', guests: true } }), /everyone in the project will see it, guests too/);
  assert.match(said({ ...plan('Fair', 'Stage'), target: { kind: 'place', id: 'projects', name: '2 projects' } }), /everyone in the projects will see it(?!, guests)/);
});

test('a change to a page of the whole workspace says which guests read it afterwards, and which no longer do', () => {
  const said = (extra: Partial<AgentAction>) => read(markup(post({ action: 'wiki_update', target: { kind: 'place', id: 'knowledge', name: 'Knowledge' }, params: { slug: 'gate-times', patch: { content: 'Eleven.' } }, ...extra }), 'review'));
  assert.match(said({ guest_readers: { room_name: 'harbour', reads: true } }), /everyone in the workspace and guests in #harbour will see it/);
  for (const variant of VARIANTS) {
    const closes = read(markup(post({ action: 'wiki_write', target: { kind: 'place', id: 'knowledge', name: 'Knowledge' }, params: { slug: 'gate-times', content: 'Eleven.' }, guest_readers: { room_name: 'harbour', reads: false } }), variant));
    assert.match(closes, /everyone in the workspace will see it/, variant);
    assert.match(closes, /Guests in #harbour will no longer see this page\. To keep it open for them, ask in #harbour instead\./, variant);
  }
  assert.doesNotMatch(said({ guest_readers: { room_name: 'harbour', reads: true } }), /no longer/);
  // The room is one this reader may not open.
  assert.match(said({ guest_readers: { room_name: null, reads: false } }), /Guests in the channel it came from will no longer see this page\.(?! To keep)/);
  assert.match(said({ guest_readers: { room_name: null, reads: true } }), /everyone in the workspace and guests in the channel it came from will see it/);
  assert.match(said({ action: 'wiki_create', params: { title: 'Gate times', content: 'Ten.' }, guest_readers: { room_name: 'harbour', reads: true } }), /everyone in the workspace and guests in #harbour will see it/);
  assert.doesNotMatch(said({}), /guests/);
});

test('an update that changes a task and comments on it names its project', () => {
  const at = { target: { kind: 'project', id: 'p', name: 'Beacon' } } as const;
  for (const action of ['task_update', 'update_task']) {
    assert.match(read(markup(post({ ...at, action, params: { task_identifier: 'BCN-4', patch: { status: 'done', comment: 'Shipped' } } }), 'review')), /^Defty wants to change BCN-4 in Beacon/, action);
  }
  assert.match(read(markup(post({ action: 'task_update', target: null, params: { task_identifier: 'BCN-4', patch: { status: 'done' } } }), 'review')), /^Defty wants to change BCN-4 (?!in)/);
});

test('a comment only the person who asked may read has no approve button, and says why', () => {
  for (const variant of VARIANTS) {
    const html = markup(post({ action: 'comment_on_document', params: { document_id: 'd', comment_id: 'c' }, target: { kind: 'place', id: 'd', name: null }, viewer_can_approve: false, viewer_can_reject: false }), variant);
    assert.match(read(html), /Only the person who asked can review this\./, variant);
    assert.ok(!buttons(html).some((name) => /Post|Review|Show all/.test(name)), variant);
  }
});

test('the person who asked and lost the document reads that it can no longer be opened', () => {
  const comment = (extra: Partial<AgentAction>) => post({ action: 'comment_on_document', content_withheld: true, params: { document_id: 'd', comment_id: 'c' }, target: { kind: 'place', id: 'd', name: null }, viewer_can_approve: true, viewer_can_reject: true, ...extra });
  for (const variant of VARIANTS) {
    const own = markup(comment({ requested_by_name: 'Nadia', requested_by_viewer: true }), variant, 'Nadia');
    assert.match(read(own), /This document can no longer be opened\./, variant);
    assert.doesNotMatch(read(own), /Only Nadia can read/, variant);
    assert.deepEqual(buttons(own), ['Dismiss', 'Details'], variant);
    assert.match(read(markup(comment({ requested_by_name: 'Ines', requested_by_viewer: false }), variant, 'Nadia')), /Only Ines can read this draft\./, variant);
    // Somebody else with the same name, and a person whose name is not known here.
    const namesake = read(markup(comment({ requested_by_name: 'Nadia', requested_by_viewer: false }), variant, 'Nadia'));
    assert.match(namesake, /Only Nadia can read this draft\./, variant);
    assert.doesNotMatch(namesake, /can no longer be opened/, variant);
    assert.match(read(markup(comment({ requested_by_name: null, requested_by_viewer: true }), variant)), /This document can no longer be opened\./, variant);
  }
});

test('one that expired says that nobody decided it', () => {
  const html = read(markup(post({ approval_status: 'expired', status: 'expired' }), 'compact'));
  assert.match(html, /This expired before anyone decided\. Check the source before recreating it\./);
});

test('a suggested edit taken in part says so also after a reload', () => {
  const edit = { action: 'edit_document', approval_status: 'approved', status: 'approved', target: null, params: { document_id: 'd', suggestion_id: 's' } };
  assert.match(read(markup(post({ ...edit, result: { status: 'partially_accepted', applied_block_ids: ['b1'] } }), 'compact')), /^Part of it accepted/);
  assert.match(read(markup(post({ ...edit, result: { status: 'accepted' } }), 'compact')), /^Suggested edit accepted/);
});

// A change to a record of an app, as the server says it (apps/api lib/approval-record-facts.ts). Made-up names only.
const PIECE = '1f6b2c3d-0a1b-4c2d-8e3f-4a5b6c7d8e9f', PRIYA = '0c7991ec-1111-4222-8333-944445555666', TOM = '0c7991ec-2222-4222-8333-944445555666';
const SUMMER = '5a5a5a5a-1111-4222-8333-944445555666', SPRING = '5a5a5a5a-2222-4222-8333-944445555666';
const recordChange = (extra: Partial<AgentAction> = {}): AgentAction => post({
  action: 'module_record_update', proposer: 'employee', employee_name: 'Otto', source: 'mcp', requested_by_name: 'Maya Lind', asked: false,
  params: { record_id: PIECE, patch: { author: PRIYA }, relations: { campaign: [SUMMER] }, expected_revision: 1 },
  target: { kind: 'place', id: PIECE, name: 'Content calendar', record: 'A calmer checkout' },
  record_facts: { names: { [PRIYA]: 'Priya Nair', [TOM]: 'Tom Berg', [SUMMER]: 'Meet the studio', [SPRING]: 'Spring sale' }, before: { author: TOM, campaign: [SPRING] } },
  ...extra,
});

test('a change to an app record says which record of which app, who and what, and the old values', () => {
  for (const variant of VARIANTS) {
    const html = markup(recordChange(), variant);
    assert.match(read(html), /^Otto wants to change "A calmer checkout" in Content calendar /, variant);
    for (const name of ['Priya Nair', 'Tom Berg', 'Meet the studio', 'Spring sale']) assert.ok(read(html).includes(name), `${variant}: ${name}`);
    assert.doesNotMatch(html, new RegExp([PIECE, PRIYA, TOM, SUMMER, SPRING].join('|')), `${variant}: no id`);
    assert.doesNotMatch(read(html), /not named here/, variant);
  }
  const archive = read(markup(recordChange({ action: 'module_record_archive', params: { record_id: PIECE, expected_revision: 1 }, record_facts: { names: {} } }), 'review'));
  assert.match(archive, /^Otto wants to archive "A calmer checkout" in Content calendar /);
  const created = read(markup(recordChange({
    action: 'module_record_create', target: { kind: 'place', id: 'app', name: 'Content calendar' },
    params: { module_id: 'app', collection_key: 'pieces', data: { title: 'New piece', author: PRIYA }, relations: { campaign: [SUMMER] } },
    record_facts: { names: { [PRIYA]: 'Priya Nair', [SUMMER]: 'Meet the studio' } },
  }), 'review'));
  assert.match(created, /author Priya Nair/);
  assert.match(created, /campaign Meet the studio/);
  assert.doesNotMatch(created, /[{}[\]]/, 'no JSON');
});

test('what this person may not read stays not named on a record card', () => {
  const html = markup(recordChange({ target: null, record_facts: { names: { [PRIYA]: null, [SUMMER]: null } } }), 'review');
  assert.match(read(html), /^Otto wants to change a record /);
  assert.equal((read(html).match(/not named here, see Details/g) ?? []).length, 3, 'the record, the person and the link');
  assert.doesNotMatch(html, new RegExp([PIECE, PRIYA, SUMMER].join('|')));
});

test('a cleared field of a record stands with its old value, and a long text with the old text', () => {
  const [was, now] = ['Old words. '.repeat(80).trim(), 'New words. '.repeat(80).trim()];
  const change = recordChange({
    params: { record_id: PIECE, patch: { brief: now }, unset_fields: ['author', 'due_note'], expected_revision: 1 },
    record_facts: { names: { [TOM]: 'Tom Berg' }, before: { brief: was, author: TOM } },
  });
  const whole = read(markup(change, 'review'));
  assert.match(whole, /author was Tom Berg , now cleared/);
  assert.match(whole, /due note cleared/);
  assert.doesNotMatch(whole, /Cleared fields|due_note/);
  assert.ok(whole.includes(was) && whole.includes(now), 'both texts, whole');
  const small = markup(change, 'compact');
  assert.ok(read(small).includes('was Old words.') && !read(small).includes(was), 'the old text is cut too');
  assert.ok(!buttons(small).includes('Approve'), 'nobody approves a card that is cut');
  assert.ok(!read(markup(recordChange({ ...change, content_withheld: true }), 'review')).includes('Old words'), 'withheld with the rest');
});

test('a change to a record is told in the words of the app, with dates and choices as the record page shows them', () => {
  const fields = { renews_on: { label: 'Renews on', type: 'date' }, state: { label: 'Where it stands', type: 'single_select', options: [{ value: 'on', label: 'Running' }, { value: 'paused', label: 'Paused' }] }, author: { label: 'Written by', type: 'member' } };
  const change = recordChange({
    params: { record_id: PIECE, patch: { renews_on: '2027-02-15', state: 'paused', seats: 3 }, unset_fields: ['author'], expected_revision: 7 },
    record_facts: { names: { [TOM]: 'Tom Berg' }, before: { renews_on: '2027-01-15', state: 'on', author: TOM, seats: 2 }, fields },
  });
  const day = (month: number) => new Date(2027, month, 15).toLocaleDateString();
  for (const size of ['review', 'compact'] as const) {
    const html = read(markup(change, size));
    assert.ok(html.includes(`Renews on was ${day(0)} , now ${day(1)}`), html);
    assert.match(html, /Where it stands was Running , now Paused/);
    assert.match(html, /Written by was Tom Berg , now cleared/);
    assert.match(html, /seats was 2 , now 3/, 'a field without words stays as it was');
    assert.doesNotMatch(html, /xpected revision|renews on|2027-0/);
  }
  const created = read(markup(recordChange({
    action: 'module_record_create', target: { kind: 'place', id: 'app', name: 'Content calendar' },
    params: { module_id: 'app', collection_key: 'pieces', data: { state: 'paused' } }, record_facts: { names: {}, fields },
  }), 'review'));
  assert.match(created, /Where it stands Paused/);
});

test('a field of an app keeps its label and its kind when its key is a word for text', () => {
  const fields = { description: { label: 'About the piece', type: 'long_text' }, message: { label: 'Goes out on', type: 'date' }, body: { label: 'Format', type: 'single_select', options: [{ value: 'long', label: 'Long read' }, { value: 'short', label: 'Short note' }] },
    text: { label: 'Length', type: 'number' }, content: { label: 'Checked', type: 'boolean' }, comment: { label: 'Reader', type: 'member' } };
  const patch = { description: 'All about it.', message: '2027-02-15', body: 'long', text: 1200, content: true, comment: PRIYA };
  const change = recordChange({
    params: { record_id: PIECE, patch, expected_revision: 1 },
    record_facts: { names: { [PRIYA]: 'Priya Nair' }, before: { description: 'Old words.', body: 'short' }, fields },
  });
  const created = recordChange({
    action: 'module_record_create', target: { kind: 'place', id: 'app', name: 'Content calendar' },
    params: { module_id: 'app', collection_key: 'pieces', data: patch }, record_facts: { names: { [PRIYA]: 'Priya Nair' }, fields },
  });
  for (const [action, was] of [[change, true], [created, false]] as const) {
    const html = read(markup(action, 'review'));
    assert.match(html, was ? /About the piece was Old words\. , now All about it\./ : /About the piece All about it\./);
    assert.ok(html.includes(`Goes out on ${new Date(2027, 1, 15).toLocaleDateString()}`), html);
    assert.match(html, was ? /Format was Short note , now Long read/ : /Format Long read/);
    assert.match(html, /Checked Yes/);
    assert.match(html, /Reader Priya Nair/);
    assert.match(html, /Length 1,?200/);
    assert.doesNotMatch(html, new RegExp(`2027-02|${PRIYA}`));
  }
  const { blocks } = approvalContent(change);
  assert.deepEqual(blocks.filter(({ kind }) => kind === 'text').map(({ name }) => name), ['description'], 'only a text is a block of text');
});

test('a field of an app that is called add or remove something is told when it is emptied', () => {
  const change = recordChange({
    params: { record_id: PIECE, patch: { add_ons: [] }, unset_fields: ['remove_after'], expected_revision: 1 },
    record_facts: { names: {}, before: { remove_after: 'the summer', add_ons: ['Poster'] } },
  });
  for (const size of ['review', 'compact'] as const) {
    assert.match(read(markup(change, size)), /remove after was the summer , now cleared/, size);
    assert.match(read(markup(change, size)), /add ons was Poster , now cleared/, size);
  }
});

test('a new record in an app that is not named says so, shows no app id, and is not approved from the small view', () => {
  const created = recordChange({
    action: 'module_record_create', target: { kind: 'place', id: '', name: null }, record_facts: { names: {} },
    params: { module_id: 'workspace.calendar', collection_key: 'pieces', data: { title: 'New piece' } },
  });
  assert.match(read(markup(created, 'review')), /App not named here, see Details/);
  assert.doesNotMatch(read(markup(created, 'compact')), /workspace\.calendar/);
  assert.ok(!buttons(markup(created, 'compact')).includes('Approve'));
});

test('an empty list of links in a new record is not shown as cleared', () => {
  const created = read(markup(recordChange({
    action: 'module_record_create', target: { kind: 'place', id: 'app', name: 'Content calendar' }, record_facts: { names: {} },
    params: { module_id: 'app', collection_key: 'pieces', data: { title: 'New piece' }, relations: { campaign: [] } },
  }), 'review'));
  assert.doesNotMatch(created, /cleared|campaign/);
});

test('two records or people with one name stand as two; those not named are told together', () => {
  const html = read(markup(recordChange({
    params: { record_id: PIECE, patch: { authors: [PRIYA, TOM] }, relations: { campaign: [SUMMER, SPRING] }, expected_revision: 1 },
    record_facts: { names: { [PRIYA]: 'Alex Kim', [TOM]: 'Alex Kim', [SUMMER]: null, [SPRING]: null } },
  }), 'review'));
  assert.match(html, /authors Alex Kim; Alex Kim/);
  assert.match(html, /campaign not named here, see Details(?!;)/);
});

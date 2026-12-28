import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatApprovalConfirmation,
  summarizeConfirmedAction,
  summarizeFailedAction,
} from '../src/lib/agent-action-confirmation.js';

test('confirmation copy names concrete task and message outcomes, and what kind of page was written', () => {
  assert.equal(summarizeConfirmedAction({
    action: 'create_task',
    params: { title: 'Run field trial' },
    result: { prefix: 'MKT', number: 42, title: 'Run field trial', subtasks: [{}, {}] },
  }), 'Created MKT-42: Run field trial with 2 subtasks.');
  assert.equal(summarizeConfirmedAction({
    action: 'task_create',
    params: { title: 'Prepare buyer brief' },
    result: { identifier: 'BUY-17', title: 'Prepare buyer brief' },
  }), 'Created BUY-17: Prepare buyer brief.');
  // A page is said without its title or its slug.
  assert.equal(summarizeConfirmedAction({
    action: 'wiki_write',
    params: { title: 'Watering guide' },
    result: { action: 'created', slug: 'watering-guide' },
  }), 'Created a wiki page.');
  assert.equal(summarizeConfirmedAction({
    action: 'wiki_write',
    params: { slug: 'watering-guide' },
    result: { action: 'updated', slug: 'watering-guide' },
  }), 'Updated a wiki page.');
  assert.equal(summarizeConfirmedAction({
    action: 'add_knowledge',
    params: { title: 'Watering guide' },
    result: { knowledge_id: 'page-1', title: 'Watering guide', space: 'garden' },
  }), 'Saved the item to knowledge.');
  // M7 fix round 5: a note is a document, posted in the room without its title (rule C4); the link checks access.
  assert.equal(summarizeConfirmedAction({
    action: 'create_note',
    params: { title: 'Buyer call notes' },
    result: { note_id: 'note-1', document_id: 'note-1', title: 'Buyer call notes' },
  }), 'Created a document. [Open it](/d/note-1)');
  assert.equal(summarizeConfirmedAction({
    action: 'post_message',
    params: { space_name: 'sales' },
  }), 'Posted the message in #sales.');
  // Lane SECFIX: a published document says who reads it now.
  assert.equal(summarizeConfirmedAction({
    action: 'note_to_wiki',
    params: { note_id: 'note-1', type: 'fact' },
    result: { wiki_page_id: 'page-1', slug: 'buyer-call-notes', title: 'Buyer call notes' },
  }), 'Published the document to Knowledge for the whole workspace.');
  assert.equal(summarizeConfirmedAction({ action: 'note_to_wiki', params: { note_id: 'note-1' }, result: {} }),
    'Published the document to Knowledge for the whole workspace.');
});

test('a page that was not written is said without its title or its slug too', () => {
  for (const [action, line] of [
    ['wiki_write', 'Wiki write did not complete.'],
    ['add_knowledge', 'Add knowledge did not complete.'],
    ['note_to_wiki', 'Note to wiki did not complete.'],
  ] as const) {
    assert.equal(summarizeFailedAction({ action, params: { title: 'Watering guide', slug: 'watering-guide' }, error: 'boom' }), line);
  }
  // A task is still named.
  assert.equal(summarizeFailedAction({ action: 'create_task', params: { title: 'Run field trial' }, error: 'boom' }),
    'Create task "Run field trial" did not complete.');
});

test('compound confirmations remain concise but auditable', () => {
  assert.equal(formatApprovalConfirmation([
    { action: 'wiki_write', params: { title: 'Trial guide' }, result: { action: 'updated' } },
    { action: 'create_reminder', params: { remind_at: '2026-07-20T09:00:00Z' } },
  ]), [
    'Done - completed 2 approved actions.',
    '- Updated a wiki page.',
    '- Set the reminder for Mon, Jul 20, 2026, 9:00 AM UTC.',
  ].join('\n'));
});

test('a reminder is confirmed at the day and time of the person it is for', () => {
  const reminder = { action: 'create_reminder', params: { remind_at: '2026-12-23T19:33:53Z' } };
  assert.equal(summarizeConfirmedAction(reminder, { timezone: 'Asia/Kolkata' }), 'Set the reminder for Thu, Dec 24, 2026, 1:03 AM GMT+5:30.');
  assert.equal(summarizeConfirmedAction(reminder, { timezone: 'America/New_York' }), 'Set the reminder for Wed, Dec 23, 2026, 2:33 PM EST.');
  assert.equal(summarizeConfirmedAction({ action: 'create_reminder', params: { remind_at: 'soon' } }), 'Set the reminder for soon.');
});

test('in a person\'s own chat a Knowledge page is said by its title', () => {
  const say = (action: string, result: object) => summarizeConfirmedAction({ action, params: { title: 'Watering guide' }, result }, { ownChat: true });
  assert.equal(say('wiki_write', { action: 'updated' }), 'Updated the wiki page "Watering guide".');
  assert.equal(say('add_knowledge', {}), 'Saved "Watering guide" to knowledge.');
  assert.equal(say('note_to_wiki', {}), 'Published "Watering guide" to Knowledge for the whole workspace.');
  assert.equal(summarizeFailedAction({ action: 'wiki_write', params: { title: 'Watering guide' }, error: 'x' }, { ownChat: true }), 'Wiki write "Watering guide" did not complete.');
  assert.equal(summarizeConfirmedAction({ action: 'create_document', params: { title: 'Plan' }, result: { document_id: 'd' } }, { ownChat: true }), 'Created a document. [Open it](/d/d)');
});

test('an applied document edit links to its document, and names nothing in it', () => {
  const params = { document_id: 'doc-1', summary: 'Shorten the intro' };
  assert.equal(summarizeConfirmedAction({ action: 'edit_document', params, result: { document_id: 'doc-1', status: 'accepted' } }),
    'Applied the suggested edit. [Open it](/d/doc-1)');
  assert.equal(summarizeConfirmedAction({ action: 'edit_document', params, result: { status: 'partially_accepted' } }),
    'Applied part of the suggested edit. [Open it](/d/doc-1)');
});

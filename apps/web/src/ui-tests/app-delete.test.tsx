import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { AvailableAppTile } from '@/components/apps/home/app-tiles';
import { isModuleCacheKey } from '@/hooks/use-modules';
import { bringBackUntilText, broughtBackText, deleteFailureText, deletionLines, nameMatches } from '@/lib/deleted-apps';
import { isModuleGoneError, moduleApiError, modulePageTrouble, ModuleRequestError, normalizeBundledModule, unreadableModules } from '@/lib/modules';
import { sessionSWRKey, setActiveSessionCacheScope } from '@/lib/session-cache';
import { onRejoined } from '@/lib/socket-rejoin';

const none = { records: 0, archived_records: 0, linked_tasks: 0, links_from_other_apps: 0, reminders: 0, waiting_requests: 0 };

test('only counts that are not zero are said, one and many in their own words', () => {
  assert.deepEqual(deletionLines(none), []);
  assert.deepEqual(deletionLines({ ...none, records: 1, linked_tasks: 1 }), ['1 record', '1 linked task (it stays)']);
  assert.deepEqual(deletionLines({ records: 1200, archived_records: 3, linked_tasks: 2, links_from_other_apps: 4, reminders: 2, waiting_requests: 5 }),
    ['1,200 records', '3 archived records', '2 linked tasks (they stay)', '4 links from other apps', '2 reminders', '5 requests that wait for approval']);
});

test('the typed name matches without spaces around it, and in no other way', () => {
  assert.equal(nameMatches('  Hiring pipeline ', 'Hiring pipeline'), true);
  for (const typed of ['', ' ', 'hiring pipeline', 'Hiring']) assert.equal(nameMatches(typed, 'Hiring pipeline'), false, typed);
  // One letter, or a letter and its accent: the same name.
  assert.equal(nameMatches('Cafe\u0301', 'Caf\u00e9'), true);
  assert.equal(nameMatches('Caf\u00e9', 'Cafe\u0301'), true);
});

test('the day until which an app can be brought back is said until it has passed', () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  assert.equal(bringBackUntilText('2027-01-28T10:00:00Z', now), 'You can bring it back until Jan 28, 2027');
  assert.equal(bringBackUntilText('2027-01-10T11:59:00Z', now), 'Will be erased soon');
});

test('an app that is back says whether it is on, and that agents have no access', () => {
  assert.equal(broughtBackText('Hiring', true), '“Hiring” is back. Agents have no access to it yet.');
  assert.equal(broughtBackText('Hiring', false), '“Hiring” is back and still turned off. Agents have no access to it yet.');
});

test('each refusal has its sentence, and any other keeps the words of the server', () => {
  const said = (code: string | undefined, more = {}) => deleteFailureText({ code, refused: false, reason: 'The words of the server.', answered: true, ...more });
  const all = [said('MODULE_DELETE_NAME_MISMATCH'), said('MODULE_CHANGED'), said('MODULE_NOT_FOUND'), said('MODULE_ACCESS_DENIED', { refused: true }), said(undefined, { answered: false }), said('MODULE_HAS_PUBLIC_FORM')];
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.at(-1), 'The words of the server.');
});

test('a starter that was deleted offers to bring it back, only to those who may', () => {
  const row = { slug: 'contacts', module_id: 'com.deft.contacts', name: 'Contacts', installed: false };
  assert.equal(normalizeBundledModule(row)!.recentlyDeletedId, undefined);
  const starter = normalizeBundledModule({ ...row, recently_deleted: { id: 'old' } })!;
  assert.equal(starter.recentlyDeletedId, 'old');
  const tile = (canManage: boolean) => renderToStaticMarkup(<AvailableAppTile module={starter} canManage={canManage} busy={false} onInstall={() => {}} onRestore={() => {}} />);
  assert.match(tile(true), /Recently deleted.*aria-label="Bring back Contacts"/);
  assert.doesNotMatch(tile(true), /Install Contacts/);
  assert.doesNotMatch(tile(false), /Recently deleted|Bring back/);
});

test('an app that cannot be read keeps its id', () => {
  assert.deepEqual(unreadableModules({ unreadable_modules: [{ id: 'i1', slug: 'old' }, { slug: 'older' }, { id: 'i2' }] }), [{ id: 'i1', slug: 'old' }, { id: null, slug: 'older' }]);
  assert.deepEqual(unreadableModules({}), []);
});

test('an app that is gone is told apart from one that did not load, and a deleted name needs no refresh', async () => {
  const gone = new ModuleRequestError('App not found', 'MODULE_NOT_FOUND', 404);
  assert.equal(isModuleGoneError(gone), true);
  assert.equal(isModuleGoneError(new ModuleRequestError('x', 'MODULE_RECORD_NOT_FOUND', 404)), false);
  assert.equal(modulePageTrouble(gone), 'This app is not there any more. Nothing can be saved.');
  const sentence = 'Vendors was deleted and can still be brought back.';
  assert.equal(await moduleApiError(new Response(JSON.stringify({ error: sentence, code: 'MODULE_RECENTLY_DELETED' }), { status: 409 }), 'no'), sentence);
});

test('a change without a slug reads the deleted apps again', () => {
  const session = 'org:ada:s:1';
  setActiveSessionCacheScope(session);
  try {
    const key = sessionSWRKey(session, '/api/module-installations/deleted');
    assert.equal(isModuleCacheKey(key), true);
    assert.equal(isModuleCacheKey(key, 'contacts'), false);
  } finally { setActiveSessionCacheScope(null); }
});

test('a connection that comes back is told once, the first one is not', async () => {
  const heard = new Map<string, () => void>();
  const socket = { on: (event: string, listener: () => void) => heard.set(event, listener), off: (event: string) => heard.delete(event) };
  let again = 0;
  const stop = onRejoined(socket, () => { again += 1; }, 0);
  const settle = () => new Promise((done) => setTimeout(done, 10));
  heard.get('presence:init')!(); await settle();
  assert.equal(again, 0);
  heard.get('disconnect')!(); heard.get('presence:init')!(); heard.get('presence:init')!(); await settle();
  assert.equal(again, 1);
  heard.get('disconnect')!(); heard.get('presence:init')!(); stop(); await settle();
  assert.equal(again, 1);
  assert.equal(heard.size, 0);
});

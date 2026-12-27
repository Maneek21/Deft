import assert from 'node:assert/strict';
import test from 'node:test';
import { datedCollections, hasRemindersPage, namesNowText, reminderProblems, reminderSentences, stoppedRemindersText, type Reminder } from '../lib/app-date-reminders';
import { normalizeModuleInstallation, type ModuleManifest } from '../lib/modules';

const field = (key: string, label: string, type: string, more = {}) => ({ key, label, type, required: false, description: null, options: [], multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null, ...more });
const manifest = { name: 'Vendors', collections: [
  { key: 'vendors', name: 'Vendors', fields: [field('renews_on', 'Renews on', 'date'), field('owner', 'Owner', 'member'), field('status', 'Status', 'single_select', { options: [{ value: 'ended', label: 'Ended' }] })] },
  { key: 'notes', name: 'Notes', fields: [field('name', 'Name', 'text')] },
] } as unknown as ModuleManifest;
const people = [{ id: 'p', name: 'Priya' }, { id: 'q', name: 'Quinn' }];
const reminder: Reminder = { id: 'r', collection_key: 'vendors', date_field: 'renews_on', days_before: 7, recipient_field: 'owner', recipient_user_id: null, stand_in_user_id: 'p', skip_field: 'status', skip_value: 'ended',
  is_on: true, missing: [], recipient_gone: false, stand_in_gone: false, names_now: { count: 0, told: 0, names: [] } };

test('a reminder reads as sentences in the app’s own words', () => {
  assert.deepEqual(reminderSentences(reminder, manifest, people), { title: 'Vendors: 7 days before Renews on', lines: ['Remind whoever is in Owner. If there is nobody, remind Priya.', 'Not when Status is Ended.'] });
  const chosen = { ...reminder, days_before: 0, recipient_field: null, recipient_user_id: 'q', skip_field: null, skip_value: null };
  assert.deepEqual(reminderSentences(chosen, manifest, people), { title: 'Vendors: on the day of Renews on', lines: ['Remind Quinn. If there is nobody, remind Priya.'] });
  assert.equal(reminderSentences({ ...reminder, days_before: 1 }, manifest, people).title, 'Vendors: 1 day before Renews on');
});

test('only records with a date can have a reminder', () => {
  assert.deepEqual(datedCollections(manifest).map(({ key }) => key), ['vendors']);
});

test('how many records it names now, and whom it told already', () => {
  assert.equal(namesNowText({ count: 0, told: 0, names: [] }, true), 'Would name no records now.');
  assert.equal(namesNowText({ count: 1, told: 1, names: ['Acme'] }), 'Names 1 record now: Acme. People were told already.');
  assert.equal(namesNowText({ count: 7, told: 2, names: ['Acme', 'Figma', 'Zoom'] }), 'Names 7 records now: Acme, Figma, Zoom and 4 more. People were told about 2 already.');
});

test('what stopped it, and who has to be chosen anew, is said', () => {
  assert.deepEqual(reminderProblems(reminder), []);
  assert.match(reminderProblems({ ...reminder, missing: ['date', 'choice'], stand_in_gone: true })[0]!, /^Stopped\. The app no longer has this date field and this choice\./);
  assert.equal(reminderProblems({ ...reminder, recipient_gone: true, stand_in_gone: true }).length, 2);
  for (const text of reminderProblems({ ...reminder, missing: ['records', 'date', 'person', 'choice'] })) assert.doesNotMatch(text, /module|collection|manifest/i);
});

test('the way to the reminders stays while there are any, also when no record has a date any more', () => {
  const app = (row: Record<string, unknown>) => normalizeModuleInstallation({ id: 'i', slug: 'vendors', module_id: 'm', enabled: true, ...row })!;
  const file = (...fields: unknown[]) => ({ schema_version: '1', id: 'test.vendors', slug: 'vendors', name: 'Vendors', version: '1.0.0', collections: [{ key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
    fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, ...fields], search: { title_field: 'name', subtitle_fields: [], fields: ['name'] }, views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }] }] });
  const dated = file({ key: 'renews_on', label: 'Renews on', type: 'date' }), undated = file();
  assert.equal(hasRemindersPage(app({ manifest: dated })), true);
  assert.equal(hasRemindersPage(app({ manifest: undated })), false);
  assert.equal(hasRemindersPage(app({ manifest: undated, has_date_reminders: true })), true);
});

test('an update that stopped reminders names them', () => {
  assert.equal(stoppedRemindersText({ module: {}, stopped_reminders: [] }), '');
  assert.equal(stoppedRemindersText(null), '');
  assert.equal(stoppedRemindersText({ stopped_reminders: ['Vendors: 7 days before renews_on'] }), ' A reminder stopped, because the app no longer has what it needs: Vendors: 7 days before renews_on.');
  assert.match(stoppedRemindersText({ stopped_reminders: ['A', 'B'] }), /^ 2 reminders stopped, .* they need: A; B\.$/);
  assert.equal(stoppedRemindersText({ ok: true, stopped_reminders: ['A'] }, true), ' A reminder will stop, because the app will no longer have what it needs: A.');
  assert.equal(stoppedRemindersText({ ok: true, version: '1.0.1' }, true), '');
});

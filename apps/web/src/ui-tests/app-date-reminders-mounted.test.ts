import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// The reminders of one app in Settings. The real screen in Chromium; the API answers as routes/modules.ts does.
let browser: any;
let screen = '';
before(async () => {
  browser = await launch();
  screen = await pageScript(`import { AppDateReminders } from '@/components/apps/app-date-reminders';`, '<AppDateReminders slug="vendors" />');
});
after(async () => { await browser?.close(); });

const reminder = { id: 'r1', collection_key: 'vendors', date_field: 'renews_on', days_before: 7, recipient_field: null, recipient_user_id: 'ada', stand_in_user_id: 'ada', skip_field: null, skip_value: null,
  is_on: true, missing: ['date'], recipient_gone: false, stand_in_gone: false, names_now: { count: 0, told: 0, names: [] } };

async function open(...dates: string[]) {
  const manifest = { schema_version: '1', id: 'test.vendors', slug: 'vendors', name: 'Vendors', version: '1.0.0', collections: [{ key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
    fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, ...dates.map((key) => ({ key, label: key, type: 'date' }))] }] };
  const { tab } = await openPage(browser, screen, '/settings/apps/reminders/vendors', ({ path }) => {
    if (path === '/api/auth/me') return { body: { user: { id: 'ada', name: 'Ada', email: 'ada@example.test', timezone: 'Europe/Paris', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } } };
    if (path === '/api/modules/vendors/date-reminders') return { body: { reminders: [reminder], people: [{ id: 'ada', name: 'Ada' }], max: 20 } };
    if (path === '/api/modules/vendors') return { body: { module: { id: 'i', slug: 'vendors', module_id: 'test.vendors', enabled: true, manifest } } };
    return null;
  });
  await tab.getByRole('button', { name: 'Delete' }).waitFor();
  return tab;
}

test('a stopped reminder of an app without a date field can be deleted, not edited', async () => {
  const tab = await open();
  assert.equal(await tab.getByRole('button', { name: 'Edit' }).count(), 0);
  await tab.getByText('Stopped. The app no longer has this date field. Delete this reminder.').waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Delete' }).isEnabled(), true);
  await tab.close();
});

test('while the app has another date field, a stopped reminder can be edited', async () => {
  const tab = await open('signed_on');
  await tab.getByText('Edit this reminder, or delete it.').waitFor();
  await tab.getByRole('button', { name: 'Edit' }).click();
  await tab.getByRole('heading', { name: 'Edit reminder' }).waitFor();
  await tab.close();
});

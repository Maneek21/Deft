import { appsOf, day, show } from '../apps.mjs';

export const title = 'Links between apps: the invoices of a company on the company\'s page';
export const hosted = false;
// Deft answers 409 for an app that is off. Priya has pages of both apps open while Nadia turns them off.
export const expected = [
  /^409 GET \/api\/modules\/(contacts|invoices)(\/\S*)?$/,
  /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\) \/api\/modules\/(contacts|invoices)(\/\S*)?$/,
];

const LONG = 3500;
const COMPANY = 'Juniper Dental';
const FIRST = ['Amber', 'Birch', 'Cobalt', 'Dune', 'Elder', 'Fjord', 'Garnet', 'Heron', 'Indigo', 'Kestrel', 'Larch', 'Maple'];
const SECOND = ['Bakery', 'Books', 'Cafe', 'Cycles', 'Florist', 'Gallery', 'Garage', 'Hotel', 'Optics', 'Pottery', 'Travel'];
/** The one that is looked for is the oldest: it stands behind the first hundred. */
const COMPANIES = [COMPANY, ...FIRST.flatMap((first) => SECOND.map((second) => `${first} ${second}`))];
const INVOICES = {
  schema_version: '2', id: 'workspace.invoices', slug: 'invoices', version: '1.0.0', name: 'Invoices', description: 'What we billed, and to whom.', icon: 'folder',
  collections: [{
    key: 'invoices', name: 'Invoices', singular_name: 'Invoice',
    fields: [
      { key: 'number', label: 'Invoice number', type: 'text', required: true },
      { key: 'company', label: 'Company', type: 'resource_ref', target: { module_id: 'com.deft.contacts', resource_type: 'companies' } },
      { key: 'amount', label: 'Amount', type: 'number' },
      { key: 'due_on', label: 'Due on', type: 'date' },
      { key: 'status', label: 'Status', type: 'single_select', required: true, default: 'sent', options: [{ value: 'sent', label: 'Sent' }, { value: 'paid', label: 'Paid' }] },
    ],
    search: { title_field: 'number', subtitle_fields: ['status'], fields: ['number', 'status'] },
    views: [
      { key: 'all', name: 'All invoices', type: 'table', fields: ['number', 'company', 'amount', 'due_on', 'status'] },
      { key: 'form', name: 'Add an invoice', type: 'form', fields: ['number', 'amount', 'due_on', 'status'] },
      { key: 'detail', name: 'Invoice', type: 'detail', fields: ['number', 'company', 'amount', 'due_on', 'status'] },
    ],
  }],
  navigation: { default_collection: 'invoices', default_view: 'all' },
};
const invoices = {};
let company = '';

export async function setup({ api }) {
  const apps = appsOf(api);
  if (!(await apps.installed()).some((app) => app.slug === 'contacts')) await api('owner', 'POST', '/api/modules/bundled/contacts/install');
  await apps.install(INVOICES);
  for (const name of COMPANIES) {
    const id = await apps.add('admin', 'contacts', 'companies', { name });
    if (name === COMPANY) company = id;
  }
  const contacts = (await apps.installed()).find((app) => app.slug === 'contacts').id;
  for (const [n, number] of ['INV-2041', 'INV-2042', 'INV-2043', 'INV-2044', 'INV-2045'].entries()) {
    invoices[number] = await apps.add('admin', 'invoices', 'invoices', { number, amount: 480 + 260 * n, due_on: day(6 + 5 * n) });
    const address = `/api/modules/invoices/records/${invoices[number]}/resource-relations/company`;
    if (n < 2) await api('admin', 'PUT', address, {
      refs: [{ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: contacts }, resource_type: 'companies', resource_id: company }],
      expected_revision: (await api('admin', 'GET', address)).relation.revision, idempotency_key: `evidence-link-${number}`,
    });
  }
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api }) {
  const links = (page) => page.getByRole('region', { name: 'Connected resources' });
  const incoming = (page) => page.getByRole('region', { name: 'Linked from other apps' });
  const invoice = async (page, number) => { await page.goto(`/modules/invoices/invoices/${invoices[number]}`); await page.getByRole('heading', { name: number, exact: true }).waitFor(); await links(page).getByText('Company').waitFor(); };
  const companyPage = async (page) => { await page.goto(`/modules/contacts/companies/${company}`); await page.getByRole('heading', { name: COMPANY, exact: true }).waitFor(); };
  const options = (page) => links(page).getByRole('group', { name: 'Company: options' }).getByRole('button');
  const search = (page) => links(page).getByRole('textbox', { name: 'Search Company' });
  const edit = async (page) => { await links(page).getByRole('button', { name: 'Edit' }).click(); await options(page).first().waitFor(); };
  const linkedTo = async (number) => (await api('member', 'GET', `/api/modules/invoices/records/${invoices[number]}/resource-relations/company`)).relation;
  const listed = (page) => incoming(page).getByRole('link').allInnerTexts();
  const turn = async (page, what, name) => {
    const button = page.getByRole('button', { name: `Turn ${what} ${name}`, exact: true });
    await show(button);
    await button.click();
    await page.getByRole('button', { name: `Turn ${what === 'on' ? 'off' : 'on'} ${name}`, exact: true }).waitFor();
  };

  // 1. Choosing among more than a hundred, once for each screen.
  for (const [number, screen] of [['INV-2043', {}], ['INV-2044', { theme: 'dark' }], ['INV-2045', { phone: true }]]) {
    const page = await open('member', screen);
    await invoice(page, number);
    await edit(page);
    await check('The first 25 show, and Deft says that there are more', async () => { await seen(page, 'Showing the first 25. Search to find others.'); return await options(page).count() === 25; });
    await show(search(page));
    await photo(page, 'Choosing a company, the first 25 of 133');
    await search(page).fill('juniper');
    await check('Part of the name finds the one', () => expect.poll(() => options(page).allInnerTexts()).toEqual([COMPANY]));
    await photo(page, 'Found by a part of its name', { whole: true });
    await links(page).getByRole('button', { name: 'Cancel' }).click();
  }
  await check('Looking and cancelling linked nothing', async () => (await linkedTo('INV-2043')).items.length === 0);

  await video('Priya links an invoice to a company, and the company\'s page lists it', ['member'], async (priya) => {
    await invoice(priya, 'INV-2043');
    await step(priya, 'An invoice in the app Invoices has no company yet. Priya presses Edit beside Company');
    await edit(priya);
    await check('The first 25 companies of Contacts', () => seen(priya, 'Showing the first 25. Search to find others.'));
    await show(search(priya));
    await sleep(LONG);
    await step(priya, 'There are 133. She types a part of the name');
    await search(priya).pressSequentially('juniper', { delay: 120 });
    await check('One is left', () => expect.poll(() => options(priya).allInnerTexts()).toEqual([COMPANY]));
    await sleep(LONG);
    await step(priya, 'She picks it and saves');
    await options(priya).first().click();
    await sleep(800);
    await links(priya).getByRole('button', { name: 'Save' }).click();
    await check('The link is on the page and on the server', async () => {
      await links(priya).getByRole('link', { name: COMPANY }).waitFor();
      return (await linkedTo('INV-2043')).items[0].resource.label === COMPANY;
    });
    await sleep(LONG);
    await step(priya, 'She follows the link to the company, in the app Contacts. Its invoices are listed there');
    await links(priya).getByRole('link', { name: COMPANY }).click();
    await priya.getByRole('heading', { name: COMPANY, exact: true }).waitFor();
    await check('Three invoices', () => expect.poll(async () => (await listed(priya)).map((text) => text.split('\n')[0]).sort()).toEqual(['INV-2041', 'INV-2042', 'INV-2043']));
    await show(incoming(priya));
    await sleep(LONG * 1.3);
    await step(priya, 'One press opens the invoice');
    await incoming(priya).getByRole('link', { name: /INV-2041/ }).click();
    await check('It is the invoice, linked to the same company', async () => {
      await priya.getByRole('heading', { name: 'INV-2041', exact: true }).waitFor();
      await links(priya).getByRole('link', { name: COMPANY }).waitFor();
    });
    await sleep(LONG);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await companyPage(page);
    await check('The company lists its three invoices', () => expect.poll(async () => (await listed(page)).length).toBe(3));
    await photo(page, 'The invoices on the page of the company', { whole: true });
  }

  await video('An app that is turned off is not named', ['owner', 'member'], async (nadia, priya) => {
    await nadia.goto('/settings/apps');
    await nadia.getByRole('button', { name: 'Turn off Invoices', exact: true }).waitFor();
    await show(nadia.getByRole('button', { name: 'Turn off Invoices', exact: true }));
    await companyPage(priya);
    await incoming(priya).waitFor();
    await show(incoming(priya));
    await step(priya, 'On the right, Priya sees the invoices of a company. On the left, Nadia is in the settings of the apps');
    await check('Three invoices', async () => (await listed(priya)).length === 3);
    await sleep(LONG);
    await step(nadia, 'Nadia turns Invoices off');
    await turn(nadia, 'off', 'Invoices');
    await check('Deft says that the records are kept', () => nadia.getByText('Invoices is off. Its records are kept, and you can turn it back on at any time.').waitFor({ state: 'attached' }));
    await step(priya, 'Priya opens the company again. Nothing names the app or its invoices');
    await companyPage(priya);
    await sleep(1500);
    await check('No list, no number of invoices, no name', async () => {
      const { links: found } = await api('member', 'GET', `/api/modules/contacts/records/${company}/incoming-links`);
      const text = await priya.locator('body').innerText();
      return found.length === 0 && await incoming(priya).count() === 0 && !/INV-20|Invoices/.test(text);
    });
    await sleep(LONG);
    await step(nadia, 'Nadia turns Invoices on again, and Contacts off');
    await turn(nadia, 'on', 'Invoices');
    await turn(nadia, 'off', 'Contacts');
    await check('Contacts is off', () => nadia.getByText('Contacts is off. Its records are kept, and you can turn it back on at any time.').waitFor({ state: 'attached' }));
    await step(priya, 'Now Priya opens an invoice. Its company reads Not available, without a name');
    await invoice(priya, 'INV-2041');
    await check('Not available, and no name', async () => {
      await links(priya).getByText('Not available', { exact: true }).waitFor();
      const relation = await linkedTo('INV-2041');
      return !(await priya.locator('body').innerText()).includes(COMPANY) && !JSON.stringify(relation).includes(COMPANY);
    });
    await sleep(LONG);
  });

  const page = await open('member');
  await invoice(page, 'INV-2042');
  await links(page).getByText('Not available', { exact: true }).waitFor();
  await photo(page, 'Contacts is off: the invoice says Not available', { whole: true });
  await api('owner', 'PATCH', '/api/modules/contacts', { enabled: true });
  await api('owner', 'PATCH', '/api/modules/invoices', { enabled: false });
  await companyPage(page);
  await until(async () => await incoming(page).count() === 0, 'no list of links');
  await check('The company does not name the app that is off', async () => !/INV-20|Invoices/.test(await page.locator('body').innerText()));
  await photo(page, 'Invoices is off: the company does not name it', { whole: true });
  await api('owner', 'PATCH', '/api/modules/invoices', { enabled: true });
  await companyPage(page);
  await check('Turned on again, every link is back', () => expect.poll(async () => (await listed(page)).length).toBe(3));
  await photo(page, 'Turned on again: every link is back', { whole: true });
}

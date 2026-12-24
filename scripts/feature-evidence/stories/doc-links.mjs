import { API, Session } from '../lib.mjs';

export const title = 'Share a doc with someone who has no account';
export const hosted = false;
// An ended link is opened on purpose: the API answers 404 and the page says that the link does not work any more.
export const expected = [/^404 POST \/api\/file-links\/document$/, /^console: Failed to load resource: .*404.*\/api\/file-links\/document$/];

const text = (value, ...marks) => ({ type: 'text', text: value, ...(marks.length ? { marks } : {}) });
const p = (...content) => ({ type: 'paragraph', content });
const heading = (value) => ({ type: 'heading', attrs: { level: 2 }, content: [text(value)] });
const row = (type, ...values) => ({ type: 'tableRow', content: values.map((value) => ({ type, content: [p(text(value))] })) });

/** A drawn plan of the hall, as a picture file. */
const PLAN = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="440" viewBox="0 0 960 440" font-family="Liberation Sans, sans-serif" font-size="24" text-anchor="middle">
  <rect width="960" height="440" fill="#f8fafc"/><rect x="24" y="24" width="912" height="392" fill="#fff" stroke="#334155" stroke-width="6"/>
  <rect x="60" y="60" width="250" height="130" rx="8" fill="#99f6e4"/><text x="185" y="133">Workshops</text>
  <rect x="355" y="60" width="250" height="130" rx="8" fill="#fde68a"/><text x="480" y="133">Food</text>
  <rect x="650" y="60" width="250" height="130" rx="8" fill="#bfdbfe"/><text x="775" y="133">Stage</text>
  <rect x="60" y="250" width="545" height="110" rx="8" fill="#e2e8f0"/><text x="332" y="313">Makers’ stands</text>
  <rect x="700" y="404" width="130" height="24" fill="#f8fafc"/><text x="765" y="380">Entrance</text></svg>`;

const fair = {};

export async function setup({ api, company, db, visitor }) {
  const { drive } = await api('member', 'POST', '/api/drives', { name: 'Fair handbook', kind: 'private' });
  for (const [person, role] of [['member2', 'view'], ['guest', 'edit']]) {
    await api('member', 'POST', `/api/drives/${drive.id}/members`, { principal_type: 'user', principal_id: company.people[person].id, role });
  }
  const { document: budget } = await api('member', 'POST', '/api/documents', { drive_id: drive.id, title: 'Budget, not final' });
  const { document } = await api('member', 'POST', '/api/documents', { drive_id: drive.id, title: 'Autumn fair: for our visitors' });
  Object.assign(fair, { drive: drive.id, id: document.id, page: `/d/${document.id}`, links: `/api/documents/${document.id}/outside-links` });

  // A file of Priya's in the same drive, for a link.
  const priya = new Session(company.people.member);
  await priya.login();
  const uploaded = await fetch(`${API}/api/drive-files?drive_id=${drive.id}`, {
    method: 'POST', body: 'Hall: twelve lamps.\nEntrance: four lamps.\n', headers: { authorization: `Bearer ${priya.access}`, 'content-type': 'text/plain', 'x-deft-file-name': encodeURIComponent('Lamp list.txt') },
  });
  if (!uploaded.ok) throw new Error(`The upload answered ${uploaded.status}`);
  fair.lamps = (await uploaded.json()).file.id;

  // Priya makes a link to this doc of Leo's, then may only view it: that link has stopped.
  const { drive: suppliers } = await api('admin', 'POST', '/api/drives', { name: 'Suppliers', kind: 'private' });
  const { member: seat } = await api('admin', 'POST', `/api/drives/${suppliers.id}/members`, { principal_type: 'user', principal_id: company.people.member.id, role: 'edit' });
  const { document: terms } = await api('admin', 'POST', '/api/documents', { drive_id: suppliers.id, title: 'Terms for suppliers' });
  const termsLinks = `/api/documents/${terms.id}/outside-links`;
  const { fingerprint } = await api('member', 'POST', `${termsLinks}/preview`);
  fair.stopped = { links: termsLinks, address: (await api('member', 'POST', termsLinks, { days: 7, fingerprint })).path };
  await api('admin', 'PATCH', `/api/drives/${suppliers.id}/members/${seat.id}`, { role: 'view' });

  const drawing = await visitor();
  await drawing.setContent(`<body style="margin:0">${PLAN}</body>`);
  const form = new FormData();
  form.append('file', new Blob([await drawing.locator('svg').screenshot()], { type: 'image/png' }), 'hall-plan.png');
  const picture = await api('member', 'POST', `/api/upload?document_id=${document.id}`, form);

  const content = { type: 'doc', content: [
    heading('Opening day'),
    p(text('The doors open at ten. Entry is free, and '), { type: 'nativeMention', attrs: { kind: 'person', id: company.people.member2.id } }, text(' answers questions at the entrance.')),
    { type: 'table', content: [
      row('tableHeader', 'Time', 'What', 'Where'), row('tableCell', '10:30', 'Paper lantern workshop', 'Workshops'), row('tableCell', '12:00', 'Soup and bread', 'Food'), row('tableCell', '15:00', 'Brass band', 'Stage'),
    ] },
    heading('How to get here'),
    p(text('Take tram 4 to Mill Lane and follow the yellow signs. There is room for bicycles behind the hall, and two parking places near the entrance for people who need them.')),
    p(text('Bring a bag for what you buy, and a jumper: the hall is cool in the morning.')),
    heading('Where things are'),
    { type: 'image', attrs: { fileId: picture.id, alt: 'Plan of the hall' } },
    heading('Still open'),
    p(text('Name badges: '), text('Order the name badges', { type: 'link', attrs: { href: `/tasks?task=${company.tasks['Order the name badges']}` } })),
    p(text('Costs: '), text('Budget, not final', { type: 'link', attrs: { href: `/d/${budget.id}` } })),
  ] };
  // As the editor stores it. A doc nobody has opened yet is read from here.
  await db('UPDATE documents SET content_json = $2::jsonb, ydoc_state = NULL WHERE id = $1', [document.id, JSON.stringify(content)]);
  await db('UPDATE document_attachments SET in_current = true WHERE document_id = $1', [document.id]);
}

export async function run({ open: openPage, visitor, photo, video, step, check, seen, api, until, sleep, company }) {
  // Priya's pages, which are left before Priya is removed: a removal signs them out.
  const priyas = [];
  const open = async (person, screen) => { const page = await openPage(person, screen); if (person === 'member') priyas.push(page); return page; };
  const body = (page) => page.getByLabel('Document body');
  const outside = (page) => page.locator('main article');
  const dialog = (page) => page.getByRole('dialog');
  const bring = async (locator, block = 'center') => { await locator.evaluate((node, at) => node.scrollIntoView({ behavior: 'smooth', block: at }), block); await sleep(900); };
  const openDoc = async (page) => { await page.goto(fair.page); await body(page).getByText('The doors open at').waitFor(); await body(page).getByRole('img', { name: 'Plan of the hall' }).waitFor(); };
  const openShare = async (page) => { await page.getByRole('button', { name: 'Share', exact: true }).click(); await dialog(page).waitFor(); };
  const openPreview = async (page) => { await openShare(page); await dialog(page).getByRole('button', { name: 'Share outside' }).click(); await dialog(page).locator('[data-outside-preview] article img').waitFor(); };
  const makeLink = async () => {
    const { fingerprint } = await api('member', 'POST', `${fair.links}/preview`);
    return (await api('member', 'POST', fair.links, { days: 7, fingerprint })).path;
  };
  const refused = (call, status) => call.then(() => false, (error) => error.status === status);
  const secrets = ['Order the name badges', 'Budget, not final', 'Fair handbook'];

  await video('From a doc to a page anyone can read', ['member', { person: 'visitor', phone: true, name: 'Ines, no account' }], async (priya, ines) => {
    let address;
    await openDoc(priya);
    await ines.goto('about:blank');

    await step(priya, 'Priya has a doc for visitors, with a table and the name of a colleague');
    await body(priya).locator('table').hover();
    await check('The table and the colleague are in the doc', async () => { await seen(priya, 'Paper lantern workshop'); await seen(priya, /Tomas Lindqvist/); });

    await step(priya, 'Further down are a picture and links to a task and to another doc');
    await bring(body(priya).getByText('Order the name badges'));
    await check('The task and the other doc are named', async () => { await seen(priya, 'Order the name badges'); await seen(priya, 'Budget, not final'); });

    await step(priya, 'Priya opens Share. At the end are the links for people outside');
    await openShare(priya);
    await bring(dialog(priya).getByRole('button', { name: 'Share outside' }));
    await check('No link exists yet', () => dialog(priya).getByText('No links.', { exact: false }).waitFor());

    await step(priya, 'Share outside shows the page first, and says what is left out');
    await dialog(priya).getByRole('button', { name: 'Share outside' }).click();
    await dialog(priya).locator('[data-outside-preview] article img').waitFor();
    await check('The list says 1 task and 1 doc', async () => (await dialog(priya).locator('[data-left-out-list] li').allInnerTexts()).join() === '1 task,1 doc');

    await step(priya, 'In the copy, the task and the other doc are only “Not part of this copy”');
    await bring(dialog(priya).locator('[data-outside-preview] [data-left-out]').first());
    await check('Neither name is in the preview', async () => {
      const shown = await dialog(priya).locator('[data-outside-preview]').innerText();
      return shown.split('Not part of this copy').length === 3 && !secrets.some((secret) => shown.includes(secret));
    });

    await step(priya, 'Priya makes the link and sends it to Ines');
    await dialog(priya).getByRole('button', { name: 'Make link' }).click();
    await check('The link is ready', async () => {
      await seen(priya, 'Your link is ready');
      address = await priya.getByRole('textbox', { name: 'Link' }).inputValue();
      return address.includes('/d-shared#');
    });

    await step(ines, 'Ines, on the right, has no account. Ines opens the link on a phone');
    await ines.goto(address);
    await outside(ines).locator('img').waitFor();
    await check('Ines reads the doc without signing in', () => seen(ines, /The doors open at ten/));

    await step(ines, 'Ines reads down to the plan of the hall');
    await bring(outside(ines).locator('img'), 'end');
    await check('The picture is there', () => outside(ines).locator('img').evaluate((image) => image.complete && image.naturalWidth > 0));

    await step(ines, 'At the end: the gaps, and the day the link ends');
    await bring(outside(ines).locator('footer'));
    await check('Nothing of the workspace is on the page', async () => {
      await seen(ines, 'This is a copy. The link ends on');
      const shown = await ines.content();
      return !secrets.some((secret) => shown.includes(secret)) && !shown.includes(company.tasks['Order the name badges']);
    });
  });

  // The link made in the first video goes, so the next one starts with one link.
  for (const link of (await api('member', 'GET', fair.links)).links) await api('member', 'DELETE', `${fair.links}/${link.id}`);
  const address = await makeLink();

  await video('The doc changes, the copy waits, the link ends', ['member', { person: 'visitor', phone: true, theme: 'dark', name: 'Ines, no account' }], async (priya, ines) => {
    const sees = (page, words) => outside(page).getByText(words).waitFor();
    await openDoc(priya);
    await ines.goto(address);
    await sees(ines, /The doors open at ten/);

    await step(priya, 'Ines, on the right, has the link open. Priya changes the hour in the doc');
    const line = body(priya).getByText('The doors open at ten.');
    await line.click({ position: { x: 4, y: 8 } });
    await priya.keyboard.press('Home');
    for (let n = 0; n < 'The doors open at '.length; n += 1) await priya.keyboard.press('ArrowRight');
    for (let n = 0; n < 'ten'.length; n += 1) await priya.keyboard.press('Shift+ArrowRight');
    await priya.keyboard.type('nine', { delay: 120 });
    await check('The doc says nine', () => body(priya).getByText('The doors open at nine.').waitFor());

    await step(ines, 'Ines loads the page again. It still says ten');
    await ines.reload();
    await check('The page outside has the old text', () => sees(ines, /The doors open at ten/));

    await step(priya, 'Priya opens Share and chooses Update the copy');
    await openShare(priya);
    const update = dialog(priya).getByRole('button', { name: /^Update the copy behind/ });
    await bring(update);
    await update.click();
    await dialog(priya).locator('[data-outside-preview] article img').waitFor();
    await bring(dialog(priya).locator('[data-outside-preview]').getByText('The doors open at nine.'));
    await check('The preview has the new text', () => dialog(priya).locator('[data-outside-preview]').getByText('The doors open at nine.').waitFor());

    await step(priya, 'Priya puts the new copy in place of the old one');
    await dialog(priya).getByRole('button', { name: 'Update the copy' }).click();
    await check('Deft says that the copy is updated', () => seen(priya, 'People with the link see the new copy now.'));

    await step(ines, 'Ines loads the same link again. Now it says nine');
    await ines.reload();
    await check('The page outside has the new text', () => sees(ines, /The doors open at nine/));

    await step(priya, 'Priya turns the link off');
    await dialog(priya).getByRole('button', { name: 'Done' }).click();
    const off = dialog(priya).getByRole('button', { name: /^Turn off the link/ });
    await bring(off);
    await off.click();
    await priya.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off', exact: true }).click();
    await check('The link is gone from the list', () => seen(priya, 'Link turned off.'));

    await step(ines, 'Ines loads the page once more. The link does not work any more');
    await ines.reload();
    await check('Ines is told so', () => seen(ines, 'This link doesn’t work any more'));
  });

  const live = await makeLink();
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await openDoc(page);
    if (!screen.theme && !screen.phone) await photo(page, 'The doc in the workspace', { whole: true });
    await openPreview(page);
    await photo(page, 'The preview, with what is left out');
    if (!screen.theme) { await bring(dialog(page).locator('[data-outside-preview] [data-left-out]').first()); await photo(page, 'The preview, where the task was'); }
  }
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await visitor(screen);
    await page.goto(live);
    await outside(page).locator('img').waitFor();
    await photo(page, screen.phone && screen.theme ? 'The page outside, dark' : 'The page outside');
  }

  const member = await open('member');
  await openDoc(member);
  await openShare(member);
  await dialog(member).locator('[data-document-link]').waitFor();
  await photo(member, 'The links of a doc in Share');
  for (const screen of [{}, { phone: true }]) {
    const owner = await open('owner', screen);
    await owner.goto('/settings/links');
    await owner.locator('[data-workspace-link]').nth(1).waitFor();
    await check('An owner who cannot open the docs sees that links exist, without the titles', async () => {
      const shown = (await owner.locator('[data-workspace-link]').allInnerTexts()).join();
      return shown.split('A doc you can’t open').length === 3 && !shown.includes('Autumn fair') && !shown.includes('Terms for suppliers');
    });
    await photo(owner, 'Every link of the workspace, in Settings');
  }

  const guest = await open('guest');
  await openDoc(guest);
  await openShare(guest);
  await check('A guest who may edit the doc is not offered Share outside', async () => {
    await seen(guest, 'Hana Mori');
    return await dialog(guest).getByText('People outside').count() === 0 && await dialog(guest).getByRole('button', { name: 'Share outside' }).count() === 0;
  });
  await photo(guest, 'Share, for a guest who may edit: no Share outside');

  for (const [who, person, status] of [['A guest who may edit the doc', 'guest', 403], ['A member who may only read it', 'member2', 403], ['Someone in another workspace', 'outsider', 404]]) {
    await check(`${who} is refused the preview by the API`, () => refused(api(person, 'POST', `${fair.links}/preview`), status));
    await check(`${who} is refused a new link by the API`, () => refused(api(person, 'POST', fair.links, { days: 7, fingerprint: '0'.repeat(64) }), status));
    await check(`${who} is refused the list of links by the API`, () => refused(api(person, 'GET', fair.links), status));
  }
  const links = (await api('member', 'GET', fair.links)).links;
  await check('Someone in another workspace cannot turn the link off', () => refused(api('outsider', 'DELETE', `${fair.links}/${links[0].id}`), 404));

  await api('member', 'DELETE', `${fair.links}/${links[0].id}`);
  for (const screen of [{}, { phone: true }]) {
    const page = await visitor(screen);
    await page.goto(live);
    await check('A link that was turned off shows nothing of the doc', async () => { await seen(page, 'This link doesn’t work any more'); return !(await page.content()).includes('Autumn fair'); });
    await photo(page, 'A link that was turned off');
  }

  // Priya leaves. The links Priya could still make then keep working until their end date.
  for (const page of priyas) await page.goto('about:blank');
  await api('member', 'POST', `/api/drives/${fair.drive}/members`, { principal_type: 'user', principal_id: company.people.admin.id, role: 'edit' });
  /** Leo's question before Priya is removed, with its line about links. */
  const askRemoval = async (page) => {
    await page.goto('/settings/members');
    await page.getByRole('button', { name: /Priya Anand/ }).first().click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    const line = page.getByTestId('offboarding-links');
    await line.waitFor();
    return line;
  };
  // The file of one more link is in the trash when Priya leaves.
  const waits = (await api('member', 'POST', `/api/drive-files/${fair.lamps}/links`, { days: 30, version: 1 })).path;
  await api('member', 'DELETE', `/api/drive-files/${fair.lamps}`);
  const SAYS = '2 links outside they made keep working until their end date. 1 more link doesn’t work now, because its file or doc is in the trash or blocked. It works again if that changes. You can turn them off in Settings, Links outside.';
  const [stays, other] = [await makeLink(), await makeLink()];
  const shows = async (address) => { const page = await visitor(); await page.goto(address); await page.locator('main').getByText(/The doors open at|This link doesn’t work any more/).first().waitFor(); return await page.getByText('This link doesn’t work any more').count() === 0; };
  await check('The link to a doc Priya may only view has stopped already', async () => !(await shows(fair.stopped.address)));
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('admin', screen);
    const line = await askRemoval(page);
    await check('The question before the removal says that two links stay, that one more waits for its file, and where to turn them off', async () => (await line.innerText()).trim() === SAYS);
    await line.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await photo(page, screen.phone && screen.theme ? 'The question before Priya is removed, dark' : 'The question before Priya is removed');
  }

  await video('Priya leaves, and the page outside stays until an admin turns it off', ['admin', { person: 'visitor', phone: true, name: 'Ines, no account' }], async (leo, ines) => {
    await leo.goto('/settings/members');
    await leo.getByRole('button', { name: /Priya Anand/ }).first().waitFor();
    await ines.goto(stays);
    await outside(ines).locator('img').waitFor();

    await step(leo, 'Ines, on the right, reads a page Priya shared. Leo, an admin, opens Priya in People');
    await leo.getByRole('button', { name: /Priya Anand/ }).first().click();
    await check('Priya’s page has Remove', () => leo.getByRole('button', { name: 'Remove', exact: true }).waitFor());

    await step(leo, 'Leo chooses Remove. The question says that two links outside keep working, and one waits for its file');
    await leo.getByRole('button', { name: 'Remove', exact: true }).click();
    await check('The line names both numbers and the place to turn them off', async () => {
      const line = leo.getByTestId('offboarding-links');
      await line.waitFor();
      await line.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      return (await line.innerText()).trim() === SAYS;
    });

    await step(leo, 'Priya’s open tasks go to Tomas, and Leo removes Priya');
    await leo.getByTestId('offboarding-replacement-select').selectOption({ label: 'Tomas Lindqvist - Engineer' });
    await leo.getByRole('button', { name: 'Transfer and remove' }).click();
    await check('Priya can’t ask the API for anything any more', () => until(() => api('member', 'GET', fair.links).then(() => false, () => true), 'Priya is out'));

    await step(ines, 'Ines loads the page again. It is still there, with its picture');
    await ines.reload();
    await outside(ines).locator('img').waitFor();
    await bring(outside(ines).locator('img'), 'end');
    await check('The picture is there', () => outside(ines).locator('img').evaluate((image) => image.complete && image.naturalWidth > 0));

    await step(leo, 'Leo opens the doc and its Share window. The links say “(left)”');
    await openDoc(leo);
    await openShare(leo);
    const rows = dialog(leo).locator('[data-document-link]');
    await rows.nth(1).waitFor();
    await bring(rows.last());
    await check('Both links have Priya’s name and “(left)”', async () => (await rows.allInnerTexts()).every((shown) => shown.includes('Priya Anand (left)') && !shown.includes('Doesn’t work')));

    await step(leo, 'Leo turns off the link Ines has');
    const off = rows.last().getByRole('button', { name: /^Turn off the link/ });
    await off.click();
    await leo.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off', exact: true }).click();
    await check('One link is left', () => until(async () => await rows.count() === 1, 'the link leaves the list'));

    await step(ines, 'Ines loads the page once more. Now the link is gone');
    await ines.reload();
    await check('Ines reads that the link doesn’t work', () => seen(ines, 'This link doesn’t work any more'));
  });

  await check('Priya’s other link still works', () => shows(other));
  await check('The link that had stopped before Priya left stays dead', async () => !(await shows(fair.stopped.address)));
  await check('It is on no list any more', async () => (await api('admin', 'GET', fair.stopped.links)).links.length === 0);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto('/settings/links');
    await seen(page, /Made by Priya Anand \(left\)/);
    const waiting = page.locator('[data-workspace-link]').filter({ hasText: 'A file in the trash' });
    await check('The link whose file is in the trash is listed too, and can be turned off there', async () => {
      await waiting.waitFor();
      const shown = await waiting.innerText();
      return shown.includes('Priya Anand (left)') && shown.includes('Doesn’t work now') && await waiting.getByRole('button', { name: /^Turn off/ }).count() === 1;
    });
    await photo(page, 'Links outside after Priya left');
  }

  // The file comes back, and so does its link.
  const restorer = await open('admin', { phone: true });
  await restorer.goto(`/drive/${fair.drive}?tab=trash`);
  await restorer.getByRole('button', { name: 'Restore Lamp list.txt' }).tap();
  await check('Leo, who restores the file, reads that its links work again', () => seen(restorer, 'Its links for people outside work again.'));
  await photo(restorer, 'After restoring a file whose link Priya made');
  const reader = await visitor({ phone: true });
  await reader.goto(waits);
  await check('Someone without an account opens the link of the restored file', async () => { await reader.getByRole('heading', { name: 'Lamp list.txt' }).waitFor(); return reader.getByRole('button', { name: 'Download' }).isVisible(); });
  await photo(reader, 'The link of the restored file, for someone without an account');
  for (const [person, who] of [['member2', 'A member'], ['guest', 'A guest']]) {
    const page = await open(person);
    await page.goto('/settings/links');
    await check(`${who} can’t see the workspace’s links`, async () => { await seen(page, 'Only workspace owners and admins can see this page.'); return refused(api(person, 'GET', '/api/file-links?documents=1'), 403); });
  }
}

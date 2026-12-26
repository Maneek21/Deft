// Writing in documents and in a task's description. With STORY_SIDE=before, on an older commit, the photos show how it
// was and only the checks that hold there are asked.
const side = process.env.STORY_SIDE === 'before' ? 'before' : 'after';
const after = side === 'after';

export const title = `Writing in documents (${side})`;
export const hosted = false;
// Offline is a part of the story, and what cannot be reached then is told in the console.
export const expected = ['net::ERR_INTERNET_DISCONNECTED', /WebSocket connection to .* failed/, 'Failed to fetch RSC payload', 'page error: Failed to fetch',
  // A read begun offline is sent again once the connection is back, and one document is deleted by then.
  ...(after ? [/404.*\/api\/documents\/[^ ]*\/authors/] : []),
  // The older version sends a long text, and no AI service is set up here.
  ...(after ? [] : ['/api/ai/transform'])];

const text = (value) => ({ type: 'text', text: value });
const line = (id, value) => ({ type: 'paragraph', attrs: { id }, content: [text(value)] });
const list = (id, points) => ({ type: 'bulletList', attrs: { id }, content: points.map((point, at) => ({ type: 'listItem', content: [line(`${id}-${at}`, point)] })) });
const doc = (...content) => ({ type: 'doc', content });
const point = (level, sign, words) => `<p class=MsoListParagraphCxSpMiddle style='margin-left:${level * 36}pt;text-indent:-18.0pt;mso-list:l0 level${level} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${sign}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span><![endif]>${words}</p>`;
const FROM_WORD = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><h2>Before the doors open</h2>${point(1, '·', 'Hang the <b>lamps</b>')}${point(2, 'o', 'Two at the stage')}${point(2, 'o', 'One at the door')}${point(1, '·', 'Put out the chairs')}<p class=MsoNormal>On the day:</p>${point(1, '1.', 'Test the sound')}${point(1, '2.', 'Open the doors')}</body></html>`;

const made = {};

export async function setup({ api, db, company }) {
  const [{ id: defty }] = await db("SELECT id FROM users WHERE email = 'deft-agent@system.local'");
  const [{ org_id: org }] = await db('SELECT org_id FROM org_members WHERE user_id = $1', [company.people.member.id]);
  const create = async (name, title, json) => { made[name] = (await api('member', 'POST', '/api/documents', { title, json })).document.id; return made[name]; };
  await create('handbook', 'Fair handbook', doc(line('h1', 'The fair opens on Saturday at ten.'), line('h2', 'Order the blue lamps before Thursday.'), line('h3', 'Nadia has the keys to the hall.')));
  await create('packing', 'Packing list', doc(line('p1', 'Everything that goes into the van.'), list('p2', ['Order the paper', 'Call the printer', 'Fold the maps', 'Pack the boxes'])));
  await create('stalls', 'Stalls', doc(line('s1', 'Who stands where.')));
  await create('toggles', 'Notes for helpers', doc(line('t1', 'Read this before the fair.'),
    { type: 'details', attrs: { id: 't2', open: false }, content: [{ type: 'detailsSummary', content: [text('What to wear')] }, { type: 'detailsContent', content: [line('t3', 'Dark trousers and the green shirt.')] }] }, line('t4', 'Ask Leo when something is missing.')));

  const drives = await api('member', 'GET', '/api/drives');
  made.drive = drives.drives.find((drive) => drive.is_mine || drive.kind === 'personal').id;

  // Defty's proposals, as its answers store them: no AI service is asked in a story.
  await db('INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, \'member\') ON CONFLICT DO NOTHING', [org, defty]);
  const spaces = await api('member', 'GET', '/api/spaces');
  const listed = Array.isArray(spaces) ? spaces : spaces.spaces;
  let chat = listed.find((space) => space.type === 'dm' && JSON.stringify(space).includes(defty))?.id;
  if (!chat) chat = (await api('member', 'POST', '/api/spaces/dm', { user_ids: [defty] })).id;
  made.chat = chat;
  const suggest = async (documentId, says, summary, base, proposed, changed, ops, minutes) => {
    const [{ id: message }] = await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at)
      VALUES (gen_random_uuid()::text, $1, $2, $3, $4, '{"is_agent_reply": true}'::jsonb, now() - make_interval(mins => $5)) RETURNING id`, [org, chat, defty, says, minutes]);
    const [{ revision }] = await db('SELECT revision FROM documents WHERE id = $1', [documentId]);
    const [{ id: action }] = await db(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, params, approval_tier, approval_status)
      VALUES (gen_random_uuid()::text, $1, $2, $3, $4, 'mention', 'edit_document', $5::jsonb, 'quick', 'pending') RETURNING id`,
    [org, company.people.member.id, chat, message, JSON.stringify({ document_id: documentId, summary })]);
    const [{ id }] = await db(`INSERT INTO document_suggestions (id, org_id, document_id, action_id, asker_user_id, agent_user_id, base_json, base_revision, ops, proposed_json, changed_block_ids)
      VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9::jsonb, $10) RETURNING id`,
    [org, documentId, action, company.people.member.id, defty, JSON.stringify(base), revision, JSON.stringify(ops), JSON.stringify(proposed), changed]);
    await db(`UPDATE agent_actions SET params = params || jsonb_build_object('suggestion_id', $2::text) WHERE id = $1`, [action, id]);
    return { action, id };
  };
  const stored = async (id) => (await db('SELECT content_json FROM documents WHERE id = $1', [id]))[0].content_json;
  const replaced = (base, id, node) => ({ ...base, content: base.content.map((block) => (block.attrs.id === id ? node : block)) });

  await api('member', 'POST', `/api/documents/${made.packing}/versions`, { name: 'First list' });
  const packing = await stored(made.packing);
  made.points = await suggest(made.packing, 'I have an idea for the packing list.', 'Say when, and add the last step', packing,
    replaced(packing, 'p2', list('p2', ['Order the paper', 'Call the printer today', 'Fold the maps twice', 'Pack the boxes', 'Lock the van'])),
    ['p2'], [{ op: 'replace', block_id: 'p2', markdown: '- Order the paper\n- Call the printer today\n- Fold the maps twice\n- Pack the boxes\n- Lock the van' }], 12);
  const stalls = await stored(made.stalls);
  made.first = await suggest(made.stalls, 'Shall I add the food stalls?', 'Add the food stalls', stalls,
    replaced(stalls, 's1', line('s1', 'Who stands where. Food is by the door.')), ['s1'], [{ op: 'replace', block_id: 's1', markdown: 'Who stands where. Food is by the door.' }], 8);
  const helpers = await stored(made.toggles);
  made.second = await suggest(made.toggles, 'The notes for helpers could be shorter.', 'Shorten the first line', helpers,
    replaced(helpers, 't1', line('t1', 'Read this first.')), ['t1'], [{ op: 'replace', block_id: 't1', markdown: 'Read this first.' }], 4);

  made.task = company.tasks['Draw the floor plan'];
  made.long = company.tasks['Test the ticket page'];
  await api('member', 'PATCH', `/api/tasks/${made.long}`, { description: `<p>${'The page shows a ticket. '.repeat(850)}</p><p></p>` });
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep }) {
  /** A check of what is new: asked only of the new version. */
  const now = (what, run) => (after ? check(what, run) : undefined);
  const name = (value) => `${side}-${value}`;
  const body = (page) => page.getByLabel('Document body');
  const ready = async (page, id, words) => { await page.goto(`/d/${id}`); await seen(page, words); await page.locator('[data-testid="document-toolbar"]').waitFor(); };
  /** Selects a word of the text, as two quick presses on it do. */
  const selectWord = async (page, word) => {
    const at = await body(page).evaluate((element, wanted) => {
      const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const from = walk.currentNode.data.indexOf(wanted);
        if (from < 0) continue;
        const range = document.createRange();
        range.setStart(walk.currentNode, from);
        range.setEnd(walk.currentNode, from + wanted.length);
        const box = range.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      return null;
    }, word);
    await page.mouse.dblclick(at.x, at.y);
  };
  /** A connection to cut and give back. The browser's own switch leaves the open live connection of a document as it is. */
  const cuttable = async (page) => {
    const open = new Set();
    let cut = false;
    await page.routeWebSocket(/\/api\/collab/, (socket) => {
      if (cut) { socket.close({ code: 1011 }); return; }
      const server = socket.connectToServer();
      open.add(socket);
      socket.onClose((code, reason) => { open.delete(socket); void server.close({ code, reason }).catch(() => {}); });
    });
    return async (off) => {
      cut = off;
      await page.context().setOffline(off);
      if (off) await Promise.all([...open].map((socket) => socket.close({ code: 1011 })));
    };
  };

  await video('Text typed offline is there after another page', ['member'], async (priya) => {
    const offline = await cuttable(priya);
    await ready(priya, made.handbook, 'Nadia has the keys to the hall.');
    // Both pages are loaded once, as in any day's work.
    await priya.getByRole('link', { name: 'Tasks', exact: true }).first().click();
    await priya.waitForURL('**/tasks**');
    await seen(priya, 'Print the posters');
    await priya.goBack();
    await seen(priya, 'Nadia has the keys to the hall.');

    await step(priya, 'Priya has the handbook open, and her connection is gone');
    await offline(true);
    await check('The page says so, and still shows the text', async () => { await seen(priya, /You’re offline\./); await seen(priya, 'Nadia has the keys to the hall.'); });

    await step(priya, 'She goes on writing');
    await body(priya).getByText('Nadia has the keys to the hall.').click();
    await priya.keyboard.press('End');
    await priya.keyboard.type(' Leo has the second set.', { delay: 60 });
    await check('Her words are on the page', () => seen(priya, /Leo has the second set\./));

    await step(priya, 'She opens Tasks in the side menu');
    await priya.getByRole('link', { name: 'Tasks', exact: true }).first().click();
    await check('The tasks show', () => seen(priya, 'Print the posters'));

    await step(priya, 'She goes back to the handbook, still without a connection');
    await priya.goBack();
    await now('Her words are still there', () => seen(priya, /Leo has the second set\./));
    // The older version shows nothing until the connection is back.
    if (!after) { await offline(false); await seen(priya, 'Nadia has the keys to the hall.'); await sleep(2000); }
    await photo(priya, name('typed offline, back from tasks'));
    await sleep(1500);

    await step(priya, 'She leaves again, and the connection returns while she is on another page');
    await priya.getByRole('link', { name: 'Tasks', exact: true }).first().click();
    await seen(priya, 'Print the posters');
    if (after) await offline(false);
    await now('The server has her words, with the handbook closed', () => until(async () =>
      JSON.stringify(await api('member', 'GET', `/api/documents/${made.handbook}?content=1`)).includes('Leo has the second set.'), 'the words are saved', 60_000));
    await check('The tasks still show', () => seen(priya, 'Print the posters'));

    await step(priya, 'She opens the handbook once more');
    await priya.goBack();
    await check('The handbook shows', () => seen(priya, /The fair opens on Saturday/));
    await now('Her words are in it', () => seen(priya, /Leo has the second set\./));
    if (!after) await check('The older version has lost them', async () => (await priya.getByText('Leo has the second set.').count()) === 0);
    await sleep(3000);
  });

  const page = await open('member');

  // Words typed offline in a document that is deleted before the connection is back.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    if (!after) break;
    const title = 'Lamps for the hall';
    const { id } = (await api('member', 'POST', '/api/documents', { title, json: doc(line('l1', 'Six lamps are in the cellar.')) })).document;
    const late = await open('member', screen);
    const offline = await cuttable(late);
    const leave = async () => {
      if (screen.phone) await late.getByRole('button', { name: /menu|navigation/i }).first().click();
      await late.getByRole('link', { name: 'Tasks', exact: true }).first().click();
      await seen(late, 'Print the posters');
    };
    await ready(late, id, 'Six lamps are in the cellar.');
    await leave();
    await late.goBack();
    await seen(late, 'Six lamps are in the cellar.');
    await offline(true);
    await seen(late, /You’re offline\./);
    await body(late).getByText('Six lamps are in the cellar.').click();
    await late.keyboard.press('End');
    await late.keyboard.type(' Two are broken.');
    await leave();
    await api('member', 'DELETE', `/api/documents/${id}`);
    await offline(false);
    await check('It says which changes were not saved', () => late.getByText('The last changes to “Lamps for the hall” were not saved').waitFor({ timeout: 60_000 }));
    await photo(late, name('changes that could not be saved'));
  }

  // The first words of a new document.
  await page.goto(`/drive/${made.drive}`);
  await page.getByRole('button', { name: 'New document', exact: true }).first().click();
  await page.waitForURL('**/d/**');
  await page.locator('[data-testid="document-toolbar"]').waitFor();
  await sleep(500);
  const address = page.url();
  await page.keyboard.type('Things to ask the caterer');
  await now('The first words are in the text, without a press on it', () => body(page).getByText('Things to ask the caterer').waitFor());
  await photo(page, name('a new document takes the first words'));
  if (!after) { await page.goto(address); await page.locator('[data-testid="document-toolbar"]').waitFor(); }

  // The menu, and what it puts in.
  await body(page).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/t');
  const menu = page.locator('.deft-menu-surface');
  await menu.getByRole('button', { name: /^Toggle/ }).waitFor();
  await photo(page, name('the menu after a slash and t'));
  await menu.getByRole('button', { name: /^Toggle/ }).click();
  await now('Toggle puts in a toggle', () => page.locator('.deft-toggle').waitFor());
  await sleep(300);
  await photo(page, name('what a press on Toggle puts in'));

  // A toggle, opened with the mouse and with a finger.
  for (const screen of [{}, { phone: true }]) {
    const helper = await open('member', screen);
    await ready(helper, made.toggles, 'What to wear');
    const toggle = helper.locator('.deft-toggle');
    const box = await toggle.boundingBox();
    if (screen.phone) await helper.touchscreen.tap(box.x + 12, box.y + 20); else await helper.mouse.click(box.x + 12, box.y + 16);
    await now('A press on the arrow opens it', () => seen(helper, 'Dark trousers and the green shirt.'));
    await photo(helper, name('a toggle after a press on its arrow'));
    if (after) { await helper.locator('.deft-toggle > button').click(); await until(async () => !(await helper.getByText('Dark trousers').isVisible()), 'it is closed again'); }
  }

  // A table with its bar.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const planner = await open('member', screen);
    await planner.goto(`/drive/${made.drive}`);
    await planner.getByRole('button', { name: 'New document', exact: true }).first().click();
    await planner.waitForURL('**/d/**');
    await body(planner).click();
    if (screen.phone) await planner.getByRole('button', { name: 'Format' }).click();
    await planner.getByRole('button', { name: 'Table', exact: true }).click();
    for (const word of ['Stall', 'Who', 'From']) { await planner.keyboard.type(word); await planner.keyboard.press('Tab'); }
    if (after) {
      const bar = planner.getByRole('toolbar', { name: 'Table' });
      await bar.getByRole('button', { name: 'Add column' }).click();
      await bar.getByRole('button', { name: 'Add row' }).click();
      await check('The table has a row and a column more', async () => (await planner.locator('tr').count()) === 4 && (await planner.locator('tr').first().locator('th').count()) === 4);
    }
    await photo(planner, name('a table with the cursor in it'));
    if (!after) continue;
    // Scrolled out of view, the table takes its bar along.
    await planner.keyboard.press('Control+End');
    for (let n = 1; n <= 40; n += 1) { await planner.keyboard.type(`Line ${n}`); await planner.keyboard.press('Enter'); }
    await planner.locator('tr').nth(1).locator('td').first().click();
    const bar = planner.getByRole('toolbar', { name: 'Table' });
    await bar.waitFor();
    await planner.locator('main[data-print-main]').evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await check('The bar is gone while the table is out of view', () => bar.waitFor({ state: 'hidden' }));
    await photo(planner, name('below a table that is out of view'));
  }

  // A list from Word, in a task's description.
  await page.goto(`/tasks?task=${made.task}`);
  const description = page.getByLabel('Task description');
  await description.click();
  await description.evaluate((element, html) => {
    const data = new DataTransfer();
    data.setData('text/html', html);
    data.setData('text/plain', 'Before the doors open');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, FROM_WORD);
  await seen(page, 'Put out the chairs');
  await now('The points are lists, one inside the other', async () => (await description.locator('ul > li').count()) === 4 && (await description.locator('ul ul > li').count()) === 2 && (await description.locator('ol > li').count()) === 2);
  await photo(page, name('a list from Word in a task'));

  // An AI action on a text that is too long.
  const reader = await open('member');
  await reader.goto(`/tasks?task=${made.long}`);
  await reader.getByLabel('Task description').locator('p').last().click();
  await reader.keyboard.press('Control+End');
  await reader.keyboard.type('/expand');
  await reader.locator('.deft-menu-surface').getByRole('button', { name: /^Expand/ }).click();
  await now('It is refused with words', () => seen(reader, /This text is too long for AI/));
  await photo(reader, name('an AI action on a very long text'));

  // A comment whose words are deleted.
  const writer = await open('member');
  await ready(writer, made.handbook, 'Order the blue lamps before Thursday.');
  await selectWord(writer, 'lamps');
  await writer.getByRole('button', { name: 'Comment', exact: true }).click();
  const comment = writer.getByRole('textbox', { name: /comment/i }).last();
  await comment.pressSequentially('Are they still in the shop? @De');
  await sleep(700);
  await now('The list offers no Defty', async () => (await writer.locator('.deft-menu-item').filter({ hasText: 'Defty' }).count()) === 0);
  await photo(writer, name('the names a comment offers'));
  for (let n = 0; n < 4; n += 1) await writer.keyboard.press('Backspace');
  await writer.keyboard.press('Control+Enter');
  await writer.locator('[data-comment-id]').first().waitFor();
  await selectWord(writer, 'lamps');
  await writer.keyboard.press('Backspace');
  await until(async () => !(await body(writer).innerText()).includes('lamps'), 'the word is gone');
  await sleep(after ? 0 : 9_000);
  await now('The comment says that its text was removed', () => writer.getByText('The text this was on was removed').waitFor({ timeout: 30_000 }));
  await photo(writer, name('a comment whose words were deleted'));

  // A suggested list, point by point. On the phone it is looked at, at the desk it is accepted.
  for (const screen of [{ phone: true }, {}]) {
    const reviewer = await open('member', screen);
    await reviewer.goto(`/d/${made.packing}?review=${made.points.id}`);
    await seen(reviewer, 'Everything that goes into the van.');
    if (screen.phone) { await reviewer.getByRole('button', { name: 'List', exact: true }).click(); await sleep(500); }
    if (after) {
      await reviewer.getByRole('checkbox', { name: 'Include change 2' }).focus();
      await reviewer.keyboard.press('Space');
      await check('Three changes, two of them chosen', () => seen(reviewer, 'Accept 2 of 3'));
    } else await seen(reviewer, 'Accept all');
    await photo(reviewer, name('a suggested list'));
    if (screen.phone || !after) continue;
    await reviewer.getByRole('button', { name: 'Accept 2 of 3' }).click();
    await seen(reviewer, 'Accepted 2 of 3 changes.');
    await check('The chosen points are in the list, the other is as it was', async () => {
      await body(reviewer).getByText('Call the printer today').waitFor();
      await body(reviewer).getByText('Lock the van').waitFor();
      return (await body(reviewer).getByText('Fold the maps', { exact: true }).count()) === 1;
    });
    await photo(reviewer, name('the list with two of three points'));
    // What agents changed, in the history.
    await reviewer.getByRole('button', { name: 'History' }).click();
    await reviewer.getByRole('button', { name: 'Show changes' }).click();
    const changes = reviewer.getByRole('region', { name: 'Show changes' });
    await changes.getByText('Agents only').click();
    await changes.getByRole('button', { name: 'From version' }).click();
    await reviewer.getByRole('menuitemradio').last().click();
    await changes.getByRole('button', { name: 'Show changes' }).click();
    await check('It says that paragraphs are shown whole', () => seen(reviewer, /each shown whole/));
    await photo(reviewer, name('changes by agents'));
  }

  // One suggestion accepted, the next one rejected.
  await api('member', 'POST', `/api/agent/actions/${made.first.action}/approve`, {});
  await api('member', 'POST', `/api/agent/actions/${made.second.action}/reject`, {});
  const chat = await open('member');
  await chat.goto(`/chat?space=${made.chat}`);
  await seen(chat, 'The notes for helpers could be shorter.');
  await now('The outcome of the first stands under the first', () => chat.getByText(/1 thread reply/).first().waitFor());
  await photo(chat, name('one suggestion accepted, one rejected'));
}

// Two people in one doc: one types in a line while the other changes what kind of line it is. The same scenes run with
// DEFT_KEEP_REPLACED_TEXT=false (stories/kinds-before.mjs) and without it (stories/kinds-after.mjs).
const LINES = {
  proofs: 'Call the printer on Friday.',
  lamps: 'Bring the lamps and the long table.',
  doors: 'The doors open at ten.',
  band: 'The brass band plays at three.',
};
const ADDED = {
  proofs: ' Ask for two proofs.',
  lamps: ' And six chairs from the studio.',
  band: ' They need a small stage and four sockets, and somebody who meets them at the back door.',
};
const doc = {};

export async function setup({ api }) {
  const { drives } = await api('member', 'GET', '/api/drives');
  const drive_id = drives.find((drive) => drive.system_key === 'workspace').id;
  const content = [...Object.values(LINES), 'Questions go to Priya.'].map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] }));
  doc.id = (await api('member', 'POST', '/api/documents', { drive_id, title: 'Autumn fair: last things', json: { type: 'doc', content } })).document.id;
}

/** The live connection of one page, with a delay each way, and held back completely between `stall` and `go`. */
async function line(page) {
  const held = [];
  const gate = { delay: 0, stalled: false };
  const pass = (send) => {
    let last = 0;
    return (message) => {
      const later = () => {
        const at = Math.max(last, Date.now() + gate.delay);
        last = at;
        if (at <= Date.now()) send(message); else setTimeout(() => send(message), at - Date.now());
      };
      if (gate.stalled) held.push(later); else later();
    };
  };
  await page.routeWebSocket(/\/api\/collab/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage(pass((message) => server.send(message)));
    server.onMessage(pass((message) => socket.send(message)));
  });
  return Object.assign(gate, {
    stall() { gate.stalled = true; },
    go() { gate.stalled = false; for (const later of held.splice(0)) later(); },
  });
}

export async function run({ open, photo, video, step, check, until, sleep }, kept) {
  const page = `/d/${doc.id}`;
  const body = (screen) => screen.locator('.deft-document-editor');
  /** Every line of the doc as "kind: text", without the cursors of others. */
  const read = (screen) => body(screen).evaluate((node) => [...node.querySelectorAll('p, h1, h2, h3')].map((one) => {
    const copy = one.cloneNode(true);
    for (const extra of copy.querySelectorAll('[data-document-caret], .ProseMirror-separator, .ProseMirror-widget')) extra.remove();
    const kind = one.closest('blockquote') ? 'quote' : one.closest('[data-type="taskList"]') ? 'checkbox' : /^H/.test(one.tagName) ? 'heading' : 'line';
    return `${kind}: ${copy.textContent.replaceAll('\u2060', '').replaceAll('\ufeff', '')}`;
  }).filter((text) => !text.endsWith(': ')));
  const both = (screens, what, isRight) => until(async () => {
    const [a, b] = [await read(screens[0]), await read(screens[1])];
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Not the same yet: ${a.join(' | ')} // ${b.join(' | ')}`);
    if (!isRight(a)) throw new Error(`${what}: ${a.join(' | ')}`);
    return true;
  }, what, 12_000);
  const toEndOf = async (screen, text) => { await body(screen).getByText(text).first().click(); await screen.keyboard.press('End'); };
  const tool = (screen, name) => screen.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name, exact: true }).click();
  const has = (lines, text) => lines.some((one) => one.includes(text));

  await video(kept ? 'After, every word stays' : 'Before, words go missing', ['member', 'admin'], async (priya, leo) => {
    const connection = await line(priya);
    const screens = [priya, leo];
    for (const screen of screens) { await screen.goto(page); await body(screen).getByText(LINES.proofs).waitFor(); await screen.getByRole('toolbar', { name: 'Formatting' }).waitFor(); }

    await step(leo, 'Leo, on the right, makes the first line a heading');
    await toEndOf(leo, LINES.proofs);
    await tool(leo, 'Heading');
    await check('Both see the heading', () => both(screens, 'The heading', (lines) => lines[0] === `heading: ${LINES.proofs}`));

    await step(priya, 'Priya, on the left, adds a sentence to it');
    await toEndOf(priya, LINES.proofs);
    await priya.keyboard.type(ADDED.proofs, { delay: 60 });
    await check('Both see the sentence', () => both(screens, 'The sentence', (lines) => lines[0] === `heading: ${LINES.proofs}${ADDED.proofs}`));

    await step(leo, kept ? 'Leo takes the heading back with Ctrl+Z. Priya’s sentence stays' : 'Leo takes the heading back with Ctrl+Z. Priya’s sentence is gone too');
    await leo.keyboard.press('ControlOrMeta+z');
    await check(kept ? 'The line is no heading any more, and has the sentence' : 'The sentence is gone for both', () => both(screens, 'After Ctrl+Z', (lines) => lines[0] === `line: ${LINES.proofs}${kept ? ADDED.proofs : ''}`));

    connection.stall();
    await step(priya, 'Priya’s connection stalls for a moment, and Priya goes on writing');
    await toEndOf(priya, LINES.lamps);
    await priya.keyboard.type(ADDED.lamps, { delay: 60 });
    await check('Leo does not see it yet', async () => has(await read(priya), ADDED.lamps) && !has(await read(leo), ADDED.lamps));

    await step(leo, 'Leo makes the same line a checkbox');
    await toEndOf(leo, LINES.lamps);
    await tool(leo, 'Checkbox list');
    await check('It is a checkbox for Leo', () => until(async () => (await read(leo)).includes(`checkbox: ${LINES.lamps}`), 'The checkbox'));

    await step(priya, kept ? 'The connection is back. The checkbox has Priya’s words' : 'The connection is back. Priya’s words are gone');
    connection.go();
    await check(kept ? 'Both see the checkbox with every word' : 'Both see the checkbox without the words', () => both(screens, 'The checkbox', (lines) => lines.includes(`checkbox: ${LINES.lamps}${kept ? ADDED.lamps : ''}`) && has(lines, ADDED.lamps) === kept));

    await step(leo, 'At the same moment, Priya makes a line a quote and Leo makes it a heading');
    connection.stall();
    await toEndOf(priya, LINES.doors);
    await toEndOf(leo, LINES.doors);
    await Promise.all([tool(priya, 'Quote'), tool(leo, 'Heading')]);
    await sleep(700);
    connection.go();
    await check(kept ? 'The line is there once' : 'The line is there twice', () => both(screens, 'The line', (lines) => lines.filter((one) => one.includes(LINES.doors)).length === (kept ? 1 : 2)));

    await step(priya, 'On a slow connection, Priya writes on while Leo changes the line three times');
    connection.delay = 300;
    await toEndOf(leo, LINES.band);
    await toEndOf(priya, LINES.band);
    await Promise.all([
      priya.keyboard.type(ADDED.band, { delay: 110 }),
      (async () => { for (const name of ['Heading', 'Heading', 'Quote']) { await sleep(1_800); await tool(leo, name); } })(),
    ]);
    await sleep(1_500);
    await check(kept ? 'Every letter is there, in order, for both' : 'Letters are missing for both', () => both(screens, 'The long sentence', (lines) => has(lines, `${LINES.band}${ADDED.band}`) === kept));
    connection.delay = 0;

    await step(leo, 'Both load the doc again. This is what is saved');
    await sleep(1_500);
    const before = await read(priya);
    for (const screen of screens) { await screen.reload(); await body(screen).getByText(LINES.proofs).waitFor(); await screen.getByRole('toolbar', { name: 'Formatting' }).waitFor(); }
    await check('The saved doc is what both saw', () => both(screens, 'The saved doc', (lines) => JSON.stringify(lines) === JSON.stringify(before)));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const own = await open('member', screen);
    await own.goto(page);
    await body(own).getByText(LINES.proofs).waitFor();
    await photo(own, kept ? 'The doc after, with every word' : 'The doc before, with words missing');
  }
}

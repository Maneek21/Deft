// Two people in one doc: one types in a line while the other changes what kind of line it is. The same scenes run with
// DEFT_KEEP_REPLACED_TEXT=false (stories/kinds-before.mjs) and without it (stories/kinds-after.mjs).
const LINES = {
  proofs: 'Call the printer on Friday.',
  lamps: 'Bring the lamps and the long table.',
  doors: 'The doors open at ten.',
  band: 'The brass band plays at three.',
  cups: 'Order the paper cups today.',
};
/** What Priya deletes at the end of a line, and writes there. */
const CUPS = [' today.', ' by noon.'];
/** What stands behind the place where Leo starts a new line. */
const BEHIND = ' at ten.';
const ADDED = {
  doors: 'for members',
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

    connection.stall();
    await step(priya, 'Priya’s connection, on the left, stalls for a moment, and Priya goes on writing');
    await toEndOf(priya, LINES.lamps);
    await priya.keyboard.type(ADDED.lamps, { delay: 60 });
    await check('Leo does not see it yet', async () => has(await read(priya), ADDED.lamps) && !has(await read(leo), ADDED.lamps));

    await step(leo, 'Leo, on the right, makes the same line a checkbox');
    await toEndOf(leo, LINES.lamps);
    await tool(leo, 'Checkbox list');
    await check('It is a checkbox for Leo', () => until(async () => (await read(leo)).includes(`checkbox: ${LINES.lamps}`), 'The checkbox'));

    await step(priya, kept ? 'The connection is back. The checkbox has Priya’s words' : 'The connection is back. Priya’s words are gone');
    connection.go();
    await check(kept ? 'Both see the checkbox with every word' : 'Both see the checkbox without the words', () => both(screens, 'The checkbox', (lines) => lines.includes(`checkbox: ${LINES.lamps}${kept ? ADDED.lamps : ''}`) && has(lines, ADDED.lamps) === kept));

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

    await step(leo, 'Leo starts a new line inside a sentence and adds words, while Priya’s connection stalls');
    connection.stall();
    await toEndOf(leo, LINES.doors);
    for (let i = 0; i < BEHIND.length; i += 1) await leo.keyboard.press('ArrowLeft');
    await leo.keyboard.press('Shift+Enter');
    await leo.keyboard.type(ADDED.doors, { delay: 60 });
    await check('Priya does not see it yet', async () => has(await read(leo), `${ADDED.doors}${BEHIND}`) && !has(await read(priya), ADDED.doors));
    await step(priya, 'Priya makes the same line a heading');
    await toEndOf(priya, LINES.doors);
    await tool(priya, 'Heading');
    await check('It is a heading for Priya', () => until(async () => (await read(priya)).includes(`heading: ${LINES.doors}`), 'The heading'));
    await step(priya, kept ? 'The connection is back. The heading has Leo’s words, and every word once' : 'The connection is back. Leo’s words are gone');
    connection.go();
    const doors = kept ? LINES.doors.replace(BEHIND, ` ${ADDED.doors}${BEHIND}`) : LINES.doors;
    await check(kept ? 'Both see the heading with every word once' : 'Both see the heading without the words', () => both(screens, 'The second heading', (lines) => lines.includes(`heading: ${doors}`)));

    await step(priya, 'The connection stalls again. Priya changes the end of the last line');
    connection.stall();
    await toEndOf(priya, LINES.cups);
    for (const _ of CUPS[0]) await priya.keyboard.press('Backspace', { delay: 60 });
    await priya.keyboard.type(CUPS[1], { delay: 60 });
    await check('Leo still sees the old end', async () => has(await read(priya), CUPS[1]) && has(await read(leo), LINES.cups));
    await step(leo, 'Leo types “# ” before it, which makes it a heading');
    await toEndOf(leo, LINES.cups);
    await leo.keyboard.press('Home');
    await leo.keyboard.type('# ', { delay: 200 });
    await check('It is a heading for Leo', () => until(async () => (await read(leo)).includes(`heading: ${LINES.cups}`), 'The typed heading'));
    await step(priya, kept ? 'The connection is back. The heading has Priya’s new end' : 'The connection is back. Priya’s change is gone');
    connection.go();
    await check(kept ? 'Both see the heading with the new end' : 'Both see the heading with the old end', () => both(screens, 'The third heading', (lines) => lines.includes(`heading: ${kept ? LINES.cups.replace(CUPS[0], CUPS[1]) : LINES.cups}`)));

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

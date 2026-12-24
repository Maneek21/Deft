// Cameras are the browser's own test camera, and the browser chooses a screen by itself. Its test screen looks like its
// test camera, so what is sent of the chosen screen is a drawn page: a plan for the fair.
export const title = 'Share your screen in a call';
export const hosted = false;

const PAPER = [254, 243, 199];

/** Runs in the page before the app does. `window.holdChoice` keeps the choice of a screen open until `window.choose()`. */
const drawnScreen = () => {
  const devices = navigator.mediaDevices;
  if (!devices?.getDisplayMedia) return;
  const real = devices.getDisplayMedia.bind(devices);
  devices.getDisplayMedia = async (wanted) => {
    const chosen = await real(wanted);
    if (window.holdChoice) await new Promise((done) => { window.choose = done; });
    chosen.getTracks().forEach((track) => track.stop());
    const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
    const paint = canvas.getContext('2d');
    const draw = () => {
      const text = (what, x, y, size, weight = 400) => { paint.font = `${weight} ${size}px system-ui, "Liberation Sans", sans-serif`; paint.fillText(what, x, y); };
      paint.fillStyle = '#fef3c7'; paint.fillRect(0, 0, 1280, 720);
      paint.fillStyle = '#0f766e'; paint.fillRect(0, 0, 1280, 110);
      paint.fillStyle = '#fff'; text('Autumn fair: plan for Saturday', 60, 72, 46, 700);
      paint.fillStyle = '#1f2937';
      [['08:00', 'Tables and lights'], ['09:30', 'Posters at the door'], ['10:00', 'Doors open, photos by Hana'], ['13:00', 'Lunch from the caterer'], ['16:00', 'Prizes on the big screen']]
        .forEach(([time, what], n) => { text(time, 80, 205 + n * 100, 40, 700); text(what, 260, 205 + n * 100, 40); });
    };
    draw();
    const timer = setInterval(draw, 200);
    const [track] = canvas.captureStream(10).getVideoTracks();
    const stop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); stop(); };
    return new MediaStream([track]);
  };
};

/** What somebody could send without the app: one request on a connection of their own. */
const askDirectly = (page, event, payload) => page.evaluate(([name, data]) => new Promise((resolve, reject) => {
  const socket = new WebSocket('ws://localhost:4011/socket.io/?EIO=4&transport=websocket');
  setTimeout(() => { socket.close(); reject(new Error('No answer')); }, 8_000);
  socket.onmessage = ({ data: said }) => {
    if (said.startsWith('0{')) socket.send(`40${JSON.stringify({ token: localStorage.getItem('deft-access-token') })}`);
    else if (said === '2') socket.send('3');
    else if (said.startsWith('40')) socket.send(`421${JSON.stringify([name, data])}`);
    else if (said.startsWith('431') || said.startsWith('42["huddle:error"')) { socket.close(); resolve(said); }
  };
}), [event, payload]);

export async function run({ open, photo, video, step, check, seen, company, until, sleep, engine }) {
  const { launch, design } = company.spaces;
  const room = (space) => `/chat?space=${space}`;
  const button = (page, name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const text = (page, what) => page.getByText(what).filter({ visible: true }).first();
  const calls = new Map();
  const ready = async (page, space, line, phone = false) => {
    // Browsers on phones have no way to share a screen; this one only looks like a phone.
    await page.addInitScript(phone ? () => { if (window.MediaDevices) delete MediaDevices.prototype.getDisplayMedia; } : drawnScreen);
    // An installed Firefox tells Playwright nothing of web sockets, so there the page notes which call it is in.
    if (engine === 'firefox') await page.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function noted(data) { const id = /"huddle_id":"([^"]+)"/.exec(String(data))?.[1]; if (id) window.callId = id; return send.call(this, data); };
    });
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const id = /"huddle_id":"([^"]+)"/.exec(String(payload))?.[1];
      if (id) calls.set(page, id);
    }));
    await page.goto(room(space));
    await seen(page, line);
  };
  const start = async (page) => { await page.getByRole('button', { name: /^Start a huddle in/ }).filter({ visible: true }).click(); await seen(page, /1 person/); };
  const join = async (page, people) => { await page.getByRole('button', { name: /^Join huddle in/ }).filter({ visible: true }).first().click(); await seen(page, `${people} people`); };
  const expand = async (page) => { const opener = page.getByRole('button', { name: /^(Expand huddle|Open huddle in .*)$/ }).filter({ visible: true }); if (await opener.count()) await opener.first().click(); };

  /** The picture on this page of a person, or of the shared screen: its size there and the colour near its lower left corner. */
  const picture = (page, of) => page.locator(`video[data-huddle-video="${of}"]`).filter({ visible: true }).first().evaluate((element) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 64, height: 36 });
    const paint = canvas.getContext('2d');
    paint.drawImage(element, 0, 0, 64, 36);
    const box = element.getBoundingClientRect();
    return { width: box.width, wide: element.videoWidth, high: element.videoHeight, fit: getComputedStyle(element).objectFit, colour: [...paint.getImageData(2, 33, 1, 1).data].slice(0, 3) };
  }, undefined, { timeout: 5_000 });
  const isPlan = ({ colour }) => colour.every((part, n) => Math.abs(part - PAPER[n]) < 24);
  const seesPlan = (page, least) => until(async () => {
    const shown = await picture(page, 'screen').catch(() => null);
    return shown && isPlan(shown) && shown.fit === 'contain' && shown.width >= least && Math.abs(shown.wide / shown.high - 16 / 9) < 0.02;
  }, 'the whole shared picture', 15_000);
  const seesCamera = (page, person) => until(async () => {
    const shown = await picture(page, company.people[person].id).catch(() => null);
    return shown && shown.wide > 0 && !isPlan(shown) && shown.colour.some((part) => part > 40);
  }, `the camera of ${company.people[person].name}`, 15_000);

  await video('Priya shares her screen and Leo sees it', ['member', 'admin'], async (priya, leo) => {
    await ready(priya, launch, 'I can take photos from ten.');
    await ready(leo, launch, 'I can take photos from ten.');
    await start(priya);
    await join(leo, 2);

    await step(priya, 'Priya, on the left, is in a call with Leo and turns on her camera');
    await button(priya, 'Turn camera on').click();
    await expand(leo);
    await check('Leo sees her camera', () => seesCamera(leo, 'member'));

    await step(priya, 'Priya presses "Share screen"');
    await button(priya, 'Share screen').click();
    await check('A bar tells Priya that she shares, with a way to stop', async () => { await seen(priya, "You're sharing your screen"); await button(priya, 'Stop sharing your screen').waitFor(); });

    await step(leo, 'Leo sees her plan at once: large, whole, and with her name above it');
    await check('The name is there', () => seen(leo, 'Priya is sharing their screen'));
    await check('The picture is large and nothing of it is cut off', () => seesPlan(leo, 600));

    await step(leo, 'Leo makes the call small. It still says who shares, and "Watch" opens it again');
    await button(leo, 'Minimize huddle').click();
    await check('The small call offers to watch', () => button(leo, "Watch Priya's screen").waitFor());
    await sleep(1_500);
    await button(leo, "Watch Priya's screen").click();
    await check('The picture is large again', () => seesPlan(leo, 600));

    await step(priya, 'Priya makes the call small. The bar stays while she reads the chat');
    await button(priya, 'Minimize huddle').click();
    await check('The bar still says that she shares', () => text(priya, "You're sharing your screen").waitFor());

    await step(priya, 'Priya presses "Stop" on the bar');
    await button(priya, 'Stop sharing your screen').click();
    await check('The bar is gone', () => text(priya, "You're sharing your screen").waitFor({ state: 'hidden' }));

    await step(leo, 'Leo sees her camera again, and the call goes on');
    await check('The camera is back', () => seesCamera(leo, 'member'));
    await check('Nobody is said to share', async () => await leo.getByText('is sharing their screen').filter({ visible: true }).count() === 0);
    await sleep(1_500);
  });

  await video('Two people want to share at the same time', ['member', 'admin'], async (priya, leo) => {
    await ready(priya, launch, 'I can take photos from ten.');
    await ready(leo, launch, 'I can take photos from ten.');
    await start(priya);
    await join(leo, 2);
    for (const page of [priya, leo]) await expand(page);

    await step(leo, 'Leo, on the right, presses "Share screen" and is still choosing what to show');
    await leo.evaluate(() => { window.holdChoice = true; });
    await button(leo, 'Share screen').click();
    await check('Nobody shares yet', () => leo.waitForFunction(() => window.choose));

    await step(priya, 'Priya presses "Share screen" too, and she is quicker');
    await button(priya, 'Share screen').click();
    await check('Priya shares', () => seen(priya, "You're sharing your screen"));
    await check('Leo sees her plan', () => seesPlan(leo, 600));

    await step(leo, 'Now Leo has chosen, and reads that Priya is sharing already');
    await leo.evaluate(() => { window.holdChoice = false; window.choose(); });
    await check('The message says who shares', () => seen(leo, 'Priya is sharing already'));
    await check('Leo still sees her plan', () => seesPlan(leo, 600));

    await step(leo, 'While she shares, his button is off');
    await button(leo, 'Dismiss huddle error').click();
    await button(leo, 'Share screen').hover({ force: true });
    await check('The button is off and gives the reason', async () => await button(leo, 'Share screen').isDisabled() && await button(leo, 'Share screen').getAttribute('title') === 'Priya is sharing already');

    await step(priya, 'Priya stops');
    await button(priya, 'Stop sharing your screen').click();
    await check('Leo can press the button again', () => until(() => button(leo, 'Share screen').isEnabled(), 'the button is on', 8_000));

    await step(leo, 'Leo presses "Share screen", and this time it is his turn');
    await button(leo, 'Share screen').click();
    await check('Priya sees his screen with his name', async () => { await seen(priya, 'Leo is sharing their screen'); await seesPlan(priya, 600); });

    await step(leo, 'Leo stops as well. Nobody shares any more, and the call goes on');
    await button(leo, 'Stop sharing your screen').click();
    await check('Both can share again', () => until(async () => await button(priya, 'Share screen').isEnabled() && await button(leo, 'Share screen').isEnabled(), 'both buttons are on', 8_000));
  });

  // A photo waits for a still page, and a playing picture never is.
  const still = (page) => page.evaluate(() => { for (const one of document.querySelectorAll('video[data-huddle-video]')) one.pause(); });
  const play = (page) => page.evaluate(() => Promise.all([...document.querySelectorAll('video[data-huddle-video]')].map((one) => one.play().catch(() => {}))));

  // A call in #design, where Hana is not a member.
  const priya = await open('member');
  await step(priya, 'People who are not in the room');
  await ready(priya, design, 'Agreed, take the green one.');
  await start(priya);
  await expand(priya);
  await button(priya, 'Share screen').click();
  await seen(priya, "You're sharing your screen");
  const refused = async (person, what) => {
    const page = await open(person);
    await page.goto('/');
    await until(() => page.evaluate(() => Boolean(localStorage.getItem('deft-access-token'))), 'the page is signed in');
    const id = calls.get(priya) ?? await priya.evaluate(() => window.callId);
    await check(`${what} cannot share in the call`, async () => /You are not an active participant|Huddle not found/.test(await askDirectly(page, 'huddle:screen', { huddle_id: id, sharing: true })));
    await check(`${what} cannot stop what Priya shares`, async () => /You are not an active participant|Huddle not found/.test(await askDirectly(page, 'huddle:screen', { huddle_id: id, sharing: false })));
    await check(`${what} cannot join to watch`, async () => /You are not a member of this space|Huddle not found/.test(await askDirectly(page, 'huddle:join', { huddle_id: id })));
    await check(`${what} does not see the call`, async () => await page.getByRole('button', { name: /^Join huddle/ }).count() === 0);
    return page;
  };
  await refused('guest', 'Hana, a guest who is not in the room,');
  await refused('outsider', 'Ruben, from another workspace,');
  await check('Priya is still sharing', () => seen(priya, "You're sharing your screen"));

  await step(priya, 'The shared screen on each kind of screen');
  await photo(priya, 'The person who shares');
  const watchers = [await open('admin'), await open('member2', { theme: 'dark' }), await open('owner', { phone: true })];
  for (const [n, page] of watchers.entries()) {
    await ready(page, design, 'Agreed, take the green one.', n === 2);
    await join(page, n + 2);
    if (n === 2) {
      await check('On a phone the small call says who shares', () => button(page, "Watch Priya's screen").waitFor());
      await photo(page, 'A small call says who shares');
      await button(page, "Watch Priya's screen").click();
      await check('A phone has no button to share', async () => await button(page, 'Share screen').count() === 0);
    } else await expand(page);
    await check('The whole picture is there', () => seesPlan(page, n === 2 ? 340 : 600));
    await still(page);
    await photo(page, 'Somebody watches a shared screen');
    await play(page);
  }
  const look = (page) => page.evaluate(() => [...document.querySelectorAll('video[data-huddle-video]')].map((video) => {
    const c = document.createElement('canvas'); c.width = c.height = 4; const p = c.getContext('2d'); p.drawImage(video, 0, 0, 4, 4);
    return `${video.dataset.huddleVideo} ${Array.from(p.getImageData(1, 1, 1, 1).data.slice(0, 3))}`;
  }).join(' | '));
  const looks = async (what, page, times) => { let last = 0; for (const at of times) { await sleep(at - last); last = at; console.log(`look ${what} after ${at} ms: ${await look(page)}`); } };
  await button(watchers[0], 'Turn camera on').click();
  await looks('Leo turned the camera on', watchers[0], [500, 2000]);
  await check('A camera stands small beside the shared screen', () => seesCamera(watchers[1], 'admin'));
  await still(watchers[1]);
  await photo(watchers[1], 'A shared screen and a camera');
  const [leo] = watchers;
  // How often a page draws and ticks in two seconds, and whether it answers at all.
  const beat = (page) => Promise.race([page.evaluate(() => new Promise((done) => {
    let drawn = 0; let ticks = 0; const start = performance.now();
    const draw = () => { drawn += 1; requestAnimationFrame(draw); }; requestAnimationFrame(draw);
    const timer = setInterval(() => { ticks += 1; }, 50);
    setTimeout(() => { clearInterval(timer); done(JSON.stringify({ drawn, ticks, ms: Math.round(performance.now() - start), hidden: document.hidden, focus: document.hasFocus() })); }, 2000);
  })), new Promise((done) => { setTimeout(() => done('no answer in 10 seconds'), 10_000); })]);
  const front = async (page) => { if (process.env.EVIDENCE_FRONT) await page.bringToFront(); };
  for (const [name, page] of [['priya', priya], ['leo', leo], ['tomas', watchers[1]], ['nadia', watchers[2]]]) console.log(`beat ${name} ${await beat(page)}`);
  await front(priya);
  console.log(`beat priya, ${process.env.EVIDENCE_FRONT ? 'in front' : 'as before'} ${await beat(priya)}`);
  await button(priya, 'Stop sharing your screen').click();
  await front(leo);
  await until(() => button(leo, 'Share screen').isEnabled(), 'the button is on');
  await leo.evaluate(() => { window.holdChoice = true; });
  await button(leo, 'Share screen').click();
  await leo.waitForFunction(() => window.choose);
  await front(priya);
  await button(priya, 'Share screen').click();
  await front(leo);
  await seesPlan(leo, 600);
  await leo.evaluate(() => window.choose());
  await check('Of two who share at once, the second reads who was first', () => seen(leo, 'Priya is sharing already'));
  await looks('Leo was refused, Leo', leo, [0, 500, 2000, 6000]);
  await looks('Leo was refused, Tomas', watchers[1], [0]);
  await still(leo);
  await photo(leo, 'The second person reads who shares');
  for (const page of [...watchers, priya]) { await front(page); await button(page, 'Leave huddle').click(); }

  await step(priya, 'A call with five people');
  const five = [priya, watchers[0], watchers[1], watchers[2], await open('guest')];
  for (const [n, page] of five.entries()) {
    await front(page);
    await ready(page, launch, 'I can take photos from ten.', n === 3);
    if (n) await join(page, n + 1); else await start(page);
    if (n === 1) {
      await front(priya);
      await expand(priya);
      await button(priya, 'Share screen').click();
      await seen(priya, "You're sharing your screen");
    }
  }
  await front(priya);
  await check('Sharing stops when the fifth person comes, and Priya reads why', () => seen(priya, 'Your screen is no longer shared because sharing works in calls of up to 4 people.'));
  await photo(priya, 'The fifth person ends the sharing');
  await button(priya, 'Dismiss huddle error').click();
  for (const [n, page] of [priya, watchers[1], watchers[2]].entries()) {
    await front(page);
    await expand(page);
    await check('The call says why nobody can share', () => seen(page, n === 2 ? /This call has 5\./ : /This call has 5\. The same goes for sharing your screen\./));
    if (n < 2) await check('The button is off', () => button(page, 'Share screen').isDisabled());
    await photo(page, 'Five people, too many to share');
  }
}

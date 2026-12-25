// Cameras are the browser's own test camera, and the browser chooses a screen by itself. Its test screen looks like its
// test camera, so what is sent of the chosen screen is a drawn page: a plan for the fair.
export const title = 'Share your screen in a call';
export const hosted = false;

const PAPER = [254, 243, 199];

/** Runs in the page before the app does. `window.holdChoice` keeps the choice of a screen open until `window.choose()`. */
const drawnScreen = (engine) => {
  // On the prototype: WebKit may clean up the object itself, and what was put on it, while a page runs.
  const devices = window.MediaDevices?.prototype;
  if (!devices?.getDisplayMedia) return;
  const show = devices.getDisplayMedia;
  devices.getDisplayMedia = async function getDisplayMedia(wanted) {
    // WebKit's test build first asks whether this is a press, as Safari does, and then always refuses to show screens.
    const chosen = await show.call(this, wanted).catch((error) => { if (engine !== 'webkit' || error.name !== 'NotAllowedError') throw error; });
    if (window.holdChoice) await new Promise((done) => { window.choose = done; });
    chosen?.getTracks().forEach((track) => track.stop());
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

export async function run({ open, photo, video, step, check, seen, company, until, sleep, engine, skip }) {
  if (engine === 'webkit') skip('The browser offers a screen to choose', 'WebKit without a window refuses every screen; only that it is asked in the press is checked');
  const { launch, design } = company.spaces;
  const room = (space) => `/chat?space=${space}`;
  const button = (page, name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const text = (page, what) => page.getByText(what).filter({ visible: true }).first();
  const calls = new Map();
  const ready = async (page, space, line, phone = false) => {
    // Browsers on phones have no way to share a screen; this one only looks like a phone.
    await page.addInitScript(phone ? () => { delete MediaDevices.prototype.getDisplayMedia; } : drawnScreen, engine);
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

    const look = () => leo.evaluate(() => JSON.stringify([...document.querySelectorAll('video[data-huddle-video="screen"]')].map((v) => ({ seen: v.getClientRects().length > 0, ready: v.readyState, paused: v.paused, at: Math.round(v.currentTime * 10) / 10, size: `${v.videoWidth}x${v.videoHeight}`, stream: v.srcObject?.id.slice(0, 6), tracks: v.srcObject?.getVideoTracks().map((t) => `${t.id.slice(0, 6)} ${t.readyState} muted ${t.muted} on ${t.enabled}`) }))));
    console.log(`reopen start ${await look()}`);
    for (let n = 1; n <= 8; n += 1) {
      await button(leo, 'Minimize huddle').click();
      await button(leo, "Watch Priya's screen").waitFor();
      await sleep(1_500);
      await button(leo, "Watch Priya's screen").click();
      const from = Date.now(); let ok = false;
      while (!ok && Date.now() - from < 8_000) { const shown = await picture(leo, 'screen').catch(() => null); ok = Boolean(shown && isPlan(shown)); if (!ok) await sleep(150); }
      console.log(`reopen ${n} ${ok ? 'PICTURE' : 'EMPTY'} after ${Date.now() - from} ms ${await look()}`);
    }
    console.log(`reopen bare ${await leo.evaluate(async () => {
      const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
      await navigator.mediaDevices.getUserMedia({ audio: true });
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 }); const paint = canvas.getContext('2d');
      const timer = setInterval(() => { paint.fillStyle = '#fef3c7'; paint.fillRect(0, 0, 1280, 720); }, 200);
      const one = new RTCPeerConnection(); const two = new RTCPeerConnection();
      one.onicecandidate = (e) => two.addIceCandidate(e.candidate ?? undefined).catch(() => {}); two.onicecandidate = (e) => one.addIceCandidate(e.candidate ?? undefined).catch(() => {});
      const arrives = new Promise((done) => { two.ontrack = (e) => done(e.streams[0] ?? new MediaStream([e.track])); });
      const sent = canvas.captureStream(10); one.addTrack(sent.getVideoTracks()[0], sent);
      await one.setLocalDescription(); await two.setRemoteDescription(one.localDescription); await two.setLocalDescription(); await one.setRemoteDescription(two.localDescription);
      const stream = await Promise.race([arrives, wait(8000)]); if (!stream) return 'no stream';
      const box = document.createElement('div'); box.style.cssText = 'position:fixed;left:0;top:0;width:320px;z-index:9999'; document.body.append(box); const lines = [];
      for (let n = 0; n <= 8; n += 1) {
        const views = [0, 1].map((hidden) => { const v = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true }); const p = document.createElement('div'); if (hidden) p.style.display = 'none'; p.append(v); box.append(p); v.srcObject = stream; v.play().catch(() => {}); return v; });
        const from = performance.now(); let ok = false;
        while (!ok && performance.now() - from < 6000) { const c = document.createElement('canvas'); c.width = c.height = 4; const p = c.getContext('2d'); p.drawImage(views[0], 0, 0, 4, 4); const [r, g, bl] = p.getImageData(1, 1, 1, 1).data; ok = r > 200 && g > 200 && bl > 150; if (!ok) await wait(100); }
        lines.push(`${ok ? 'PICTURE' : 'EMPTY'} ${Math.round(performance.now() - from)} ms ready ${views[0].readyState}`);
        await wait(1000); for (const v of views) { v.srcObject = null; } box.replaceChildren(); await wait(1500);
      }
      clearInterval(timer); one.close(); two.close(); box.remove(); return lines.join(' | ');
    }).catch((error) => `error ${error.message}`)}`);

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

  if (engine) return;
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
  // WebKit gives no answer for a hidden one that has no picture yet, so it is not waited for. What must be seen is checked after.
  const play = (page) => page.evaluate(() => Promise.race([
    Promise.all([...document.querySelectorAll('video[data-huddle-video]')].map((one) => one.play().catch(() => {}))),
    new Promise((done) => { setTimeout(done, 3_000); }),
  ]));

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
    const id = calls.get(priya);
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
  await button(watchers[0], 'Turn camera on').click();
  await check('A camera stands small beside the shared screen', () => seesCamera(watchers[1], 'admin'));
  await still(watchers[1]);
  await photo(watchers[1], 'A shared screen and a camera');
  const [leo] = watchers;
  await button(priya, 'Stop sharing your screen').click();
  await until(() => button(leo, 'Share screen').isEnabled(), 'the button is on');
  await leo.evaluate(() => { window.holdChoice = true; });
  await button(leo, 'Share screen').click();
  await leo.waitForFunction(() => window.choose);
  await button(priya, 'Share screen').click();
  await seesPlan(leo, 600);
  await leo.evaluate(() => window.choose());
  await check('Of two who share at once, the second reads who was first', () => seen(leo, 'Priya is sharing already'));
  await still(leo);
  await photo(leo, 'The second person reads who shares');
  for (const page of [...watchers, priya]) await button(page, 'Leave huddle').click();

  await step(priya, 'A call with five people');
  const five = [priya, watchers[0], watchers[1], watchers[2], await open('guest')];
  for (const [n, page] of five.entries()) {
    await ready(page, launch, 'I can take photos from ten.', n === 3);
    if (n) await join(page, n + 1); else await start(page);
    if (n === 1) {
      await expand(priya);
      await button(priya, 'Share screen').click();
      await seen(priya, "You're sharing your screen");
    }
  }
  await check('Sharing stops when the fifth person comes, and Priya reads why', () => seen(priya, 'Your screen is no longer shared because sharing works in calls of up to 4 people.'));
  await photo(priya, 'The fifth person ends the sharing');
  await button(priya, 'Dismiss huddle error').click();
  for (const [n, page] of [priya, watchers[1], watchers[2]].entries()) {
    await expand(page);
    await check('The call says why nobody can share', () => seen(page, n === 2 ? /This call has 5\./ : /This call has 5\. The same goes for sharing your screen\./));
    if (n < 2) await check('The button is off', () => button(page, 'Share screen').isDisabled());
    await photo(page, 'Five people, too many to share');
  }
}

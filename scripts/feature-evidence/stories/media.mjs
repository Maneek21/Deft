import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { API, Session } from '../lib.mjs';

export const title = 'Play a video or a sound file in a drive';
export const hosted = false;
// The guest opens an address of a file they have no access to.
export const expected = [/404 GET \/api\/drive-files\/:id$/, /console: Failed to load resource: .*404.* \/api\/drive-files\/:id$/];

const CANT_PLAY = "This browser can't play this file.";
let drive;
const files = {};

/** A picture with a frame at its very edge, a yellow mark in each corner and a running clock: a crop would be seen at once. */
function clip(file, { width, height, seconds, words, colours, rate }) {
  const mark = Math.round(Math.min(width, height) / 9);
  const corners = [['0', '0'], [`iw-${mark}`, '0'], ['0', `ih-${mark}`], [`iw-${mark}`, `ih-${mark}`]].map(([x, y]) => `drawbox=x=${x}:y=${y}:w=${mark}:h=${mark}:color=0xfacc15:t=fill`);
  const text = (value, size, y) => `drawtext=font=Sans:text='${value}':fontcolor=white:fontsize=${size}:x=(w-text_w)/2:y=${y}`;
  const size = Math.round(Math.min(width, height) / 11);
  const picture = [`drawbox=x=0:y=0:w=iw:h=ih:color=0xfacc15:t=10`, ...corners, text(words, size, `h/2-${size}*1.4`), text('%{pts\\:hms}', size, `h/2+${size}*0.3`)].join(',');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `gradients=s=${width}x${height}:r=25:d=${seconds}:c0=${colours[0]}:c1=${colours[1]}:speed=0.02:seed=1`,
    '-f', 'lavfi', '-i', `aevalsrc=0.15*sin(2*PI*(262+66*mod(floor(t*2)\\,4))*t):s=48000:d=${seconds}`,
    '-vf', picture, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-shortest', file]);
}
const sound = (file, seconds, ...more) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', `aevalsrc=0.15*sin(2*PI*(262+66*mod(floor(t*2)\\,4))*t):s=44100:d=${seconds}`, ...more, file]);

export async function setup({ api, company }) {
  // Only people named in it reach this drive: Priya, who makes it, and Tomas, who may look.
  drive = (await api('member', 'POST', '/api/drives', { name: 'Fair recordings', kind: 'private' })).drive.id;
  await api('member', 'POST', `/api/drives/${drive}/members`, { principal_type: 'user', principal_id: company.people.member2.id, role: 'view' });
  const priya = await new Session(company.people.member).login();
  const folder = mkdtempSync(path.join(tmpdir(), 'media-story-'));
  try {
    const at = (name) => path.join(folder, name);
    clip(at('hall-tour.webm'), { width: 1280, height: 720, seconds: 20, words: 'A walk through the hall', colours: ['0x0f766e', '0x1e3a8a'], rate: '1200k' });
    clip(at('stage-from-my-phone.mp4'), { width: 720, height: 1280, seconds: 12, words: 'The stage', colours: ['0x9a3412', '0x581c87'], rate: '800k' });
    sound(at('opening-tune.mp3'), 30, '-b:a', '128k');
    // Three minutes of silence, uncompressed: a real file of about 30 MB.
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '180', at('evening-talk.wav')]);
    const bytes = {
      ...Object.fromEntries(['hall-tour.webm', 'stage-from-my-phone.mp4', 'opening-tune.mp3', 'evening-talk.wav'].map((name) => [name, readFileSync(at(name))])),
      'old-camera.mp4': Buffer.from(Array.from({ length: 48_000 }, (_, n) => (n * n * 31 + n * 7 + 129) % 256)),
    };
    for (const [name, body] of Object.entries(bytes)) {
      const answer = await fetch(`${API}/api/drive-files?drive_id=${drive}`, {
        method: 'POST', headers: { authorization: `Bearer ${priya.access}`, 'x-deft-file-name': encodeURIComponent(name), 'content-type': 'application/octet-stream' }, body,
      });
      if (answer.status !== 201) throw new Error(`${name} was not uploaded: ${answer.status}`);
      files[name] = (await answer.json()).file;
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep, engine }) {
  const page = (name) => `/f/${files[name].id}`;
  const play = (screen) => screen.getByRole('button', { name: /^Play \(/ });
  /** A file in the list of the drive, and the way back from its page. */
  const row = (screen, name) => screen.locator(`a[data-open="${files[name].id}"]`);
  const upwards = (screen) => screen.getByRole('navigation', { name: 'Where this file is' }).getByRole('link', { name: 'Fair recordings' });
  const player = (screen) => screen.locator('video, audio');
  const title = (screen, name) => screen.getByRole('heading', { name, exact: true }).waitFor();
  /** Counts what the page loads of any file's content, from now on. */
  const loads = (screen) => { const list = []; screen.on('request', (request) => { if (/\/api\/drive-files\/[^/]+\/content/.test(request.url())) list.push(request.url()); }); return list; };
  /** Makes the connection of this screen this fast, in bytes a second, or as fast as it is without a number. */
  const connection = async (screen, speed = -1) => {
    // Only Chromium can be told a speed. Elsewhere the page gets the bytes of a file from the server at that pace.
    if (engine !== 'chromium') return screen.evaluate((bytes) => {
      window.pace = bytes;
      if (window.paced) return;
      window.paced = true;
      const real = window.fetch;
      window.fetch = async (input, init) => {
        const answer = await real(input, init);
        if (!answer.ok || !/\/api\/drive-files\/[^/]+\/content/.test(String(input?.url ?? input))) return answer;
        const slow = new TransformStream({
          async transform(chunk, out) {
            for (let at = 0; at < chunk.length; at += 32_768) {
              const part = chunk.slice(at, at + 32_768);
              if (window.pace > 0) await new Promise((done) => { setTimeout(done, 1_000 * part.length / window.pace); });
              out.enqueue(part);
            }
          },
        });
        return new Response(answer.body.pipeThrough(slow), { status: answer.status, headers: answer.headers });
      };
    }, speed);
    screen.wire ??= await screen.context().newCDPSession(screen);
    await screen.wire.send('Network.enable');
    await screen.wire.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: speed, uploadThroughput: -1 });
  };
  const percent = async (screen) => Number(await screen.getByRole('progressbar', { name: /^Loading / }).getAttribute('aria-valuenow', { timeout: 1_000 }).catch(() => 0));
  const second = (screen) => player(screen).evaluate((media) => media.currentTime);
  const plays = (screen) => until(async () => await second(screen) > 1 && !await player(screen).evaluate((media) => media.paused), 'it plays');
  /** The whole picture is inside the player and the player is inside the screen. */
  const uncropped = (screen) => player(screen).evaluate((media) => {
    const box = media.getBoundingClientRect();
    return media.videoWidth > 0 && getComputedStyle(media).objectFit === 'contain' && box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
  });
  /** Moves the page, as a finger does, until the whole player is on the screen. */
  const scrollTo = async (screen) => {
    await player(screen).evaluate((media) => media.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    await until(() => uncropped(screen), 'the whole player is on the screen');
  };
  /** Presses the play button of the browser's own sound bar, at its left end. */
  const pressSoundBar = async (screen, how = 'click') => { const box = await player(screen).boundingBox(); await player(screen)[how]({ position: { x: 28, y: box.height / 2 } }); };

  await video('A video and a sound file play in a drive', ['member'], async (priya) => {
    const loaded = loads(priya);
    await priya.goto(`/drive/${drive}`);
    await seen(priya, 'hall-tour.webm');

    await step(priya, 'Priya opens a video in a drive');
    await row(priya, 'hall-tour.webm').click();
    await check('The page offers Play, with the size', () => play(priya).waitFor());
    await check('Nothing is loaded before Priya presses Play', async () => { await sleep(1_000); return loaded.length === 0; });

    await step(priya, 'The connection is slow. Priya presses Play, sees the progress, and presses Stop');
    const stop = priya.getByRole('button', { name: 'Stop loading hall-tour.webm' });
    // The pointer waits next to the button, so that its word can be read.
    const besideStop = async () => { const box = await stop.boundingBox(); await priya.mouse.move(box.x + box.width + 40, box.y + box.height / 2, { steps: 8 }); };
    await connection(priya, 450_000);
    await play(priya).click();
    await besideStop();
    await check('The page counts up while it loads', () => until(async () => await percent(priya) >= 55, 'more than half is there'));
    await stop.click();
    await check('Loading ends and Play is back', async () => { await play(priya).waitFor(); return await player(priya).count() === 0; });

    await step(priya, 'Priya presses Play again and waits for all of it');
    await play(priya).click();
    await besideStop();
    await check('The player shows when everything is loaded', () => player(priya).waitFor());
    await connection(priya);

    await step(priya, 'Priya starts the video');
    await player(priya).click({ position: { x: 90, y: 250 } });
    await check('The video plays', () => plays(priya));
    await check('The whole picture shows, with all four corners', () => uncropped(priya));
    await sleep(4_000);

    await step(priya, 'Priya goes back to the drive and opens a sound file');
    await upwards(priya).click();
    await row(priya, 'opening-tune.mp3').click();
    await title(priya, 'opening-tune.mp3');
    await check('The sound file has Play too, with its own size', () => play(priya).waitFor());

    await step(priya, 'Priya presses Play and starts the sound');
    await play(priya).click();
    await player(priya).waitFor();
    await sleep(700);
    await pressSoundBar(priya);
    await check('The sound plays', () => plays(priya));
    await sleep(2_500);

    await step(priya, 'Priya returns to the video. It waits for Play again');
    await upwards(priya).click();
    await row(priya, 'hall-tour.webm').click();
    await title(priya, 'hall-tour.webm');
    await check('The page shows Play, and no player', async () => { await play(priya).waitFor(); return await player(priya).count() === 0; });
    await check('Each Play loaded its file once, and opening a page loaded nothing', () => loaded.length === 3);
  });

  await video('A large file, an upright video and a broken file on a phone', [{ person: 'member2', phone: true }], async (tomas) => {
    await tomas.goto(`/drive/${drive}`);
    await seen(tomas, 'evening-talk.wav');
    const back = async (name) => {
      await upwards(tomas).tap();
      await tomas.getByRole('link', { name }).tap();
      await title(tomas, name);
    };

    await step(tomas, 'Tomas opens a recording of 30 MB on a phone');
    await row(tomas, 'evening-talk.wav').tap();
    await check('The page says that downloading is better, and still offers Play', async () => { await seen(tomas, /On a phone, it's better to download it/); await play(tomas).waitFor(); });

    await step(tomas, 'Tomas plays it all the same');
    await play(tomas).tap();
    await player(tomas).waitFor();
    await sleep(700);
    await pressSoundBar(tomas, 'tap');
    await check('The recording plays', () => plays(tomas));
    await sleep(1_500);

    await step(tomas, 'Tomas goes back and opens a video that was filmed upright');
    await back('stage-from-my-phone.mp4');
    await check('It is under 25 MB, so there is only Play', async () => { await play(tomas).waitFor(); return await tomas.getByText(/better to download it/).count() === 0; });

    await step(tomas, 'Tomas plays it, and moves the page up a little to see all of it');
    await play(tomas).tap();
    await player(tomas).waitFor();
    await sleep(700);
    await scrollTo(tomas);
    await player(tomas).evaluate((media) => media.focus({ preventScroll: true }));
    await tomas.keyboard.press('Space');
    await check('The upright video plays', () => plays(tomas));
    await check('The whole upright picture fits the screen', () => uncropped(tomas));
    await sleep(2_500);

    await step(tomas, 'Tomas opens a file that has the name of a video and is none');
    await back('old-camera.mp4');
    await check('The page offers Play, because of the name', () => play(tomas).waitFor());

    await step(tomas, 'Tomas presses Play. The page says it can’t be played and offers Download');
    await play(tomas).tap();
    await check('Tomas reads why, and there is no player', async () => { await seen(tomas, CANT_PLAY); return await player(tomas).count() === 0; });
    await check('Download is there', () => tomas.getByRole('region', { name: 'Preview' }).getByRole('button', { name: 'Download' }).waitFor());
    await sleep(3_000);
  });

  const show = async (name, screen, { from = 3 } = {}) => {
    const one = await open('member', screen);
    await one.goto(page(name));
    await play(one).click();
    await player(one).waitFor();
    await player(one).evaluate(async (media, at) => { media.muted = true; await media.play(); media.pause(); await new Promise((done) => { media.onseeked = done; media.currentTime = at; }); }, from);
    return one;
  };
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const before = await open('member', screen);
    const loaded = loads(before);
    await before.goto(page('hall-tour.webm'));
    await play(before).waitFor();
    await photo(before, 'A video before Play');
    await check(`Nothing is loaded before the click${screen.phone ? ' on a phone' : screen.theme ? ' in the dark theme' : ''}`, () => loaded.length === 0);
    const after = await show('hall-tour.webm', screen);
    await photo(after, 'The video in the player');
    await check('The whole picture shows', () => uncropped(after));
  }
  for (const screen of [{}, { phone: true }]) {
    const upright = await show('stage-from-my-phone.mp4', screen);
    if (screen.phone) await scrollTo(upright);
    await photo(upright, 'An upright phone video');
    await check('The whole upright picture shows', () => uncropped(upright));
  }
  for (const screen of [{}, { theme: 'dark' }]) await photo(await show('opening-tune.mp3', screen), 'A sound file in the player');

  const large = await open('member2', { phone: true });
  await large.goto(page('evening-talk.wav'));
  await seen(large, /On a phone, it's better to download it/);
  await photo(large, 'A file above 25 MB on a phone');
  const desktop = await open('member2');
  await desktop.goto(page('evening-talk.wav'));
  await play(desktop).waitFor();
  await check('A computer gets no such advice', async () => await desktop.getByText(/better to download it/).count() === 0);

  for (const screen of [{}, { theme: 'dark' }]) {
    const broken = await open('member2', screen);
    await broken.goto(page('old-camera.mp4'));
    await play(broken).click();
    await seen(broken, CANT_PLAY);
    await photo(broken, 'A file that is no video, whatever its name says');
    await check('Download saves the file under its name', async () => {
      const [saved] = await Promise.all([broken.waitForEvent('download'), broken.getByRole('region', { name: 'Preview' }).getByRole('button', { name: 'Download' }).click()]);
      return saved.suggestedFilename() === 'old-camera.mp4';
    });
  }

  const content = `/api/drive-files/${files['hall-tour.webm'].id}/content?purpose=preview`;
  for (const [person, who] of [['guest', 'A guest'], ['admin', 'An admin who is not in the drive'], ['outsider', 'Someone in another workspace']]) {
    await check(`${who} is refused the video by the API`, () => api(person, 'GET', content).then(() => false, (error) => error.status === 404));
  }
  const guest = await open('guest');
  await guest.goto(page('hall-tour.webm'));
  await check('A guest who is not in the drive sees no file and no Play', async () => { await seen(guest, 'This file isn’t available'); return await play(guest).count() === 0; });
  await photo(guest, 'The same address for a guest who is not in the drive');
}

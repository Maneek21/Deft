// One video: every screen is recorded with the clock time of each picture, so two screens always show the same moment.
// The caption bar is put below the picture afterwards. It covers nothing and stays while a page loads.
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE } from './lib.mjs';

const BAR = 84;
// Empty, so the buttons of a paused player do not cover the caption.
const FOOT = 84;
const HEAD = 36;
const GAP = 16;
const FPS = 25;
export const SHORTEST_S = 30;
export const LONGEST_S = 120;
export const LARGEST_BYTES = 10_000_000;

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
export const secondsOf = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));

export async function record(seat, folder) {
  mkdirSync(folder, { recursive: true });
  const frames = [];
  if (ENGINE !== 'chromium') {
    // The other browsers have no protocol of Chromium's; Playwright gives their pictures, with the clock time of each.
    await seat.page.screencast.start({
      quality: 92, size: seat.size,
      onFrame: ({ data, timestamp }) => {
        const file = path.join(folder, `${String(frames.length).padStart(5, '0')}.jpg`);
        writeFileSync(file, data);
        frames.push({ file, at: timestamp });
      },
    });
    return { frames, stop: () => seat.page.screencast.stop().catch(() => {}) };
  }
  const session = await seat.context.newCDPSession(seat.page);
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(folder, `${String(frames.length).padStart(5, '0')}.jpg`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, at: metadata.timestamp * 1_000 });
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: seat.size.width, maxHeight: seat.size.height, everyNthFrame: 1 });
  return { frames, stop: () => session.send('Page.stopScreencast').catch(() => {}) };
}

/** A list for ffmpeg: which picture shows for how long, from `start` to `end`. */
function timeline(entries, start, end, file) {
  const before = entries.filter((entry) => entry.at <= start).at(-1) ?? entries[0];
  const shown = [{ ...before, at: start }, ...entries.filter((entry) => entry.at > start && entry.at < end)];
  const lines = ['ffconcat version 1.0'];
  shown.forEach((entry, n) => lines.push(`file '${entry.file}'`, `duration ${(((shown[n + 1]?.at ?? end) - entry.at) / 1_000).toFixed(4)}`));
  // The last picture is named once more: ffmpeg otherwise drops its duration.
  lines.push(`file '${shown.at(-1).file}'`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const even = (value) => 2 * Math.round(value / 2);
const html = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

/** Puts the screens next to each other, with a name above each and the caption below, and writes one mp4. */
export async function edit({ screens, captions, start, end, browser, folder, out }) {
  const desktops = screens.filter((screen) => !screen.seat.phone).length;
  const height = desktops > 1 ? 600 : 800;
  const widths = screens.map(({ seat }) => even(seat.size.width * height / seat.size.height));
  const inner = widths.reduce((sum, width) => sum + width, 0) + GAP * (screens.length - 1);
  const width = Math.max(inner, 960);
  const left = even((width - inner) / 2);

  const page = await browser.newPage({ viewport: { width, height: HEAD + height + BAR + FOOT } });
  const draw = async (body, tall, file) => {
    await page.setViewportSize({ width, height: tall });
    await page.setContent(`<style>*{box-sizing:border-box}body{margin:0;background:#111827;color:#fff;font-family:system-ui,'Liberation Sans','DejaVu Sans',sans-serif}</style>${body}`);
    await page.screenshot({ path: file });
    return file;
  };
  let at = left;
  const names = screens.map(({ seat }, n) => {
    const name = `<div style="position:absolute;top:0;left:${at}px;width:${widths[n]}px;height:${HEAD}px;line-height:${HEAD}px;padding-left:12px;font-size:16px;color:#d1d5db;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${html(seat.label)}</div>`;
    at += widths[n] + GAP;
    return name;
  });
  const back = await draw(names.join(''), HEAD + height + BAR + FOOT, path.join(folder, 'back.png'));
  const bars = [];
  for (const [n, caption] of captions.entries()) {
    bars.push({ at: n ? caption.at : start, file: await draw(`<div style="height:${BAR}px;display:flex;align-items:center;justify-content:center;padding:0 32px;font-weight:600;font-size:${caption.text.length > width / 16 ? 22 : 28}px;line-height:1.2;text-align:center">${html(caption.text)}</div>`, BAR, path.join(folder, `bar-${n}.png`)) });
  }
  await page.close();

  const inputs = ['-loop', '1', '-framerate', String(FPS), '-i', back];
  const list = (entries, name) => inputs.push('-f', 'concat', '-safe', '0', '-i', timeline(entries, start, end, path.join(folder, `${name}.txt`)));
  screens.forEach((screen, n) => list(screen.frames, `screen-${n}`));
  list(bars, 'bars');
  const steps = [];
  let from = '0:v';
  at = left;
  screens.forEach((_, n) => {
    steps.push(`[${n + 1}:v]fps=${FPS},scale=${widths[n]}:${height}:flags=lanczos,setsar=1[s${n}]`, `[${from}][s${n}]overlay=${at}:${HEAD}:eof_action=repeat[v${n}]`);
    from = `v${n}`;
    at += widths[n] + GAP;
  });
  steps.push(`[${screens.length + 1}:v]fps=${FPS}[bars]`, `[${from}][bars]overlay=0:${HEAD + height}:eof_action=repeat,format=yuv420p[all]`);
  for (const quality of [23, 30]) {
    ffmpeg(...inputs, '-filter_complex', steps.join(';'), '-map', '[all]', '-t', ((end - start) / 1_000).toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(quality), '-movflags', '+faststart', out);
    if (statSync(out).size < LARGEST_BYTES) break;
  }
}

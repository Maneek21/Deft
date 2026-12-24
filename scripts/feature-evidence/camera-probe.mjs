// camera-probe.mjs <app folder>: what a video shows of a camera that is switched off and on again, without Deft.
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { launch } from './browser.mjs';
const require = createRequire(path.join(process.argv[2], 'apps/web/package.json'));
const engine = require('playwright')[process.env.DEFT_EVIDENCE_BROWSER];
const server = http.createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('<body></body>'); }).listen(4099);
const browser = await launch(engine);
const page = await (await browser.newContext()).newPage();
await page.goto('http://localhost:4099/');
const said = await page.evaluate(async () => {
  const lines = []; const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
  const colour = (video) => { const c = document.createElement('canvas'); c.width = c.height = 4; const p = c.getContext('2d'); p.drawImage(video, 0, 0, 4, 4); return `${Array.from(p.getImageData(1, 1, 1, 1).data.slice(0, 3))} (${video.videoWidth}x${video.videoHeight})`; };
  const show = async (track) => { const video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true }); document.body.append(video); video.srcObject = new MediaStream([track]); await video.play().catch(() => {}); return video; };
  for (const off of [60, 1000, 5000]) {
    const track = (await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } } })).getVideoTracks()[0];
    const one = await show(track); const copy = await show(track.clone()); await wait(1000);
    lines.push(`off ${off} ms: before ${colour(one)}`);
    track.enabled = false; await wait(off); lines.push(`  off ${colour(one)}, a clone ${colour(copy)}`);
    track.enabled = true;
    let last = 0; for (const at of [50, 200, 500, 1500, 4000, 8000]) { await wait(at - last); last = at; lines.push(`  on for ${at} ms ${colour(one)}, muted ${track.muted}`); }
    const again = await show(track); await wait(500); lines.push(`  a new video of it ${colour(again)}`);
    one.srcObject = new MediaStream([track]); await wait(500); lines.push(`  the same video with a new stream ${colour(one)}`);
    track.stop();
  }
  return lines;
});
console.log(said.map((line) => `probe ${line}`).join('\n'));
await browser.close(); server.close(); process.exit(0);

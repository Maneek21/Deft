// Puts both sides next to each other: compares every pair of photos pixel by pixel, lists what differs, and writes one
// index page. Ends with an error when a check failed or anything differs, after everything is written.
//   node compare.mjs --out <folder with before/ and after/> --before <commit> --after <commit>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launch } from './browser.mjs';
import { option } from './lib.mjs';

const out = option('out');
const commits = { before: option('before'), after: option('after') };
const SIDES = ['before', 'after'];
const checks = [];
const differences = [];
const onPurpose = [];

const parts = {};
for (const side of SIDES) {
  parts[side] = {};
  for (const part of ['photos', 'numbers', 'videos']) {
    const file = path.join(out, side, `${part}.json`);
    const found = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    checks.push({ side, name: `The ${part} part ran to its end`, pass: Boolean(found) });
    parts[side][part] = found ?? { checks: [], photos: [], videos: [], pages: [], facts: [] };
    checks.push(...parts[side][part].checks.map((entry) => ({ side, ...entry })));
  }
}

/** Runs in the browser: counts the pixels that differ and draws before, after and, if needed, the difference. */
const comparePair = async ([before, after]) => {
  const load = async (data) => { const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode(); return image; };
  const [a, b] = [await load(before), await load(after)];
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const pixels = (image) => {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height);
  };
  const [left, right] = [pixels(a), pixels(b)];
  const marks = new ImageData(width, height);
  let changed = 0;
  for (let i = 0; i < left.data.length; i += 4) {
    const same = left.data[i] === right.data[i] && left.data[i + 1] === right.data[i + 1] && left.data[i + 2] === right.data[i + 2] && left.data[i + 3] === right.data[i + 3];
    const grey = 200 + Math.round(((left.data[i] + left.data[i + 1] + left.data[i + 2]) / 3) * 0.2);
    marks.data.set(same ? [grey, grey, grey, 255] : [220, 0, 60, 255], i);
    if (!same) changed += 1;
  }
  const gap = 12;
  const columns = changed ? 3 : 2;
  const canvas = new OffscreenCanvas(width * columns + gap * (columns - 1), height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.putImageData(left, 0, 0);
  context.putImageData(right, width + gap, 0);
  if (changed) context.putImageData(marks, (width + gap) * 2, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 32_768) text += String.fromCharCode(...bytes.subarray(i, i + 32_768));
  return { changed, share: changed / (width * height), sameSize: a.width === b.width && a.height === b.height, png: btoa(text) };
};

mkdirSync(path.join(out, 'side-by-side'), { recursive: true });
const pairs = [];
const files = new Map(SIDES.flatMap((side) => parts[side].photos.photos.map((entry) => [entry.file, entry])));
const browser = await launch();
const page = await browser.newPage();
for (const [file, { name, variant, onPurpose: wanted }] of files) {
  const sides = SIDES.map((side) => path.join(out, side, file));
  const missing = SIDES.filter((_, n) => !existsSync(sides[n]));
  if (missing.length) { differences.push(`Photo "${name}", ${variant}: missing ${missing.join(' and ')}`); continue; }
  const result = await page.evaluate(comparePair, sides.map((side) => readFileSync(side).toString('base64')));
  const picture = `side-by-side/${path.basename(file)}`;
  writeFileSync(path.join(out, picture), Buffer.from(result.png, 'base64'));
  pairs.push({ name, variant, picture, changed: result.changed, share: result.share, onPurpose: Boolean(wanted) });
  if (result.changed) (wanted ? onPurpose : differences).push(`Photo "${name}", ${variant}: ${result.changed} pixels differ (${(result.share * 100).toFixed(3)} %)${result.sameSize ? '' : ', and the size differs'}`);
}
await browser.close();

const byName = (list) => new Map(list.map((entry) => [entry.name, entry]));
const both = (part, key) => {
  const [left, right] = SIDES.map((side) => byName(parts[side][part][key] ?? []));
  return [...new Set([...left.keys(), ...right.keys()])].map((name) => ({ name, before: left.get(name), after: right.get(name) }));
};
for (const { name, before, after } of both('videos', 'facts')) {
  if (before?.value !== after?.value) (before?.onPurpose && after?.onPurpose ? onPurpose : differences).push(`${name}: ${before?.value ?? 'missing'} before, ${after?.value ?? 'missing'} after`);
}
for (const { name, before, after } of both('videos', 'videos')) {
  if (!before || !after) differences.push(`Video "${name}": missing ${before ? 'after' : 'before'}`);
}
const isMoment = ({ before, after }) => (before ?? after).moment !== undefined;
const numbers = both('numbers', 'pages').filter((entry) => !isMoment(entry));
const work = both('numbers', 'pages').filter(isMoment);
const moments = both('videos', 'pages');
const videos = both('videos', 'videos').filter(({ before, after }) => before && after);
const failed = checks.filter((entry) => !entry.pass);

// ---- the index page ----
const esc = (text) => String(text ?? '').replace(/[&<>"]/g, (letter) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[letter]);
const kb = (bytes) => Math.round(bytes / 1024).toLocaleString('en-US');
const pair = (before, after, show = String) => {
  const change = before && after !== undefined ? Math.round(((after - before) / before) * 100) : null;
  return `<td>${before === undefined ? '-' : show(before)}</td><td>${after === undefined ? '-' : show(after)}</td><td>${change === null ? '' : `${change > 0 ? '+' : ''}${change} %`}</td>`;
};
const visitRow = (name, visit, before, after) => `<tr><th>${esc(name)}</th><td>${visit === 'first' ? 'first visit' : 'again'}</td>${pair(before?.requests, after?.requests)}${pair(before?.bytes, after?.bytes, kb)}${pair(before?.ms, after?.ms)}<td>${before ? `${before.fastest} to ${before.slowest}` : '-'}</td><td>${after ? `${after.fastest} to ${after.slowest}` : '-'}</td></tr>`;
const list = (items, none) => (items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>` : `<p>${none}</p>`);
const variants = ['desktop-light', 'desktop-dark', 'phone'];
writeFileSync(path.join(out, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Before and after</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:24px;max-width:1500px;color:#1f2937;background:#fff}
table{border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{border-bottom:1px solid #e5e7eb;padding:4px 10px;text-align:right}th:first-child,td:first-child{text-align:left}
img,video{max-width:100%;border:1px solid #d1d5db}.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}.bad{color:#b91c1c}.scroll{overflow-x:auto}figure{margin:0 0 24px}
</style></head><body>
<h1>Before and after</h1>
<p>Before: <code>${esc(commits.before)}</code><br>After: <code>${esc(commits.after)}</code></p>
<p><strong>${pairs.length}</strong> photo pairs, <strong class="${pairs.some((entry) => entry.changed) ? 'bad' : ''}">${pairs.filter((entry) => !entry.changed).length}</strong> identical. <strong>${checks.length - failed.length}</strong> of <strong>${checks.length}</strong> checks passed.</p>
<p><a href="#differences">Differences</a> · <a href="#failed">Failed checks</a> · <a href="#numbers">Numbers</a> · <a href="#videos">Videos</a> · <a href="#photos">Photos</a> · <a href="#checks">All checks</a></p>
<h2 id="differences">Differences (${differences.length})</h2>${list(differences.map((text) => `<span class="bad">${esc(text)}</span>`), 'None.')}
<h2 id="on-purpose">Changed on purpose (${onPurpose.length})</h2>${list(onPurpose.map(esc), 'None.')}
${pairs.filter((entry) => entry.onPurpose).map((entry) => `<figure><figcaption>${esc(entry.name)}, ${entry.variant.replace('-', ', ')}</figcaption><a href="${entry.picture}"><img loading="lazy" src="${entry.picture}" alt="${esc(entry.name)}, before and after"></a></figure>`).join('\n')}
<h2 id="failed">Failed checks (${failed.length})</h2>${list(failed.map((entry) => `<span class="bad">${entry.side}: ${esc(entry.name)}</span> ${esc(entry.detail)}${entry.picture ? ` <a href="${entry.side}/${esc(entry.picture)}">picture</a>` : ''}`), 'None.')}
<h2 id="numbers">Numbers</h2>
<p>Middle value of several visits, one page at a time. "First visit" has an empty browser cache. Time is from opening the address until the page's own content is on it. Both sides ran one after the other on the same machine; compare the change with the spread before reading anything into it.</p>
<div class="scroll"><table><tr><th>Page</th><th></th><th colspan="3">Requests: before, after, change</th><th colspan="3">KB: before, after, change</th><th colspan="3">Ms until content: before, after, change</th><th>Spread before</th><th>Spread after</th></tr>
${numbers.flatMap(({ name, before, after }) => ['first', 'again'].map((visit) => visitRow(name, visit, before?.[visit], after?.[visit]))).join('\n')}</table></div>
<h3>Work in a busy workspace</h3>
<p>Middle value of several measurements each. 60 more projects with 6,000 tasks and 400 more messages were added first.</p>
<div class="scroll"><table><tr><th>What</th><th colspan="3">Before, after, change</th><th>Spread before</th><th>Spread after</th></tr>${work.map(({ name, before, after }) => `<tr><th>${esc(name)}</th>${pair(before?.moment, after?.moment)}<td>${esc(before?.spread)}</td><td>${esc(after?.spread)}</td></tr>`).join('\n')}</table></div>
<h3>Moments in the videos</h3>
<p>One measurement each, with typing time and the recording's own load in it.</p>
<div class="scroll"><table><tr><th>Moment</th><th colspan="3">Ms: before, after, change</th></tr>${moments.map(({ name, before, after }) => `<tr><th>${esc(name)}</th>${pair(before?.moment, after?.moment)}</tr>`).join('\n')}</table></div>
<h2 id="videos">Videos</h2>
${videos.map(({ name, before, after }) => `<figure><h3>${esc(name)}</h3><button type="button" onclick="this.parentNode.querySelectorAll('video').forEach(v=>{v.currentTime=0;v.play()})">Play both</button><div class="two"><div>Before<video controls muted preload="none" src="before/${esc(before.file)}"></video></div><div>After<video controls muted preload="none" src="after/${esc(after.file)}"></video></div></div></figure>`).join('\n')}
<h2 id="photos">Photos</h2><p>Left is before, right is after. When they differ, a third picture marks the pixels that differ in red. Clock times, ages like "3 minutes ago" and random ids are replaced by fixed text before a photo is taken.</p>
${variants.map((variant) => `<h3>${variant.replace('-', ', ')}</h3>${pairs.filter((entry) => entry.variant === variant && !entry.onPurpose).sort((a, b) => b.changed - a.changed).map((entry) => `<figure><figcaption class="${entry.changed ? 'bad' : ''}">${esc(entry.name)}: ${entry.changed ? `${entry.changed} pixels differ` : 'identical'}</figcaption><a href="${entry.picture}"><img loading="lazy" src="${entry.picture}" alt="${esc(entry.name)}, before and after"></a></figure>`).join('\n')}`).join('\n')}
<h2 id="checks">All checks</h2><details><summary>${checks.length} checks</summary>${list(checks.map((entry) => `${entry.pass ? 'pass' : '<span class="bad">FAIL</span>'} ${entry.side}: ${esc(entry.name)}`), 'None.')}</details>
</body></html>
`);
const summary = { commits, onPurpose, photos: { pairs: pairs.length, onPurpose: pairs.filter((entry) => entry.onPurpose).length, identical: pairs.filter((entry) => !entry.changed).length }, checks: { all: checks.length, failed: failed.map(({ side, name, detail }) => ({ side, name, detail })) }, differences, numbers, work, moments };
writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
const lines = [`## Before and after`, '', `${pairs.length} photo pairs, ${summary.photos.identical} identical. ${checks.length - failed.length} of ${checks.length} checks passed.`, '',
  `### Differences (${differences.length})`, ...differences.map((text) => `- ${text}`), '', `### Changed on purpose (${onPurpose.length})`, ...onPurpose.map((text) => `- ${text}`), '', `### Failed checks (${failed.length})`, ...failed.map((entry) => `- ${entry.side}: ${entry.name} ${entry.detail ?? ''}`), ''];
writeFileSync(path.join(out, 'summary.md'), lines.join('\n'));
console.log(lines.join('\n'));
if (failed.length || differences.length) process.exitCode = 1;

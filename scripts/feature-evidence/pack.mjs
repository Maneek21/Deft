// Puts the results of all stories into one folder that opens from disk: index.html, summary.json and summary.md.
//   pack.mjs --out <folder> [--commit <id>] [--stories "a b"]
// The exit code is 1 when a check failed or a story has no result.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { option, storyNames } from './lib.mjs';

const out = path.resolve(option('out'));
const commit = option('commit', '');
const names = option('stories', '').split(/\s+/).filter(Boolean);
const results = (names.length ? names : storyNames()).map((name) => {
  const file = path.join(out, name, 'result.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  return { name, title: name, pass: false, checks: [{ what: 'The story has a result', pass: false, detail: 'Its job stopped before the story ended. See the log of the job.' }], photos: [], videos: [] };
});
const failed = (story) => story.checks.filter((check) => !check.pass);
const green = results.every((story) => story.pass);
const total = (key) => results.reduce((sum, story) => sum + story[key].length, 0);
const headline = `${results.filter((story) => story.pass).length} of ${results.length} features passed, ${total('checks')} checks, ${total('photos')} photos, ${total('videos')} videos`;

const text = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const state = (pass) => `<span class="${pass ? 'pass' : 'fail'}">${pass ? 'Passed' : 'Failed'}</span>`;
const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
const feature = (story) => {
  const src = (file) => text(`${story.name}/${file}`);
  const wrong = failed(story);
  return `<section id="${text(story.name)}">
<h2>${text(story.title)} ${state(story.pass)}</h2>
<p class="note">${text(story.name)}, ${story.hosted ? 'hosted' : 'self-hosted'} install</p>
${wrong.length ? `<h3>Failed checks</h3><ul>${wrong.map((check) => `<li><strong>${text(check.what)}</strong>${check.step ? ` (step ${text(check.step)})` : ''}<br>${text(check.detail)}<div class="photos">${(check.pictures ?? []).map((file) => `<a href="${src(file)}"><img loading="lazy" src="${src(file)}" alt="The screen when this failed"></a>`).join('')}</div></li>`).join('')}</ul>` : ''}
${story.skipped?.length ? `<h3>Skipped in ${text(story.browser)}</h3><ul>${story.skipped.map((one) => `<li>${text(one.what)}: ${text(one.reason)}</li>`).join('')}</ul>` : ''}
${story.videos.map((video) => `<h3>${text(video.title)}</h3>
<video controls preload="metadata" src="${src(video.file)}" aria-label="${text(video.title)}"></video>
<p class="note">${clock(video.seconds)} long. The steps:</p><ul class="steps">${video.steps.map((step) => `<li>${clock(step.second)} &nbsp; ${text(step.text)}</li>`).join('')}</ul>`).join('\n')}
${story.photos.length ? `<h3>Photos</h3><div class="photos">${story.photos.map((photo, n) => `<figure><a href="${src(photo.file)}"><img loading="lazy" src="${src(photo.file)}" alt="${text(photo.title)}"></a><figcaption>${n + 1}. ${text(photo.title)}<br><span class="note">${text(photo.screen)} · ${text(photo.who)}</span></figcaption></figure>`).join('')}</div>` : ''}
<details><summary>All ${story.checks.length} checks</summary><ul>${story.checks.map((check) => `<li>${state(check.pass)} ${text(check.what)}</li>`).join('')}</ul></details>
</section>`;
};
writeFileSync(path.join(out, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Feature evidence</title>
<style>
:root{color-scheme:light dark;--back:light-dark(#fff,#111827);--ink:light-dark(#111827,#f3f4f6);--soft:light-dark(#4b5563,#9ca3af);--line:light-dark(#d1d5db,#374151);--good:light-dark(#166534,#86efac);--bad:light-dark(#b91c1c,#fca5a5)}
body{margin:0 auto;max-width:1200px;padding:24px 16px 64px;font:16px/1.5 system-ui,sans-serif;background:var(--back);color:var(--ink)}
h1{font-size:28px;margin:0}h2{font-size:22px;margin:0}h3{font-size:17px;margin:24px 0 8px}a{color:inherit}ul{padding-left:20px}li{overflow-wrap:anywhere}
section{border-top:1px solid var(--line);margin-top:40px;padding-top:24px}.note{color:var(--soft);font-size:14px;margin:4px 0}.pass,.fail{font-size:14px;font-weight:600}.pass{color:var(--good)}.fail{color:var(--bad)}
video{width:100%;max-height:80vh;background:#111827;border-radius:8px}.steps{list-style:none;padding:0;margin:0}
.photos{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;align-items:start}figure{margin:0}img{max-width:100%;max-height:420px;border:1px solid var(--line);border-radius:4px;box-sizing:border-box}
summary{cursor:pointer;margin-top:24px}
</style></head><body>
<h1>Feature evidence</h1>
<p>${text(headline)}.</p>${commit ? `<p class="note">Commit ${text(commit)}. Every person, company and text is made up.</p>` : ''}
<nav aria-label="Features"><ul>${results.map((story) => `<li><a href="#${text(story.name)}">${text(story.title)}</a> ${state(story.pass)}</li>`).join('')}</ul></nav>
${results.map(feature).join('\n')}
</body></html>
`);
writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ commit, pass: green, stories: results }, null, 2));
const cell = (value) => text(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
writeFileSync(path.join(out, 'summary.md'), [
  '# Feature evidence', '', `${headline}.${commit ? ` Commit \`${commit}\`.` : ''}`, '',
  '| Feature | Result | Checks | Videos | Photos |', '| --- | --- | --- | --- | --- |',
  ...results.map((story) => `| ${cell(story.title)} | ${story.pass ? 'Passed' : 'Failed'} | ${story.checks.length - failed(story).length} of ${story.checks.length} | ${story.videos.map((video) => clock(video.seconds)).join(', ') || 'none'} | ${story.photos.length} |`),
  ...results.filter((story) => failed(story).length).flatMap((story) => ['', `## ${cell(story.title)}`, '', ...failed(story).map((check) => `- **${cell(check.what)}**: ${cell(check.detail)}`)]),
  ...results.filter((story) => story.skipped?.length).flatMap((story) => ['', `## Skipped in ${story.browser}: ${cell(story.title)}`, '', ...story.skipped.map((one) => `- ${cell(one.what)}: ${cell(one.reason)}`)]), '',
].join('\n'));
console.log(headline);
process.exit(green ? 0 : 1);

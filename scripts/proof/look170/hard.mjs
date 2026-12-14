// Hard content for the sweep, put straight into the run's throwaway database:
// very long names, Hindi, Arabic and emoji, counts of 0, 1 and 999, an agent
// with no name and a link to a deleted channel.
// Usage: node look170/hard.mjs --base <url> --private <dir> --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { sharedSession } from '../lib/api.mjs';
import { people, PASSWORD } from '../people.mjs';
import { sql } from '../lib/clock.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const PRIVATE = path.resolve(arg('private'));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const state = { ...read(path.join(PRIVATE, 'state.json')), password: PASSWORD };
const varsFile = path.join(PRIVATE, 'vars.json'); const vars = read(varsFile);
const problemsFile = path.join(path.resolve(arg('out')), 'seed-problems.json'); const problems = read(problemsFile);
const nadia = sharedSession(state, arg('base'), 'nadia', people.nadia);
const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
const step = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { problems.push(`${name}: ${String(e.message).slice(0, 300)}`); console.log('FAIL', name, e.message); } };
const LONG = 'Wilhelmina Konstantinopolskaya Featherstonehaugh de la Cruz X'.slice(0, 60);
const UNBROKEN = 'https://status.example.com/incidents/2026/12/14/eu-west-dns-timeouts-and-everything-that-followed-from-it-without-a-single-space';
const { ids } = state;

await step('names', () => {
  for (const [key, name] of [['mei', LONG], ['jonah', 'अनन्या कृष्णमूर्ति चट्टोपाध्याय'], ['kai', 'عبد الرحمن بن محمد القحطاني'], ['aria', '🦊 Aria ✨👩🏽‍💻']]) sql(`UPDATE users SET name = ${lit(name)} WHERE email = ${lit(people[key].email)};`);
  sql(`UPDATE projects SET name = 'Beacon 2.0 launch across every region, every plan and every customer' WHERE id = ${lit(ids.projects.launch)};`);
  sql(`UPDATE spaces SET name = 'a-channel-name-that-nobody-should-ever-choose-but-somebody-did' WHERE id = ${lit(ids.spaces.design)};`);
  sql(`UPDATE drives SET name = 'الشركة: كل المستندات والملفات المشتركة بين جميع الفرق والمشاريع' WHERE id = ${lit(ids.drives.company)};`);
});
await step('titles', () => {
  const t = (title, to) => sql(`UPDATE tasks SET title = ${lit(to)} WHERE id = ${lit(ids.tasks[title].id)};`);
  t('Launch blog post', 'लॉन्च ब्लॉग पोस्ट: अंतिम समीक्षा और प्रकाशन से पहले की जाँच सूची');
  t('Pricing page for 2.0', 'صفحة الأسعار: مراجعة النص والأرقام قبل الإطلاق');
  t('Alert rules per environment', `Read ${UNBROKEN} first`);
  t('Landing page hero copy', '🚀🚀🚀');
});
await step('an agent with no name', () => sql(`UPDATE agent_employees SET name = '' WHERE id = ${lit(ids.agents.scout.employeeId)}; UPDATE users SET name = '' WHERE id = ${lit(ids.agents.scout.userId)};`));
await step('messages', async () => {
  for (const text of ['नमस्ते टीम, क्या हम बुधवार तक तैयार हैं?', 'مرحبا، هل انتهينا من صفحة الحالة؟ نحتاج رابطا واحدا: beacon', '🎉🎉🎉', UNBROKEN]) await nadia.post(`/api/messages/${ids.spaces.launch}`, { content: `<p>${text}</p>` });
});
await step('counts of 0, 1 and 999', async () => {
  const org = sql(`SELECT org_id FROM spaces WHERE id = ${lit(ids.spaces.random)};`).split('\n')[0];
  const kai = sql(`SELECT id FROM users WHERE email = ${lit(people.kai.email)};`).split('\n')[0];
  for (const key of ['random', 'customers']) await nadia.post(`/api/spaces/${ids.spaces[key]}/read`);
  const add = (space, n) => sql(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at) SELECT 'k' || substr(md5(${lit(space)} || i), 1, 23), ${lit(org)}, ${lit(space)}, ${lit(kai)}, '<p>Note ' || i || '</p>', now() + i * interval '1 millisecond', now() + i * interval '1 millisecond' FROM generate_series(1, ${n}) i;`);
  add(ids.spaces.random, 999); add(ids.spaces.customers, 1);
});
await step('a deleted channel', async () => {
  const space = await nadia.post('/api/spaces', { name: 'old-plans', type: 'public', description: 'Plans we dropped' });
  await nadia.post(`/api/messages/${ids.spaces.launch}`, { content: `<p>The old notes are in <a href="${arg('base')}/chat?space=${space.id}">old-plans</a>.</p>` });
  await nadia.req('DELETE', `/api/spaces/${space.id}`);
  vars.deletedSpace = space.id;
});
fs.writeFileSync(varsFile, JSON.stringify(vars, null, 2));
fs.writeFileSync(problemsFile, JSON.stringify(problems, null, 2));

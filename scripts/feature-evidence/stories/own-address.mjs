import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { show } from '../apps.mjs';

export const title = 'An app on your own server opens inside Deft';
export const hosted = false;
export const address = 'https://fernhill.example';
const EMAIL = 'https://email.fernhill.example';
const APP_PORT = 4015;
const AI_PORT = 4014;
export const beside = { [EMAIL]: APP_PORT };
export const standIns = { 'https://api.anthropic.com': `http://localhost:${AI_PORT}` };
// The app is stopped on purpose for the pictures of the page without it.
export const expected = [/^502 GET https:\/\/email\.fernhill\.example\/$/, /^console: Failed to load resource: .* status of 502 \(Bad Gateway\) https:\/\/email\.fernhill\.example\/$/];

const LONG = 3500;
const API = 'http://localhost:4011';
const ANSWER = 'Thank you, Mara. Friday before noon suits us well. Please bring all twelve lamps then.';
const WISH = 'Say yes to Friday before noon, and thank them.';
const MAILS = [
  { from: 'Mara Voss', at: 'mara@lanternworks.example', subject: 'Lamps for the fair', time: '9:42', text: ['Hello Priya,', 'We can bring the twelve lamps on Thursday afternoon or on Friday before noon. Which day suits you better?', 'Mara, Lantern Works'] },
  { from: 'Oak & Quill Print', at: 'desk@oakandquill.example', subject: 'Names for the badges', time: '9:10', text: ['Hello Priya,', 'The badges can go to print as soon as we have the list of names. Wednesday would be a good day for us.', 'Your print desk'], task: 'Order the name badges' },
  { from: 'Pinegate Kitchen', at: 'lunch@pinegate.example', subject: 'Lunch on Saturday', time: 'Yesterday', text: ['Hello Priya,', 'We have planned soup and bread for sixty people. Tell us if there will be more of you.', 'Pinegate Kitchen'] },
];

// The app Email, played by a small server. Its page says and hears the words of Deft's test stand-in
// (apps/web/test/address-app/stand-in.ts): ready, now, open, out, gone. A sign-in is a cookie of its own.
const sessions = new Map();
const readers = new Map();
const writers = new Map();
const asked = [];
const heard = [];
const waiting = new Map();
let tasks = {};
let clientId = '';

const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Email, a stand-in</title><style>
:root{--ground:#fff;--side:#f6f7f9;--ink:#1c2430;--quiet:#5a6675;--line:#dfe3e9;--mark:#0f766e;--on:#fff;--chosen:#e3f1ef}
:root[data-look=dark]{--ground:#14181d;--side:#1a1f26;--ink:#e8ecf1;--quiet:#a3aebb;--line:#2d343d;--mark:#5cc8bb;--on:#0d1a18;--chosen:#1f3533;color-scheme:dark}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;height:100dvh;display:flex;flex-direction:column;background:var(--ground);color:var(--ink);font:15px/1.5 system-ui,'Liberation Sans',sans-serif}
main{flex:1;min-height:0;display:flex}nav{width:340px;flex:none;display:flex;flex-direction:column;background:var(--side);border-right:1px solid var(--line)}
input,textarea{width:100%;font:inherit;color:inherit;background:var(--ground);border:1px solid var(--line);border-radius:8px;padding:9px 12px}input:focus,textarea:focus{outline:2px solid var(--mark);outline-offset:0}
#look-for{padding:14px}ul{list-style:none;margin:0;padding:0;overflow:auto}li button{width:100%;text-align:left;border:0;border-top:1px solid var(--line);background:none;color:inherit;font:inherit;padding:12px 16px;cursor:pointer}
li button[aria-current=true]{background:var(--chosen)}li b{display:flex;justify-content:space-between;gap:8px}li b span,small,.quiet{color:var(--quiet);font-weight:400;font-size:13px}
article{flex:1;min-width:0;overflow:auto;padding:22px 28px}h1{font-size:21px;margin:0 0 2px}article p{max-width:620px;margin:14px 0}label{display:block;font-weight:600;margin:22px 0 6px;max-width:620px}
textarea{max-width:620px;height:104px;display:block;resize:none}.do{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}.do button,#back,#in{font:inherit;font-weight:600;border-radius:8px;border:1px solid var(--line);background:var(--ground);color:var(--ink);padding:8px 14px;cursor:pointer}.do button.first{background:var(--mark);border-color:var(--mark);color:var(--on)}
footer{flex:none;border-top:1px solid var(--line);padding:7px 16px;font-size:13px;color:var(--quiet)}#nobody{margin:auto;text-align:center;padding:24px}#back{margin-bottom:16px;display:none}
@media(max-width:700px){nav{width:100%;border:0}article{padding:18px}main[data-open=no] article{display:none}main[data-open=yes] nav{display:none}#back{display:inline-block}}
</style></head><body><main id="app" data-open="no" hidden>
<nav aria-label="Mails"><div id="look-for"><input id="search" type="search" aria-label="Search mail" placeholder="Search mail, or press /"></div><ul id="list"></ul></nav>
<article><p id="none" class="quiet">Choose a mail to read it.</p><div id="mail" hidden><button id="back">All mails</button><h1 id="subject"></h1><small id="from"></small><div id="text"></div>
<div class="do" id="task-row"><button id="task">Open the task in Deft</button></div>
<label for="reply">Your answer</label><textarea id="reply" placeholder="Write an answer"></textarea>
<div class="do" id="defty-row"><button id="defty" class="first">Let Defty draft an answer</button></div><p class="quiet" id="said" role="status"></p></div></article></main>
<div id="nobody" hidden><h1>Nobody is signed in</h1><p class="quiet">Open Email from Deft to sign in.</p></div>
<footer>A stand-in for the app Email. Every mail is made up.</footer>
<script>
const DEFT = ${JSON.stringify(address)}, MAILS = ${JSON.stringify(MAILS)}, WISH = ${JSON.stringify(WISH)};
const $ = (id) => document.getElementById(id), framed = window.top !== window;
const say = (words) => window.top.postMessage({ is: 'deft-app', v: 1, ...words }, DEFT);
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then((answer) => answer.json());
let me = null, open = null;
const look = (dark) => { document.documentElement.dataset.look = dark ? 'dark' : 'light'; };
look(matchMedia('(prefers-color-scheme: dark)').matches);
function list() {
  const words = $('search').value.trim().toLowerCase();
  $('list').replaceChildren(...MAILS.filter((mail) => (mail.from + mail.subject + mail.text.join()).toLowerCase().includes(words)).map((mail) => {
    const item = document.createElement('li'), button = document.createElement('button'), top = document.createElement('b'), time = document.createElement('span'), subject = document.createElement('div');
    top.textContent = mail.from; time.textContent = mail.time; top.append(time); subject.textContent = mail.subject;
    button.append(top, subject); button.setAttribute('aria-current', mail === open); button.onclick = () => read(mail); item.append(button); return item;
  }));
}
function read(mail) {
  if (mail !== open) { $('reply').value = ''; $('said').textContent = ''; }
  open = mail; $('app').dataset.open = mail ? 'yes' : 'no'; $('none').hidden = Boolean(mail); $('mail').hidden = !mail; list();
  if (!mail) return;
  $('subject').textContent = mail.subject; $('from').textContent = mail.from + ' <' + mail.at + '>';
  $('text').replaceChildren(...mail.text.map((line) => Object.assign(document.createElement('p'), { textContent: line })));
  $('task-row').hidden = !mail.task || !framed; $('defty-row').hidden = framed;
}
function show(session) {
  me = session; $('app').hidden = !me; $('nobody').hidden = Boolean(me); if (!me) return read(null);
  list();
  const back = new URLSearchParams(location.search);
  if (!framed && back.has('mail')) { read(MAILS[Number(back.get('mail'))]); if (me.provider) $('said').textContent = 'Defty can write for you now. The mail goes to ' + me.provider + ', the AI provider of your workspace.'; }
}
$('search').oninput = list; $('back').onclick = () => read(null);
$('task').onclick = () => say({ say: 'open', what: 'task', id: me.tasks[open.task] });
$('defty').onclick = async () => {
  if (!me.provider) { location.href = '/connect?mail=' + MAILS.indexOf(open); return; }
  $('said').textContent = 'Defty is writing…';
  const answer = await post('/write', { mail: MAILS.indexOf(open) });
  $('reply').value = answer.text || ''; $('said').textContent = answer.text ? 'A draft by Defty. Nothing is sent: read it first.' : answer.error;
};
addEventListener('keydown', (event) => { if (event.key === '/' && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { event.preventDefault(); $('search').focus(); $('search').select(); } });
if (framed) {
  addEventListener('message', async (event) => {
    if (event.source !== window.top || event.origin !== DEFT || event.data?.is !== 'deft') return;
    if (event.data.say === 'now') { look(event.data.look === 'dark'); if (me?.person !== event.data.person) show(await post('/session', { person: event.data.person, workspace: event.data.workspace })); }
    if (event.data.say === 'out') { await post('/out'); show(null); say({ say: 'gone' }); }
  });
  say({ say: 'ready' });
} else fetch('/session').then((answer) => answer.json()).then(show);
</script></body></html>`;

const json = (path, body, headers = {}) => fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async (answer) => {
  const said = await answer.json();
  if (!answer.ok) throw new Error(`${path} answered ${answer.status} ${said.error ?? ''}`);
  return said;
});
/** One tool of Deft, asked as a connected app asks. */
async function tool(token, name, args = {}) {
  const { result } = await json('/api/mcp/v1', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { authorization: `Bearer ${token}` });
  return JSON.parse(result.content[0].text);
}
const challenge = (verifier) => createHash('sha256').update(verifier).digest('base64url');
const callback = `${EMAIL}/callback`;
const register = async (scope) => (await json('/oauth/register', { client_name: 'Email', redirect_uris: [callback], scope })).client_id;
const exchange = async (client, code, verifier) => (await json('/oauth/token', { grant_type: 'authorization_code', client_id: client, code, redirect_uri: callback, code_verifier: verifier })).access_token;

const app = createServer(async (request, response) => {
  const url = new URL(request.url, EMAIL);
  const key = /(?:^|; )session=([\w-]+)/.exec(request.headers.cookie ?? '')?.[1];
  const session = sessions.get(key);
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = () => JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const answer = (value, headers = {}) => { response.writeHead(200, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value)); };
  const go = (to) => { response.writeHead(302, { location: to }); response.end(); };
  const provider = async (person) => (writers.has(person) ? (await tool(readers.get(person), 'platform_context')).defty_writing : undefined);
  const known = async (one) => (one ? { ...one, tasks, provider: (await provider(one.person))?.provider } : null);
  asked.push(request.headers['user-agent'] ?? '');
  try {
    if (url.pathname === '/session' && request.method === 'POST') {
      const id = randomUUID();
      const { person, workspace } = body();
      sessions.set(id, { person, workspace });
      return answer(await known(sessions.get(id)), { 'set-cookie': `session=${id}; Path=/; Secure; HttpOnly; SameSite=Lax` });
    }
    if (url.pathname === '/session') return answer(await known(session));
    if (url.pathname === '/out') { sessions.delete(key); heard.push(session?.person); return answer({}, { 'set-cookie': 'session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' }); }
    if (url.pathname === '/connect') {
      const [state, verifier] = [randomUUID(), randomBytes(32).toString('base64url')];
      waiting.set(state, { verifier, mail: url.searchParams.get('mail') ?? '0' });
      return go(`${address}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callback, scope: 'ask:defty', state, code_challenge: challenge(verifier), code_challenge_method: 'S256' })}`);
    }
    if (url.pathname === '/callback') {
      const { verifier, mail } = waiting.get(url.searchParams.get('state'));
      if (url.searchParams.has('code')) writers.set(session.person, await exchange(clientId, url.searchParams.get('code'), verifier));
      return go(`/for?mail=${mail}#${session.person}.${session.workspace}`);
    }
    if (url.pathname === '/write') {
      const { to } = await provider(session.person);
      return answer(await tool(writers.get(session.person), 'defty_write', { request: randomUUID(), to, wish: WISH, text: MAILS[body().mail].text.join('\n') }));
    }
    if (url.pathname === '/favicon.ico') { response.writeHead(204); return response.end(); }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `frame-ancestors ${address}` });
    response.end(page());
  } catch (error) { console.log(`The stand-in failed: ${error.message}`); response.writeHead(500); response.end('{}'); }
});
const listen = (server, port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, 'localhost', () => { server.unref(); resolve(); }); });
const stop = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

// The made-up AI provider. It keeps what it was asked.
const questions = [];
const ai = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  response.writeHead(200, { 'content-type': 'application/json' });
  if (request.method !== 'POST') return response.end('{"data":[]}');
  questions.push(Buffer.concat(chunks).toString('utf8'));
  await new Promise((resolve) => { setTimeout(resolve, 900); });
  response.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'made-up', content: [{ type: 'text', text: ANSWER }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 412, output_tokens: 28 } }));
});

export async function setup({ api, company }) {
  await listen(app, APP_PORT);
  await listen(ai, AI_PORT);
  tasks = company.tasks;
  await api('owner', 'PUT', '/api/org/ai-config', { api_keys: { anthropic: 'made-up-for-pictures' } });
  clientId = await register('ask:defty');
  // Priya connected the app before, to read the workspace. Asking Defty is a permission of its own.
  const client = await register('read:workspace');
  const verifier = randomBytes(32).toString('base64url');
  const { redirect_to: to } = await api('member', 'POST', '/api/oauth/authorize', { response_type: 'code', client_id: client, redirect_uri: callback, scope: 'read:workspace', code_challenge: challenge(verifier), code_challenge_method: 'S256' });
  readers.set(company.people.member.id, await exchange(client, new URL(to).searchParams.get('code'), verifier));
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api, company }) {
  const { member } = company.people;
  const SCREENS = [{}, { theme: 'dark' }, { phone: true }];
  const inside = (page) => page.frameLocator('iframe[title="Email"]').frameLocator('iframe');
  const place = (page) => page.locator('[data-address-app="email"]');
  const row = (page) => page.locator('aside').getByRole('link', { name: 'Email', exact: true });
  const mail = (page, subject) => inside(page).getByRole('button', { name: new RegExp(subject) });
  const added = async () => (await api('member', 'GET', '/api/address-apps')).apps;
  const setUp = (page) => page.getByRole('button', { name: 'Set up Email', exact: true });
  const field = (page) => page.getByRole('textbox', { name: 'Where will Email be?' });
  const lines = (page) => page.getByRole('region', { name: 'What to type on your server' });
  const appsPage = async (page) => { await page.goto('/settings/apps'); await page.getByRole('heading', { name: 'Runs on your own server' }).waitFor(); };
  const answers = (page) => page.getByRole('dialog').getByText('Email answers.').waitFor();
  const linesAreRight = async (page) => {
    const text = await lines(page).innerText();
    return [`DEFT_URL=${address}`, `DEFT_EMAIL_URL=${EMAIL}`, 'DEFT_EMAIL_WORKSPACE='].every((part) => text.includes(part));
  };
  const theApp = async (page) => { await page.goto('/apps/at/email'); await mail(page, 'Lamps for the fair').waitFor(); };
  const looks = (page) => inside(page).locator('html').getAttribute('data-look');

  // 1. The window that adds it. Nothing is saved here.
  for (const screen of SCREENS) {
    const page = await open('owner', screen);
    await appsPage(page);
    await setUp(page).click();
    await check('Deft proposes a name next to its own', async () => await field(page).inputValue() === EMAIL);
    await check('The lines hold the addresses of this Deft and of the app', () => linesAreRight(page));
    await page.getByRole('button', { name: 'Check', exact: true }).click();
    await check('The browser finds the app', () => answers(page));
    await photo(page, 'Set up an app on your own server');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await check('Looking added nothing', async () => (await added()).length === 0);
  await check('A member cannot add it', () => api('member', 'PUT', '/api/address-apps/email', { address: EMAIL }).then(() => false, (error) => error.status === 403));

  await video('Nadia adds an app that runs on her own server', ['owner'], async (nadia) => {
    await appsPage(nadia);
    await show(setUp(nadia));
    await step(nadia, 'Under Settings, Apps, Nadia finds what can run on her own server: Email');
    await check('It is not added yet', () => seen(nadia, 'Not added yet'));
    await sleep(LONG / 2);
    await step(nadia, 'She presses Set up, and types the address the app will have');
    await setUp(nadia).click();
    await field(nadia).click();
    await nadia.keyboard.press('ControlOrMeta+a');
    await field(nadia).pressSequentially(EMAIL, { delay: 70 });
    await check('The address is in the field', async () => await field(nadia).inputValue() === EMAIL);
    await step(nadia, 'Deft shows what to type on the server. The addresses are filled in');
    await show(lines(nadia));
    await check('The lines hold both addresses and her workspace', () => linesAreRight(nadia));
    await sleep(LONG);
    await step(nadia, 'The app runs. She presses Check, and her browser looks whether it answers');
    await nadia.getByRole('button', { name: 'Check', exact: true }).click();
    await check('Email answers', () => answers(nadia));
    await check('Only browsers asked the app, never the server of Deft', () => asked.length > 0 && asked.every((agent) => agent.startsWith('Mozilla/')));
    await sleep(LONG / 2);
    await step(nadia, 'She adds it for everybody. Deft says which key to keep');
    await nadia.getByRole('button', { name: 'Add it for everybody', exact: true }).click();
    await check('It is added', async () => {
      await nadia.getByRole('heading', { name: 'Email is added' }).waitFor();
      await seen(nadia, 'Everybody but guests has it in the menu now.');
      return (await added())[0]?.origin === EMAIL;
    });
    await sleep(LONG);
    await step(nadia, 'Done. Back in the workspace, Email stands in the menu on the left');
    await nadia.getByRole('button', { name: 'Done', exact: true }).click();
    await check('The card says that it is added', () => seen(nadia, 'Email is at email.fernhill.example.'));
    await nadia.locator('aside').getByRole('link', { name: 'Back to workspace' }).click();
    await check('The menu has it', () => row(nadia).waitFor());
    await sleep(LONG / 2);
    await step(nadia, 'One press opens it. The app in these pictures is a stand-in');
    await row(nadia).click();
    await check('The app is there, with its own address above it', async () => { await mail(nadia, 'Lamps for the fair').waitFor(); await place(nadia).getByText('email.fernhill.example', { exact: true }).waitFor(); });
    await sleep(LONG);
  });

  await video('Priya reads her mail inside Deft, and signs out', ['member'], async (priya) => {
    await priya.goto('/dashboard');
    await row(priya).waitFor();
    await step(priya, 'Priya opens Email from the menu. The app in these pictures is a stand-in');
    await row(priya).click();
    await check('Her mails are there', () => mail(priya, 'Lamps for the fair').waitFor());
    await sleep(LONG / 2);
    await step(priya, 'The keyboard works in it at once: she presses / and types');
    await priya.keyboard.press('/');
    await check('The search field of the app has the keyboard', () => expect(inside(priya).getByLabel('Search mail')).toBeFocused());
    await priya.keyboard.type('badges', { delay: 90 });
    await check('One mail is left', () => expect(inside(priya).locator('#list li')).toHaveCount(1));
    await step(priya, 'She opens the mail and begins an answer');
    await mail(priya, 'Names for the badges').click();
    await inside(priya).getByLabel('Your answer').pressSequentially('The list is nearly done. You will have', { delay: 60 });
    await check('The answer is begun', () => expect(inside(priya).getByLabel('Your answer')).toHaveValue('The list is nearly done. You will have'));
    await step(priya, 'The mail is about a task. One press leads to it in Deft');
    await inside(priya).getByRole('button', { name: 'Open the task in Deft' }).click();
    await check('The task is open, and the app is out of sight', async () => { await until(() => new URL(priya.url()).pathname === '/tasks', 'the tasks are open'); await seen(priya, 'Order the name badges'); await seen(priya, 'Ask for sign-off'); return !(await place(priya).isVisible()); });
    await sleep(LONG);
    await step(priya, 'Back to Email. It is as she left it, and the keyboard is in it again');
    await priya.keyboard.press('Escape');
    await row(priya).click();
    await check('The search and the half-written answer are still there', async () => {
      await expect(inside(priya).getByLabel('Your answer')).toBeVisible();
      await expect(inside(priya).getByLabel('Your answer')).toHaveValue('The list is nearly done. You will have');
      await expect(inside(priya).getByLabel('Search mail')).toHaveValue('badges');
    });
    await sleep(LONG / 2);
    await priya.keyboard.press('/');
    await check('The key / works again', () => expect(inside(priya).getByLabel('Search mail')).toBeFocused());
    await sleep(LONG / 2);
    await step(priya, 'Priya logs out of Deft');
    await priya.getByRole('button', { name: 'More options' }).click();
    await priya.getByRole('menuitem', { name: 'Log out' }).click();
    await check('Deft asks for a sign-in', () => priya.getByLabel('Email').first().waitFor());
    await check('The app was told, and has ended her session', () => heard.length === 1 && heard[0] === member.id && ![...sessions.values()].some((one) => one.person === member.id));
    await sleep(LONG / 2);
    await step(priya, 'The app has forgotten her too: at its own address nobody is signed in');
    await priya.goto(`${EMAIL}/`);
    await check('Nobody is signed in, and no mail shows', async () => { await seen(priya, 'Nobody is signed in'); return !(await priya.getByText('Lamps for the fair').filter({ visible: true }).count()); });
    await sleep(LONG);
  });

  // 2. The app inside Deft, and the page when it does not answer.
  const before = [];
  for (const screen of SCREENS) {
    const page = await open('member', screen);
    await theApp(page);
    await check('The app has the look of Deft', async () => await looks(page) === (screen.theme ?? 'light'));
    await mail(page, 'Lamps for the fair').click();
    await inside(page).getByText('We can bring the twelve lamps').waitFor();
    await photo(page, 'The app inside Deft (a stand-in for Email)');
    before.push(page);
  }
  await stop(app);
  for (const page of before) await page.goto('/apps/at/email');
  for (const page of before) {
    await check('Deft says that nothing answers, and where', () => page.getByRole('heading', { name: 'Nothing answers at email.fernhill.example. Either it is not running, or it belongs to another Deft.' }).waitFor());
    await photo(page, 'The page when the app does not answer');
  }
  await listen(app, APP_PORT);
  await before[0].getByRole('button', { name: 'Try again', exact: true }).click();
  await check('It runs again: Try again opens it', () => mail(before[0], 'Lamps for the fair').waitFor());

  const guest = await open('guest');
  await guest.goto('/apps/at/email');
  await check('A guest has no such app in the menu and no way to it', async () => {
    await guest.getByRole('heading', { name: 'This app is not here' }).waitFor();
    return await row(guest).count() === 0 && !(await guest.content()).includes('email.fernhill.example');
  });
  await check('The server tells a guest nothing of it either', () => api('guest', 'GET', '/api/address-apps').then(() => false, (error) => error.status === 403));
  await photo(guest, 'A guest sees nothing of the app');

  // 3. Writing for connected apps.
  const card = (page) => page.getByRole('switch', { name: 'Defty can write for connected apps' });
  const writing = async (page) => { await page.goto('/settings/ai'); await page.getByRole('tab', { name: 'Web search' }).or(page.getByRole('button', { name: 'Web search' })).first().click(); await card(page).waitFor(); };
  const isOn = async () => (await api('owner', 'GET', '/api/connected-writing')).enabled;
  const OFF = 'Writing for connected apps is off in this workspace. An owner or admin can turn it on in Settings > AI configuration.';
  const connect = async (page) => { await page.goto(`${EMAIL}/connect`); await page.getByRole('heading', { name: 'Connect Deft to Email?' }).waitFor(); };
  const allow = (page) => page.getByRole('button', { name: 'Allow access', exact: true });
  const cardAndPage = async (on) => {
    for (const screen of SCREENS) {
      const nadia = await open('owner', screen);
      await writing(nadia);
      await check(`The switch is ${on ? 'on' : 'off'}`, async () => await card(nadia).getAttribute('aria-checked') === String(on));
      await show(card(nadia));
      await photo(nadia, `Writing for connected apps, ${on ? 'on' : 'off'}`);
      const priya = await open('member', screen);
      await connect(priya);
      if (on) await check('Deft asks for this one permission', () => seen(priya, 'Ask Defty to write something from a text that it sends along'));
      else await check('Deft says that it is off, and there is nothing to allow', async () => { await seen(priya, OFF); return await allow(priya).count() === 0; });
      await photo(priya, `Priya connects the app while it is ${on ? 'on' : 'off'}`, { whole: true });
    }
  };
  await cardAndPage(false);

  await video('Nadia lets connected apps ask Defty, and Priya uses it', ['owner', 'member'], async (nadia, priya) => {
    await nadia.goto('/settings/ai');
    await seen(nadia, 'Provider keys');
    await theApp(priya);
    await priya.goto(await place(priya).getByRole('link', { name: /^Open in its own window/ }).first().getAttribute('href'));
    await priya.getByRole('button', { name: /Lamps for the fair/ }).click();
    const draft = priya.getByRole('button', { name: 'Let Defty draft an answer', exact: true });
    await step(nadia, 'Nadia, on the left, opens Web search under AI configuration. Below it: Writing for connected apps');
    await nadia.getByRole('tab', { name: 'Web search' }).or(nadia.getByRole('button', { name: 'Web search' })).first().click();
    await show(card(nadia));
    await check('It is off', async () => await card(nadia).getAttribute('aria-checked') === 'false' && !(await isOn()));
    await sleep(LONG / 2);
    await step(priya, 'Priya, on the right, has Email (a stand-in) in its own window. She asks for a draft by Defty');
    await draft.click();
    await check('Deft tells her that it is off here', () => seen(priya, OFF));
    await sleep(LONG / 2);
    await step(nadia, 'Nadia turns it on');
    await card(nadia).click();
    await nadia.mouse.move(900, 330, { steps: 12 });
    await check('It is on', async () => { await seen(nadia, 'Connected apps can ask Defty to write.'); return isOn(); });
    await sleep(LONG / 2);
    await step(priya, 'Priya goes back and asks again. Now Deft asks her whether the app may');
    await priya.getByRole('button', { name: 'Cancel', exact: true }).click();
    await draft.click();
    await check('One permission: to ask Defty', () => seen(priya, 'ask:defty'));
    await sleep(LONG / 2);
    await step(priya, 'She allows it');
    await show(allow(priya));
    await allow(priya).click();
    await check('Back in the app, which names the AI provider before she asks', () => seen(priya, /^Defty can write for you now\. The mail goes to Anthropic/));
    await sleep(LONG / 2);
    await step(priya, 'Defty drafts an answer from this one mail. Nothing is sent');
    await draft.click();
    await check('The draft is in the field', () => expect(priya.getByLabel('Your answer')).toHaveValue(ANSWER));
    await check('The AI provider got the mail and the wish, and nothing out of the workspace', () => {
      const question = questions.filter((one) => one.includes(WISH));
      return question.length === 1 && question[0].includes('twelve lamps') && !/Print the posters|Fernhill Studio|The hall is booked|fernhill\.example/.test(question[0]);
    });
    await sleep(LONG);
    await step(nadia, 'Nadia looks again. Deft counts the questions and what they took');
    await writing(nadia);
    await show(card(nadia));
    await check('One question is counted', () => seen(nadia, '1 question in the last 30 days, 440 tokens.'));
    await sleep(LONG);
  });
  await cardAndPage(true);
  await Promise.all([stop(app), stop(ai)]);
}

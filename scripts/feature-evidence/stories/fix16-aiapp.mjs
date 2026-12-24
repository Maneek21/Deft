import { createHash, randomBytes } from 'node:crypto';
import { API } from '../lib.mjs';

export const title = 'Connect an AI app and book a time with it';
export const hosted = false;

const ZONE = 'Asia/Kolkata';
const CALLBACK = 'https://helper.example/callback';
const APP = 'Desk Helper';
const SCOPES = ['read:workspace', 'read:calendar', 'read:tasks', 'write:tasks', 'write:messages', 'write:calendar'];

const text = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
/** A stand-in for the AI app: what the person asks, and what the tool in Deft answered. */
const appPage = (lines, link) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${APP}</title>
  <style>body{margin:0;font:18px/1.5 system-ui,'Liberation Sans',sans-serif;background:#eef2f7;color:#111827}header{padding:16px 24px;background:#fff;border-bottom:1px solid #cbd5e1;font-weight:600}small{color:#475569;font-weight:400}main{max-width:760px;margin:24px auto;padding:0 16px}p{padding:14px 18px;background:#fff;border:1px solid #cbd5e1;border-radius:10px;overflow-wrap:anywhere}b{display:block;font-size:14px;color:#475569}a{display:inline-block;padding:12px 20px;border-radius:8px;background:#111827;color:#fff;text-decoration:none}</style>
  <header>${APP}<br><small>Stand-in for an AI app</small></header>
  <main>${lines.map(([who, said]) => `<p><b>${text(who)}</b>${text(said)}</p>`).join('')}${link ? `<a href="${text(link[1])}">${text(link[0])}</a>` : ''}</main></html>`;

/** The AI app's side: it registers, asks for access, takes the code and calls a tool, over HTTP as any app does. */
async function aiApp() {
  const post = async (path, body, token) => {
    const response = await fetch(`${API}${path}`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const json = await response.json();
    if (!response.ok) throw new Error(`${path} answered ${response.status} ${json.error ?? ''}`);
    return json;
  };
  const { client_id } = await post('/oauth/register', { client_name: APP, redirect_uris: [CALLBACK], scope: SCOPES.join(' ') });
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CALLBACK, scope: SCOPES.join(' '),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  let token;
  return {
    address: `/oauth/authorize?${query}`,
    async take(code) {
      token = (await post('/oauth/token', { grant_type: 'authorization_code', client_id, code, redirect_uri: CALLBACK, code_verifier: verifier })).access_token;
    },
    async tool(name, args) {
      const answer = await post('/api/mcp/v1', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);
      if (!answer.result || answer.result.isError) throw new Error(JSON.stringify(answer).slice(0, 300));
      return JSON.parse(answer.result.content[0].text);
    },
  };
}

export async function setup({ api, db, company }) {
  await api('member', 'PATCH', '/api/auth/me', { timezone: ZONE });
  await api('member2', 'PATCH', '/api/auth/me', { timezone: ZONE });
  // Tomas belongs to a second workspace too.
  await db(`INSERT INTO org_members (id, org_id, user_id, role) SELECT gen_random_uuid()::text, id, $1, 'member' FROM orgs WHERE slug = 'northgate-press'`, [company.people.member2.id]);
}

export async function run({ open, photo, video, step, check, seen, web }) {
  await video('An AI app is connected and books ten o\'clock', ['member'], async (priya) => {
    const app = await aiApp();
    let code = null;
    await priya.route('https://helper.example/**', (route) => {
      code = new URL(route.request().url()).searchParams.get('code');
      return route.fulfill({ contentType: 'text/html', body: appPage([[APP, 'You are connected. What can I do?']]) });
    });
    const show = (lines, link) => priya.setContent(appPage(lines, link));
    await priya.goto(app.address);
    await seen(priya, 'Signed in as Priya Anand');

    await step(priya, `${APP} asks for access. The page names the workspace and Priya`);
    await check('Fernhill Studio is named at the top', () => seen(priya, 'Fernhill Studio'));

    await step(priya, 'What can change something has its own heading and count');
    const changes = priya.getByRole('group', { name: 'Can change: 3', exact: true });
    await changes.scrollIntoViewIfNeeded();
    await check('Three permissions can change something, and they are ticked as asked', async () => {
      await changes.waitFor();
      return await changes.getByRole('checkbox', { checked: true }).count() === 3;
    });

    await step(priya, 'What only reads stands apart');
    const reads = priya.getByRole('group', { name: 'Can only read: 3', exact: true });
    await reads.scrollIntoViewIfNeeded();
    await check('Three permissions only read', async () => await reads.getByRole('checkbox', { checked: true }).count() === 3);

    await step(priya, 'Beside the button the workspace is named once more. Priya allows it');
    const allow = priya.getByRole('button', { name: 'Allow access' });
    await allow.scrollIntoViewIfNeeded();
    await check('The line above the button names app, workspace and person', () => seen(priya, `This connects ${APP} to Fernhill Studio as Priya Anand.`));
    await allow.click();
    await check('The app is connected', async () => { await seen(priya, 'You are connected'); await app.take(code); });

    await step(priya, 'Priya asks for a meeting today at ten. The app sends 10:00 without a zone');
    const context = await app.tool('platform_context', {});
    const made = await app.tool('calendar_event_create', { title: 'Poster review', start: `${context.date}T10:00`, end: `${context.date}T11:00` });
    await show([['Priya', 'Book a poster review today from 10 to 11.'], [`Deft answers ${APP}`, made.when.text], ['Deft adds', made.invitations]]);
    await check('Deft told the app the time zone of Priya', () => context.time_zone === ZONE);
    await check('The answer repeats ten o\'clock in India', () => /, 10:00 to 11:00 \(Asia\/Kolkata\)$/.test(made.when.text));

    await step(priya, 'She has the app change only the title. The time stays');
    const renamed = await app.tool('calendar_event_update', { event_id: made.event.id, title: 'Poster review with the printer' });
    await show([['Priya', 'Call it "Poster review with the printer".'], [`Deft answers ${APP}`, renamed.when.text]]);
    await check('The event has not moved', () => renamed.when.text === made.when.text && renamed.event.timestamp === made.event.timestamp);

    await step(priya, 'Priya opens her calendar in Deft');
    await priya.goto(`${web}/calendar?view=day&date=${context.date}`);
    await seen(priya, 'Poster review');
    await priya.getByText('Poster review').filter({ visible: true }).first().click();
    await check('The event is from 10:00 to 11:00', () => seen(priya, /10:00\s?AM\s?–\s?11:00\s?AM/));
  });

  const page = await open('member');
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
  await page.goto(`/calendar?view=day&date=${day}`);
  await seen(page, 'Poster review');
  await page.getByText('Poster review').filter({ visible: true }).first().click();
  await check('Ten o\'clock said to the app is ten o\'clock in the calendar', () => seen(page, /10:00\s?AM\s?–\s?11:00\s?AM/));
  await photo(page, 'The event at the time that was said');

  for (const [person, screen, name] of [
    ['member', {}, 'The workspace, the person and the permissions'],
    ['member', { theme: 'dark' }, 'The workspace, the person and the permissions'],
    ['member2', { phone: true }, 'Someone with two workspaces'],
  ]) {
    const consent = await open(person, screen);
    await consent.goto((await aiApp()).address);
    await seen(consent, 'Fernhill Studio');
    await check(`The permissions that can change something are counted, ${name}`, () => consent.getByRole('group', { name: 'Can change: 3', exact: true }).waitFor());
    const several = await consent.getByText('You belong to more than one workspace.', { exact: false }).count();
    await check(`Only someone with two workspaces reads how to choose another, ${name}`, () => several === (person === 'member2' ? 1 : 0));
    await photo(consent, name, { whole: !screen.phone });
  }
}

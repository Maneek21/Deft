// What the UI tests of both apps talk to. Test use only: it listens on this machine and holds made-up data.
//
//   4010  one address for Deft, as a reverse proxy gives it: the web app, /api, /socket.io and /health,
//         plus /__test/* and a small script in each page that tells a test what the page sees
//   4020  another site
//   443   the real push relay with https in front of it (push.mjs), and stand-ins for Apple and Google behind it
//   4443  a server whose certificate no phone trusts
//
// The web app itself turns notifications on and off, and the Deft server itself sends them. What the relay then gives
// to Apple goes to `simctl push`, and what it gives to Google goes into a broadcast only adb may send, unchanged.
import { createServer, request as httpRequest } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startPush } from './push.mjs';

const webpush = createRequire(new URL('../../apps/api/package.json', import.meta.url))('web-push');
const { buildSync } = createRequire(new URL('../../package.json', import.meta.url))('esbuild');

const WEB = Number(process.env.WEB_PORT || 4009);
const API = Number(process.env.API_PORT || 4011);
const FRONT = Number(process.env.FRONT_PORT || 4010);
const OTHER_SITE = Number(process.env.OTHER_SITE_PORT || 4020);
const DELIVER = process.env.DELIVER || 'none'; // ios | android | none
const PERSON = JSON.parse(process.env.TEST_PERSON);
const COLLEAGUE = JSON.parse(process.env.TEST_COLLEAGUE);
const shim = readFileSync(fileURLToPath(new URL('./page-shim.js', import.meta.url)));
// The web app's own function for printing one item, which only installed apps with documents of their own reach.
const printItem = buildSync({
  stdin: {
    contents: "import { printExperienceDocument } from './app-experience-safe-document'; window.printTestItem = printExperienceDocument;",
    resolveDir: fileURLToPath(new URL('../../apps/web/src/lib', import.meta.url)), loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'iife',
}).outputFiles[0].text;

// `subscriptions` are the ones the app had, in order; `messages` is what Apple or Google got from the relay.
const seen = { devices: [], subscriptions: [], page: null, frame: null, messages: [], deliveries: [], documents: [], visits: [], relay: [], loads: [] };
const held = []; // Messages Apple keeps until the test asks for them.
let offline = false;
let goTo = null; // where a test wants the page to go next

const json = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
};
const readBody = (request) => new Promise((resolve, reject) => {
  const parts = [];
  request.on('data', (part) => parts.push(part));
  request.on('end', () => resolve(Buffer.concat(parts).toString() || '{}'));
  request.on('error', reject);
});
const run = (command, args, input) => new Promise((resolve) => {
  const child = execFile(command, args, { timeout: 30_000 }, (error, stdout, stderr) => {
    resolve({ ok: !error, output: `${stdout}${stderr}`.trim() });
  });
  child.stdin.end(input ?? '');
});

async function deliver({ platform, body }) {
  let result = { ok: true, output: '' };
  if (DELIVER === 'ios' && platform === 'apns') {
    result = await run('xcrun', ['simctl', 'push', process.env.SIMULATOR || 'booted', 'ing.deft.app', '-'], body);
  } else if (DELIVER === 'android' && platform === 'fcm') {
    result = await run('adb', ['shell', 'am', 'broadcast', '--include-stopped-packages', '-a', 'ing.deft.app.DEBUG_PUSH',
      '-n', 'ing.deft.app/.DebugPushReceiver', ...Object.entries(body).flatMap(([name, value]) => ['--es', name, value])]);
  }
  seen.deliveries.push(result);
  return result;
}

const push = await startPush({
  host: process.env.RELAY_HOST,
  tls: process.env.TLS,
  device: (fields) => seen.devices.push(fields),
  log: (entry) => { seen.relay.push(entry); console.log('[relay]', JSON.stringify(entry)); },
  received: (message) => {
    seen.messages.push({ platform: message.platform, token: message.token });
    // The simulator does not start the app's notification extension, so there the app must be in front to read a
    // message. Deft sends none while its page is in front. So Apple is slow here: it waits until a test says so.
    if (DELIVER === 'ios') held.push(message); else void deliver(message);
  },
});

// ---- People who use Deft somewhere else

const sessions = new Map();
async function as(person, method, path, body, again = true) {
  const call = (token) => fetch(`http://127.0.0.1:${API}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body),
  });
  if (!sessions.has(person.email)) {
    const { email, password } = person;
    const answer = await fetch(`http://127.0.0.1:${API}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    sessions.set(email, (await answer.json()).accessToken);
  }
  const answer = await call(sessions.get(person.email));
  if (answer.status === 401 && again) {
    sessions.delete(person.email);
    return as(person, method, path, body, false);
  }
  if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${await answer.text()}`);
  return answer.json();
}

let rooms = null;
/** The colleague writes to the person: directly, or in the channel with a mention. */
async function say(text, mention) {
  if (!rooms) {
    const { user } = await as(PERSON, 'GET', '/api/auth/me');
    const direct = await as(COLLEAGUE, 'POST', '/api/spaces', { type: 'dm', name: `${COLLEAGUE.name}, ${PERSON.name}`, user_ids: [user.id] });
    const spaces = await as(COLLEAGUE, 'GET', '/api/spaces');
    const general = (Array.isArray(spaces) ? spaces : spaces.spaces).find((space) => space.name === 'general');
    rooms = { person: user.id, direct: direct.id, channel: general.id };
  }
  const space = mention ? rooms.channel : rooms.direct;
  const message = await as(COLLEAGUE, 'POST', `/api/messages/${space}`, { content: mention ? `<@${rooms.person}|${PERSON.name}> ${text}` : text });
  return { space, message: message.id };
}

/** What Deft itself never sends, on the same way: to the relay, with Deft's key, for a subscription this phone had. */
async function sendOddMessage({ payload, damaged }) {
  const subscription = seen.subscriptions.at(-1);
  if (!subscription) throw new Error('no subscription yet');
  webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  const { endpoint, method, headers, body } = webpush.generateRequestDetails(subscription, JSON.stringify(payload), { TTL: 60 });
  if (damaged) body[body.length - 1] ^= 1;
  const status = await new Promise((resolve, reject) => {
    httpsRequest(endpoint, { method, headers, agent: new Agent() }, (answer) => { answer.resume(); resolve(answer.statusCode); }).on('error', reject).end(body);
  });
  return { ok: status === 201, status };
}

async function testRoute(request, response, pathname) {
  if (pathname === '/__test/shim.js') {
    response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
    return response.end(shim);
  }
  if (pathname === '/__test/away') { // The server itself sends the page to another site.
    response.writeHead(302, { location: `http://localhost:${OTHER_SITE}/elsewhere` });
    return response.end();
  }
  if (pathname === '/__test/setup') return json(response, 200, { applicationServerKey: process.env.VAPID_PUBLIC_KEY });
  if (pathname === '/__test/seen') return json(response, 200, seen);
  if (pathname === '/__test/print-item.js') {
    response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
    return response.end(printItem);
  }
  if (pathname === '/__test/page') {
    seen.page = JSON.parse(await readBody(request));
    const { loaded } = seen.page; // When this page began to load, so one entry for each time.
    if (loaded && !seen.loads.includes(loaded)) seen.loads.push(loaded);
    const subscription = seen.page.push?.subscription;
    if (subscription && subscription.endpoint !== seen.subscriptions.at(-1)?.endpoint) seen.subscriptions.push(subscription);
    return json(response, 200, {});
  }
  if (pathname === '/__test/go') { goTo = JSON.parse(await readBody(request)).path; return json(response, 200, {}); }
  if (pathname === '/__test/next') { const path = goTo; goTo = null; return json(response, 200, { path }); }
  if (pathname === '/__test/frame') { seen.frame = JSON.parse(await readBody(request)); return json(response, 200, {}); }
  if (pathname === '/__test/offline') { offline = JSON.parse(await readBody(request)).offline === true; return json(response, 200, { offline }); }
  if (pathname === '/__test/dark') {
    const { dark } = JSON.parse(await readBody(request));
    return json(response, 200, await run('xcrun', ['simctl', 'ui', process.env.SIMULATOR || 'booted', 'appearance', dark ? 'dark' : 'light']));
  }
  if (pathname === '/__test/say') {
    const { text, mention } = JSON.parse(await readBody(request));
    return json(response, 200, await say(text, mention));
  }
  if (pathname === '/__test/deliver') { // Apple hands over what it kept.
    const results = [];
    while (held.length) results.push(await deliver(held.shift()));
    return json(response, 200, { ok: results.length > 0 && results.every((result) => result.ok), results });
  }
  if (pathname === '/__test/gone') { push.nextIsGone(); return json(response, 200, {}); }
  if (pathname === '/__test/account') return json(response, 200, await as(PERSON, 'GET', '/api/push/status'));
  if (pathname === '/__test/push') {
    const result = await sendOddMessage(JSON.parse(await readBody(request)));
    return json(response, result.ok ? 200 : 502, result);
  }
  return json(response, 404, {});
}

const toApi = (pathname) => pathname === '/health' || pathname.startsWith('/health/') || pathname.startsWith('/api/')
  || pathname.startsWith('/socket.io/') || pathname.startsWith('/.well-known/');

const front = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  try {
    if (pathname.startsWith('/__test/')) return await testRoute(request, response, pathname);
    if (offline) return request.socket.destroy();
    const port = toApi(pathname) ? API : WEB;
    // What the pages change on the server, with the time: the log says why Deft did or did not send something.
    if (request.method !== 'GET' && request.method !== 'HEAD') console.log(`[page] ${new Date().toISOString().slice(11, 23)} ${request.method} ${pathname} from ${request.headers.referer ?? '?'}`);
    const headers = { ...request.headers };
    delete headers['accept-encoding'];
    const upstream = httpRequest({ host: '127.0.0.1', port, path: request.url, method: request.method, headers }, (answer) => {
      const html = port === WEB && String(answer.headers['content-type'] || '').startsWith('text/html');
      if (!html) {
        response.writeHead(answer.statusCode, answer.headers);
        return answer.pipe(response);
      }
      seen.documents.push(pathname);
      const parts = [];
      answer.on('data', (part) => parts.push(part));
      answer.on('end', () => {
        const page = Buffer.concat(parts).toString().replace('<head>', '<head><script src="/__test/shim.js"></script>');
        const out = { ...answer.headers };
        delete out['content-length'];
        delete out['transfer-encoding'];
        response.writeHead(answer.statusCode, out);
        response.end(page);
      });
    });
    upstream.on('error', () => { response.writeHead(502); response.end(); });
    request.pipe(upstream);
  } catch (error) {
    console.error('[helper]', error);
    if (!response.headersSent) json(response, 500, { error: 'It failed; the log of the helper says why.' });
  }
});
front.on('upgrade', (request, socket, head) => {
  if (offline) return socket.destroy();
  const upstream = connect(toApi(request.url) ? API : WEB, '127.0.0.1', () => {
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
front.listen(FRONT);

createServer((request, response) => {
  seen.visits.push(`${request.method} ${request.url}`);
  // Another origin with a page of its own: it must open in the phone's browser and never get the bridge.
  response.writeHead(200, { 'content-type': 'text/html' });
  return response.end('<!doctype html><title>Another site</title><h1>Another site</h1>');
}).listen(OTHER_SITE);

console.log(`helper on ${FRONT}, another site on ${OTHER_SITE}, relay at https://${process.env.RELAY_HOST}, delivery: ${DELIVER}`);

// What the UI tests of both apps talk to. Test use only: it listens on this machine and holds made-up data.
//
//   4010  one address for Deft, as a reverse proxy gives it: the web app, /api, /socket.io and /health,
//         plus /__test/* and a small script in each page that does what the web app will do with window.deftApp
//   4020  a stand-in for the push relay: it answers POST /v1/devices as mobile/CONTRACT.md says
//
// POST /__test/push encrypts a message with the library the Deft server uses (web-push) and hands it to the
// phone: `simctl push` on iOS, a broadcast only adb may send on Android. No Apple or Google account is involved.
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const webpush = require('web-push');

const WEB = Number(process.env.WEB_PORT || 4009);
const API = Number(process.env.API_PORT || 4011);
const FRONT = Number(process.env.FRONT_PORT || 4010);
const RELAY = Number(process.env.RELAY_PORT || 4020);
const DELIVER = process.env.DELIVER || 'none'; // ios | android | none
const PERSON = JSON.parse(process.env.TEST_PERSON || '{}');
const shim = readFileSync(fileURLToPath(new URL('./page-shim.js', import.meta.url)));

const vapid = webpush.generateVAPIDKeys();
webpush.setVapidDetails('mailto:robin@example.org', vapid.publicKey, vapid.privateKey);

const seen = { devices: [], subscriptions: [], page: null, frame: null, deliveries: [] };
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

async function deliver(d) {
  if (DELIVER === 'ios') {
    const payload = { aps: { alert: { title: 'Deft', body: 'Open Deft to review.' }, 'mutable-content': 1, sound: 'default' }, d };
    return run('xcrun', ['simctl', 'push', process.env.SIMULATOR || 'booted', 'ing.deft.app', '-'], JSON.stringify(payload));
  }
  if (DELIVER === 'android') {
    return run('adb', ['shell', 'am', 'broadcast', '--include-stopped-packages', '-a', 'ing.deft.app.DEBUG_PUSH',
      '-n', 'ing.deft.app/.DebugPushReceiver', '--es', 'd', d]);
  }
  return { ok: true, output: d };
}

async function testRoute(request, response, pathname) {
  if (pathname === '/__test/shim.js') {
    response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
    return response.end(shim);
  }
  if (pathname === '/__test/away') { // The server itself sends the page to another site.
    response.writeHead(302, { location: `http://localhost:${RELAY}/elsewhere` });
    return response.end();
  }
  if (pathname === '/__test/setup') return json(response, 200, { person: PERSON, applicationServerKey: vapid.publicKey });
  if (pathname === '/__test/seen') return json(response, 200, seen);
  if (pathname === '/__test/page') { seen.page = JSON.parse(await readBody(request)); return json(response, 200, {}); }
  if (pathname === '/__test/go') { goTo = JSON.parse(await readBody(request)).path; return json(response, 200, {}); }
  if (pathname === '/__test/next') { const path = goTo; goTo = null; return json(response, 200, { path }); }
  if (pathname === '/__test/frame') { seen.frame = JSON.parse(await readBody(request)); return json(response, 200, {}); }
  if (pathname === '/__test/subscription') { seen.subscriptions.push(JSON.parse(await readBody(request))); return json(response, 201, {}); }
  if (pathname === '/__test/offline') { offline = JSON.parse(await readBody(request)).offline === true; return json(response, 200, { offline }); }
  if (pathname === '/__test/picture') {
    const name = String(JSON.parse(await readBody(request)).name).replace(/[^\w-]/g, '');
    return json(response, 200, await run('xcrun', ['simctl', 'io', process.env.SIMULATOR || 'booted', 'screenshot', `${process.env.PICTURES}/${name}.png`]));
  }
  if (pathname === '/__test/dark') {
    const { dark } = JSON.parse(await readBody(request));
    const set = await run('xcrun', ['simctl', 'ui', process.env.SIMULATOR || 'booted', 'appearance', dark ? 'dark' : 'light']);
    const now = await run('xcrun', ['simctl', 'ui', process.env.SIMULATOR || 'booted', 'appearance']);
    return json(response, 200, { ok: set.ok && now.output === (dark ? 'dark' : 'light'), set, now });
  }
  if (pathname === '/__test/push') {
    const { payload, subscription: index = -1, damaged = false } = JSON.parse(await readBody(request));
    const subscription = seen.subscriptions.at(index);
    if (!subscription) return json(response, 409, { error: 'no subscription yet' });
    const { body } = webpush.generateRequestDetails(subscription, JSON.stringify(payload), { contentEncoding: 'aes128gcm' });
    if (damaged) body[body.length - 1] ^= 1;
    const result = await deliver(body.toString('base64url'));
    seen.deliveries.push(result);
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
    const headers = { ...request.headers };
    delete headers['accept-encoding'];
    const upstream = httpRequest({ host: '127.0.0.1', port, path: request.url, method: request.method, headers }, (answer) => {
      const html = port === WEB && String(answer.headers['content-type'] || '').startsWith('text/html');
      if (!html) {
        response.writeHead(answer.statusCode, answer.headers);
        return answer.pipe(response);
      }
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
    if (!response.headersSent) json(response, 500, { error: String(error) });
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

createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/v1/devices') {
    const device = JSON.parse(await readBody(request));
    seen.devices.push(device);
    const valid = ['apns', 'fcm'].includes(device.platform) && device.token && device.application_server_key === vapid.publicKey;
    return valid
      ? json(response, 201, { endpoint: `http://localhost:${RELAY}/v1/push/${randomUUID()}` })
      : json(response, 400, { error: 'malformed' });
  }
  // Another origin with a page of its own: it must open in the phone's browser and never get the bridge.
  response.writeHead(200, { 'content-type': 'text/html' });
  return response.end('<!doctype html><title>Another site</title><h1>Another site</h1>');
}).listen(RELAY);

console.log(`helper on ${FRONT}, relay stand-in on ${RELAY}, delivery: ${DELIVER}`);

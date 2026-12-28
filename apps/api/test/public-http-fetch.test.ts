import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage, type RequestOptions, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import {
  PublicFetchError,
  fetchCalendarFeedText,
  fetchPublicHttpText,
  isAllowedCalendarFeedAddress,
  isPublicFetchAddress,
  postPublicHttps,
  publicFetchDeps,
} from '../src/lib/public-http-fetch.js';
import { db } from '../src/lib/db.js';
import { ICS_URL_NOT_PUBLIC, icsRoutes } from '../src/routes/ics.js';
import { DEFAULT_WORKSPACE_LIMITS, _setWorkspaceLimitsForTest, takeOutgoingRequest } from '../src/lib/workspace-limits.js';

const PUBLIC_A = '93.184.216.34';
const PUBLIC_DOWN = '93.184.216.35';
const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Team\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTART:20991201T100000Z\r\nSUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
const BIG = 6 * 1024 * 1024;

let server: Server;
let serverPort = 0;
/** Nothing answers here, and the system never gives a port this low to another server of the test. */
const closedPort = 1;
let dns: Record<string, Array<Array<{ address: string; family: number }> | 'hang'>> = {};
let lookups: string[] = [];
let requests: Array<{ protocol: string } & RequestOptions> = [];
let bigClosedEarly: Promise<boolean> = Promise.resolve(false);
const realDeps = { ...publicFetchDeps };

function route(req: IncomingMessage, res: ServerResponse): void {
  const path = req.url ?? '/';
  const hop = /^\/hop\/(\d+)$/.exec(path);
  if (hop) {
    const n = Number(hop[1]);
    if (n === 0) return void res.end(ICS);
    res.writeHead(302, { location: `/hop/${n - 1}` });
    return void res.end();
  }
  const redirectTo: Record<string, string> = {
    '/to-private': 'http://internal.test/feed',
    '/to-webcal': 'webcal://pub.test/feed',
    '/to-file': 'file:///etc/passwd',
    '/to-port': 'http://pub.test:8080/feed',
    '/to-http': 'http://pub.test/feed',
    '/to-rebind': 'http://rebind.test/feed',
    '/to-userinfo': 'http://user:pw@pub.test/feed',
    '/to-relative-host': '//internal.test/feed',
  };
  if (redirectTo[path]) {
    res.writeHead(301, { location: redirectTo[path] });
    return void res.end();
  }
  const status = /^\/status\/(30[378])$/.exec(path);
  if (status) {
    res.writeHead(Number(status[1]), { location: '//pub.test/feed' });
    return void res.end();
  }
  switch (path) {
    case '/feed?key=a%0D%0Ab':
      res.setHeader('x-path', path);
      return void res.end(ICS);
    case '/feed': return void res.end(ICS);
    case '/gzip-then-more': {
      // More after the end of the gzip data, but under the cap: past the cap the answer would depend on whether the
      // decoder ends before the rest arrives. The body itself ends only after the fetch's own deadline.
      bigClosedEarly = new Promise((resolve) => res.once('close', () => resolve(!res.writableFinished)));
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.write(gzipSync(Buffer.from(ICS)));
      res.write(Buffer.alloc(BIG / 2));
      const end = setTimeout(() => res.end(), 2 * opts.timeoutMs);
      return void res.once('close', () => clearTimeout(end));
    }
    case '/big': {
      bigClosedEarly = new Promise((resolve) => res.once('close', () => resolve(!res.writableFinished)));
      const chunk = Buffer.alloc(64 * 1024);
      let sent = 0;
      const pump = (): void => {
        while (sent < 64 * BIG) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      return pump();
    }
    case '/big-length':
      res.writeHead(200, { 'content-length': String(BIG) });
      return void res.write('BEGIN:VCALENDAR\r\n');
    case '/slow':
      res.writeHead(200);
      return void res.write('BEGIN:VCALENDAR\r\n');
    case '/gzip-bomb':
      res.writeHead(200, { 'content-encoding': 'gzip' });
      return void res.end(gzipSync(Buffer.alloc(BIG, 0x20)));
    case '/gzip-ok':
      res.writeHead(200, { 'content-encoding': 'gzip' });
      return void res.end(gzipSync(Buffer.from(ICS)));
    case '/no-location':
      res.writeHead(302);
      return void res.end();
    case '/bad-gzip':
      res.writeHead(200, { 'content-encoding': 'gzip' });
      return void res.end('not gzip at all');
    case '/truncated':
      res.writeHead(200, { 'content-length': '1000' });
      res.write('BEGIN:VCALENDAR');
      return void setTimeout(() => res.destroy(), 20);
    case '/double-gzip':
      res.writeHead(200, { 'content-encoding': 'gzip, gzip' });
      return void res.end(gzipSync(gzipSync(Buffer.from(ICS))));
    default:
      res.writeHead(404);
      return void res.end();
  }
}

before(async () => {
  server = createServer(route);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  serverPort = (server.address() as AddressInfo).port;
});

after(async () => {
  Object.assign(publicFetchDeps, realDeps);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  lookups = [];
  requests = [];
  dns = {
    'pub.test': [[{ address: PUBLIC_A, family: 4 }]],
    'down.test': [[{ address: PUBLIC_DOWN, family: 4 }]],
    'internal.test': [[{ address: '10.0.0.5', family: 4 }]],
    'mixed.test': [[{ address: PUBLIC_A, family: 4 }, { address: '10.0.0.5', family: 4 }]],
    'mixed6.test': [[{ address: '2606:4700::1', family: 6 }, { address: 'fd00::1', family: 6 }]],
    'empty.test': [[]],
    'hang.test': ['hang'],
    'rebind.test': [[{ address: PUBLIC_A, family: 4 }], [{ address: '127.0.0.1', family: 4 }]],
    'multi.test': [[{ address: PUBLIC_DOWN, family: 4 }, { address: PUBLIC_A, family: 4 }]],
  };
  publicFetchDeps.lookup = async (hostname: string) => {
    lookups.push(hostname);
    const answers = dns[hostname];
    if (!answers?.length) throw new Error('ENOTFOUND');
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next === 'hang') return new Promise(() => {});
    return next;
  };
  publicFetchDeps.request = (protocol, options) => {
    requests.push({ protocol, ...options });
    const port = options.hostname === PUBLIC_DOWN ? closedPort : serverPort;
    return httpRequest({ ...options, hostname: '127.0.0.1', family: 4, port });
  };
});

async function refused(promise: Promise<unknown>, kind = 'unreachable'): Promise<void> {
  await assert.rejects(promise, (err: unknown) => err instanceof PublicFetchError && err.kind === kind);
}

const opts = { maxBytes: 5 * 1024 * 1024, timeoutMs: 2_000, accept: 'text/calendar', userAgent: 'test' };
const fetchText = (url: string, overrides: Partial<typeof opts> = {}) => fetchPublicHttpText(url, { ...opts, ...overrides });

const NON_PUBLIC = [
  '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '169.254.170.2',
  '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255', '240.0.0.1', '192.0.2.1',
  '198.18.0.1', '168.63.129.16', '192.80.8.124', '::', '::1', 'fc00::1', 'fd00:ec2::254', 'fe80::1',
  'ff02::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:168.63.129.16', '::a00:1', '64:ff9b::a00:1',
  '2001:db8::1', '2001::1', '2001:100::1', '2002:a00:1::1', '3fff::1', '5f00::1', 'not-an-ip',
];

test('only positively public unicast addresses are accepted', () => {
  for (const address of NON_PUBLIC) assert.equal(isPublicFetchAddress(address), false, address);
  for (const address of [PUBLIC_A, '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1', '2a00:1450::1']) {
    assert.equal(isPublicFetchAddress(address), true, address);
  }
});

test('hostnames resolving to non-public addresses are refused before connecting', async () => {
  for (const address of NON_PUBLIC.filter((a) => a !== 'not-an-ip')) {
    dns['h.test'] = [[{ address, family: address.includes(':') ? 6 : 4 }]];
    await refused(fetchText('https://h.test/feed'));
  }
  assert.equal(requests.length, 0);
});

test('IP literals in every encoding are refused before connecting', async () => {
  const literals = [
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://127.1/',
    'http://%31%32%37.0.0.1/', 'http://169.254.169.254./', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/', 'http://[0:0:0:0:0:ffff:10.0.0.1]/', 'https://[fe80::1]/', 'http://0/',
  ];
  for (const url of literals) await refused(fetchText(url));
  assert.equal(requests.length, 0);
  assert.equal(lookups.length, 0);
});

test('schemes, userinfo and ports outside the rule are refused', async () => {
  const urls = [
    'ftp://pub.test/feed', 'file:///etc/passwd', 'gopher://pub.test/', 'http://user:pw@pub.test/feed',
    'http://:pw@pub.test/feed', 'http://pub.test:8080/feed', 'http://pub.test:0/feed', 'https://pub.test:8443/feed',
    'not a url',
  ];
  for (const url of urls) await refused(fetchText(url));
  assert.equal(requests.length, 0);
});

test('a hostname with any non-public or no answer is refused', async () => {
  await refused(fetchText('http://mixed.test/feed'));
  await refused(fetchText('http://mixed6.test/feed'));
  await refused(fetchText('http://empty.test/feed'));
  await refused(fetchText('http://nxdomain.test/feed'));
  assert.equal(requests.length, 0);
});

test('the connection is pinned to the validated address with the original Host and server name', async () => {
  const text = await fetchText('https://rebind.test/feed');
  assert.equal(text.text, ICS);
  assert.deepEqual(lookups, ['rebind.test']);
  assert.equal(requests.length, 1);
  const sent = requests[0]!;
  assert.equal(sent.protocol, 'https:');
  assert.equal(sent.hostname, PUBLIC_A);
  assert.equal(sent.servername, 'rebind.test');
  assert.equal(sent.port, 443);
  assert.equal(sent.path, '/feed');
  assert.equal(sent.agent, false);
  const headers = sent.headers as Record<string, string>;
  assert.equal(headers.host, 'rebind.test');
  assert.equal(headers['accept-encoding'], 'identity');
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.authorization, undefined);
});

test('validated addresses are tried in order without another lookup', async () => {
  assert.equal((await fetchText('https://multi.test/feed')).text, ICS);
  assert.deepEqual(lookups, ['multi.test']);
  assert.deepEqual(requests.map((r) => r.hostname), [PUBLIC_DOWN, PUBLIC_A]);
});

test('path and query are sent unchanged and the fragment is dropped', async () => {
  await fetchText('http://pub.test/feed?key=a%0D%0Ab#frag');
  assert.equal(requests[0]!.path, '/feed?key=a%0D%0Ab');
});

test('redirects re-check every hop and are bounded to three', async () => {
  assert.equal((await fetchText('http://pub.test/hop/3')).text, ICS);
  assert.equal(requests.length, 4);
  requests = [];
  await refused(fetchText('http://pub.test/hop/4'));
  assert.equal(requests.length, 4);
  for (const path of ['/to-private', '/to-webcal', '/to-file', '/to-port']) {
    await refused(fetchText(`http://pub.test${path}`));
  }
  await refused(fetchText('https://pub.test/to-http'));
  assert.equal((await fetchText('http://pub.test/to-http')).text, ICS);
  for (const path of ['/status/303', '/status/307', '/status/308']) {
    assert.equal((await fetchText(`http://pub.test${path}`)).text, ICS);
  }
  for (const path of ['/no-location', '/to-userinfo', '/to-relative-host']) {
    await refused(fetchText(`http://pub.test${path}`));
  }
  requests = [];
  await refused(fetchText('http://rebind.test/to-rebind'));
  assert.deepEqual(requests.map((r) => r.hostname), [PUBLIC_A]);
  dns['rebind.test'] = [[{ address: '127.0.0.1', family: 4 }]];
  requests = [];
  await refused(fetchText('http://pub.test/to-rebind'));
  assert.equal(requests.length, 1);
});

test('bodies over the cap are aborted while streaming', async () => {
  await refused(fetchText('http://pub.test/big'), 'too_large');
  assert.equal(await bigClosedEarly, true);
  await refused(fetchText('http://pub.test/big-length'), 'too_large');
  await refused(fetchText('http://pub.test/gzip-bomb'), 'too_large');
  await refused(fetchText('http://pub.test/double-gzip'), 'bad_encoding');
  await refused(fetchText('http://pub.test/bad-gzip'), 'bad_encoding');
  await refused(fetchText('http://pub.test/truncated'));
  assert.equal((await fetchText('http://pub.test/gzip-then-more')).text, ICS);
  assert.equal(await bigClosedEarly, true);
  assert.equal((await fetchText('http://pub.test/gzip-ok')).text, ICS);
  const exact = Buffer.byteLength(ICS);
  assert.equal((await fetchText('http://pub.test/feed', { maxBytes: exact })).text, ICS);
  await refused(fetchText('http://pub.test/feed', { maxBytes: exact - 1 }), 'too_large');
});

test('one deadline bounds DNS, connection and a slow body', async () => {
  const started = Date.now();
  await refused(fetchText('http://pub.test/slow', { timeoutMs: 300 }), 'timeout');
  await refused(fetchText('http://hang.test/feed', { timeoutMs: 300 }), 'timeout');
  assert.ok(Date.now() - started < 2_000);
  assert.equal(requests.length, 1);
});

test('public https and webcal feeds still fetch', async () => {
  assert.equal(await fetchCalendarFeedText('https://pub.test/feed'), ICS);
  assert.equal(await fetchCalendarFeedText('  WEBCAL://pub.test/feed'), ICS);
  assert.equal(requests[1]!.protocol, 'https:');
  await refused(fetchCalendarFeedText('webcal://internal.test/feed'));
});

test('feed preview answers a refused address exactly like a connection failure', async () => {
  const app = new Hono();
  app.route('/api/ics', icsRoutes);
  const preview = async (ics_url: string) => {
    const res = await app.request('/api/ics/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ics_url }),
    });
    return { status: res.status, body: await res.json() };
  };
  const refusedAddress = await preview('https://internal.test/feed');
  const connectFailure = await preview('https://down.test/feed');
  assert.equal(refusedAddress.status, 502);
  assert.deepEqual(refusedAddress, connectFailure);
  assert.deepEqual(await preview('http://169.254.169.254/latest/meta-data/'), connectFailure);
  const ok = await preview('webcal://pub.test/feed');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.calendar_name, 'Team');
});

// Saving a feed (SFX1 item 2): an address no fetch could use is refused with
// 400 before anything is stored or fetched; the fetch rule still applies at use.
test('saving a feed refuses an inward or unusable address before storing it', async (t) => {
  const inserted: unknown[] = [];
  const realInsert = db.insert;
  // Stops the handler at the first write, so no database is needed.
  (db as any).insert = (table: unknown) => {
    inserted.push(table);
    throw new Error('stop at the insert');
  };
  t.after(() => { (db as any).insert = realInsert; });
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: 'user-1', org_id: 'org-1' } as never);
    await next();
  });
  app.route('/api/ics', icsRoutes);
  const save = async (ics_url: string) => {
    const res = await app.request('/api/ics/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ics_url }),
    });
    return { status: res.status, body: await res.json() as { error: string; code: string } };
  };

  const inward = [
    'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://2130706433/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://172.16.0.1/',
    'https://internal.test/feed', 'webcal://internal.test/feed', 'https://mixed.test/feed', 'https://mixed6.test/feed',
    'http://127.0.0.1:5432/', 'https://pub.test:8443/feed', 'http://user:pw@pub.test/feed',
    'https://nxdomain.test/feed', 'https://empty.test/feed', 'https://hang.test/feed',
  ];
  let first: { status: number; body: { error: string; code: string } } | null = null;
  for (const url of inward) {
    const res = await save(url);
    assert.equal(res.status, 400, url);
    assert.equal(res.body.code, ICS_URL_NOT_PUBLIC, url);
    assert.deepEqual(Object.keys(res.body).sort(), ['code', 'error'], url);
    // One answer for every refusal: a missing name looks like an inward one.
    first ??= res;
    assert.deepEqual(res, first, url);
  }
  assert.equal(inserted.length, 0, 'nothing is stored');
  assert.equal(requests.length, 0, 'nothing is fetched');

  // A public address passes the check, is read once and reaches the insert.
  for (const [n, url] of ['https://pub.test/feed', 'webcal://pub.test/feed'].entries()) {
    await save(url);
    assert.deepEqual([inserted.length, requests.length], [n + 1, n + 1], url);
  }
  // One that cannot be read is not stored.
  assert.deepEqual(await save(' http://down.test/feed '), { status: 400, body: { error: 'Could not reach the feed URL.', code: 'ICS_FEED_UNREADABLE' } });
  assert.equal(inserted.length, 2);

  // The fetch rule itself is unchanged: a public feed still fetches, an inward one is refused.
  assert.equal(await fetchCalendarFeedText('webcal://pub.test/feed'), ICS);
  await refused(fetchCalendarFeedText('https://internal.test/feed'));
});

test('the save check answers without fetching anything', async () => {
  assert.equal(await isAllowedCalendarFeedAddress('https://pub.test/feed'), true);
  assert.equal(await isAllowedCalendarFeedAddress('https://internal.test/feed'), false);
  assert.equal(await isAllowedCalendarFeedAddress('ftp://pub.test/feed'), false);
  assert.equal(await isAllowedCalendarFeedAddress('not a url'), false);
  assert.equal(requests.length, 0);
});

test('saving a feed on a hosted workspace at its outside-request limit is refused before the name is looked up', async (t) => {
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, outgoingPerMinute: 1, outgoingPerHour: 10 }, () => {});
  t.after(() => _setWorkspaceLimitsForTest(undefined));
  takeOutgoingRequest();
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: 'user-1', org_id: 'org-1' } as never);
    await next();
  });
  app.route('/api/ics', icsRoutes);
  const res = await app.request('/api/ics/subscriptions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ics_url: 'https://pub.test/feed' }),
  });
  assert.equal(res.status, 429);
  assert.equal((await res.json() as { code: string }).code, 'WORKSPACE_OUTGOING_LIMIT');
  assert.ok(res.headers.get('retry-after'));
  assert.deepEqual(lookups, [], 'the name is not looked up');
  assert.equal(requests.length, 0);
});

test('a post tries the second address only when the first never had a secure connection', async (t) => {
  // TLS with a key both sides know, so that the test needs no certificate.
  const shared = { ciphers: 'PSK-AES256-GCM-SHA384:@SECLEVEL=0', maxVersion: 'TLSv1.2' as const };
  const psk = Buffer.from(randomUUID());
  const received: string[] = [];
  const secure = (name: string, answer: string | null) => createTlsServer({ ...shared, pskCallback: () => psk }, (socket) => {
    socket.on('error', () => undefined);
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
      if (!text.endsWith('{"n":1}')) return;
      received.push(name);
      if (answer) socket.end(answer);
      else socket.destroy();
    });
  });
  const servers = {
    'hangs up before TLS': createTcpServer((socket) => { socket.on('error', () => undefined); socket.once('data', () => socket.destroy()); }),
    'hangs up after the message': secure('first', null),
    answers: secure('second', 'HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n'),
  };
  const ports: Record<string, number> = { 'refuses the connection': closedPort };
  for (const [name, one] of Object.entries(servers)) {
    one.listen(0, '127.0.0.1');
    await once(one, 'listening');
    ports[name] = (one.address() as AddressInfo).port;
    t.after(() => new Promise((resolve) => one.close(resolve)));
  }
  let first = '';
  publicFetchDeps.request = (protocol, options) => {
    requests.push({ protocol, ...options });
    return httpsRequest({
      ...options, ...shared, pskCallback: () => ({ psk, identity: 'test' }), checkServerIdentity: () => undefined,
      hostname: '127.0.0.1', family: 4, port: ports[options.hostname === PUBLIC_DOWN ? first : 'answers'],
    });
  };
  const post = () => postPublicHttps('https://multi.test/hook', { body: '{"n":1}', headers: {}, timeoutMs: 5_000, userAgent: 'test' });
  for (first of ['refuses the connection', 'hangs up before TLS']) {
    requests.length = received.length = 0;
    assert.equal(await post(), 204, first);
    assert.deepEqual([requests.map((one) => one.hostname), received], [[PUBLIC_DOWN, PUBLIC_A], ['second']], first);
  }
  first = 'hangs up after the message';
  requests.length = received.length = 0;
  await refused(post());
  assert.deepEqual([requests.map((one) => one.hostname), received], [[PUBLIC_DOWN], ['first']], 'the message may have arrived, so it is not sent again');
});

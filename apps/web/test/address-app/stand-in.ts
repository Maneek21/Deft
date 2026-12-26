// A stand-in for an app at its own address: a page that says and hears the words of src/lib/address-app-words.ts, on a
// server with a certificate made for this run. The browser is told that every .example name is this computer.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BROWSER_ARGS = ['--no-proxy-server', '--host-resolver-rules=MAP *.example 127.0.0.1'];

let certificate: { key: Buffer; cert: Buffer } | null = null;
function madeUpCertificate() {
  if (certificate) return certificate;
  const folder = mkdtempSync(join(tmpdir(), 'deft-address-app-'));
  try {
    const [key, cert] = [join(folder, 'key.pem'), join(folder, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '2',
      '-subj', '/CN=team.example', '-addext', 'subjectAltName=DNS:team.example,DNS:*.team.example,DNS:other.example,DNS:*.other.example'], { stdio: 'pipe' });
    certificate = { key: readFileSync(key), cert: readFileSync(cert) };
    return certificate;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export type Served = { server: Server; port: number; close: () => Promise<void> };
/** An https server on this computer, for any .example name. */
export async function serve(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<Served> {
  const server = createServer(madeUpCertificate(), answer);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/**
 * How the app behaves when it is loaded. `ready`: as it should. `own`: it cannot work in this frame. `silent`: it says
 * nothing until its button is pressed. `deaf`: it does not answer when the person signs out.
 */
export type Manner = 'ready' | 'own' | 'silent' | 'deaf';

const page = (deft: string, manner: Manner) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Stand-in</title>
<body style="font:14px sans-serif;margin:16px"><h1 style="font-size:18px">Stand-in</h1>
<p id="now">Nobody</p><textarea id="words" aria-label="Words"></textarea>
<button id="open">Open the task</button> <button id="late">Say ready</button> <pre id="heard"></pre>
<script>
  const deft = ${JSON.stringify(deft)}, manner = ${JSON.stringify(manner)};
  const say = (words) => window.top.postMessage({ is: 'deft-app', v: 1, ...words }, deft);
  window.heard = [];
  // A session of its own, as an app keeps one.
  localStorage.setItem('session', localStorage.getItem('session') || 'kept');
  addEventListener('message', (event) => {
    if (event.source !== window.top || event.origin !== deft) return;
    window.heard.push(event.data);
    document.getElementById('heard').textContent = window.heard.map((one) => JSON.stringify(one)).join('\\n');
    if (event.data.say === 'now') document.getElementById('now').textContent = event.data.person + ' in ' + event.data.workspace;
    if (event.data.say === 'out') { localStorage.setItem('session', 'forgotten'); if (manner !== 'deaf') say({ say: 'gone' }); }
  });
  document.getElementById('open').onclick = () => say({ say: 'open', what: 'task', id: 'DEF-7' });
  document.getElementById('late').onclick = () => say({ say: 'ready' });
  window.say = say;
  if (window.top !== window && manner !== 'silent') say({ say: manner === 'own' ? 'own' : 'ready' });
</script>`;

/** The app, for the Deft at `deft()`. `loads` counts how often its page was asked for; `asked` holds each address. */
export async function standIn(deft: () => string) {
  const state = { manner: 'ready' as Manner, asked: [] as string[] };
  const server = await serve((request, response) => {
    if (request.url === '/' || request.url?.startsWith('/for')) state.asked.push(request.url);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `frame-ancestors ${deft()}` });
    response.end(page(deft(), state.manner));
  });
  return { ...server, state };
}

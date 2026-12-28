// Deft at a made-up https address of its own, for a story that exports `address`: what a proxy in front of a real server
// does. The browser is told that this name, and every name under it, is this machine (browser.mjs). Nothing leaves it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as ask } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const FRONT = 4012;
/** What the API answers of a Deft with one address; the pages are the web app's. */
const OF_THE_API = /^\/(api\/|\.well-known\/|oauth\/(register|token|revoke)$)/;

/** The name in an address a story may have: https, a made-up .example name, nothing else. */
export function nameOf(address) {
  const { hostname, origin } = new URL(address);
  if (origin !== address || !/^https:\/\/[a-z0-9-]+\.example$/.test(address)) throw new Error('address is https:// and one made-up name that ends in .example');
  return hostname;
}

/** `beside`: other names under the address, and the port on this machine where each one is served. */
export async function startFront(address, beside = {}) {
  const name = nameOf(address);
  const folder = mkdtempSync(path.join(tmpdir(), 'feature-evidence-'));
  const [key, cert] = ['key.pem', 'cert.pem'].map((file) => path.join(folder, file));
  let pair;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${name}`,
      '-addext', `subjectAltName=DNS:${name},DNS:*.${name}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    pair = { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(folder, { recursive: true, force: true }); }
  const server = createServer(pair, (request, response) => {
    const { host } = request.headers;
    const port = host === name ? (OF_THE_API.test(request.url.split('?')[0]) ? 4011 : 4010) : beside[`https://${host}`];
    // As a proxy answers when nothing runs behind it.
    const nothing = () => { if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' }); response.end('Bad gateway'); };
    if (!port) return void nothing();
    const passed = ask({ host: 'localhost', port, method: request.method, path: request.url, headers: { ...request.headers, 'x-forwarded-proto': 'https' } }, (answer) => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    });
    passed.once('error', nothing);
    response.once('close', () => passed.destroy());
    request.pipe(passed);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(FRONT, '127.0.0.1', resolve); });
  return () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}

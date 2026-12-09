// A stand-in for Cloudflare Realtime TURN's credentials API, for the calls relay evidence pack (#782). CI only.
//
// POST /v1/turn/keys/<STANDIN_KEY_ID>/credentials/generate-ice-servers with `Authorization: Bearer <STANDIN_TOKEN>`
// answers 201 with the CI coturn's addresses and its static user, in Cloudflare's shape. A wrong key or token
// answers 401 or 404. GET /__requests lists the requests it was sent (method, path, whether the token matched, the
// ttl asked for), never the token itself. Nothing it logs or answers holds the token.
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const need = (name) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
const port = Number(process.env.STANDIN_PORT ?? 3480);
const keyId = need('STANDIN_KEY_ID');
const token = need('STANDIN_TOKEN');
const turnHost = need('TURN_HOST');
const turnUser = need('TURN_USER');
const turnPass = need('TURN_PASS');
const logFile = process.env.STANDIN_LOG;
const requests = [];
const log = (line) => { console.log(line); if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); };

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (req.method === 'GET' && url.pathname === '/__requests') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(requests));
    return;
  }
  let body = '';
  req.on('data', (chunk) => { body += chunk; if (body.length > 10_000) req.destroy(); });
  req.on('end', () => {
    const tokenMatched = req.headers.authorization === `Bearer ${token}`;
    let ttl = null;
    try { ttl = JSON.parse(body).ttl ?? null; } catch { /* not JSON */ }
    const entry = { at: new Date().toISOString(), method: req.method, path: url.pathname, tokenMatched, ttl };
    requests.push(entry);
    let status = 404;
    let answer = { errors: [{ message: 'not found' }] };
    if (req.method === 'POST' && url.pathname === `/v1/turn/keys/${keyId}/credentials/generate-ice-servers`) {
      if (!tokenMatched) {
        status = 401;
        answer = { errors: [{ message: 'unauthorized' }] };
      } else {
        status = 201;
        answer = {
          iceServers: [
            { urls: [`stun:${turnHost}:3478`] },
            { urls: [`turn:${turnHost}:3478?transport=udp`, `turn:${turnHost}:3478?transport=tcp`], username: turnUser, credential: turnPass },
          ],
        };
      }
    }
    log(`${entry.method} ${entry.path} token ${tokenMatched ? 'matched' : 'did not match'} ttl ${ttl} -> ${status}`);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
});
server.listen(port, '127.0.0.1', () => log(`stand-in Cloudflare TURN API listening on 127.0.0.1:${port}`));

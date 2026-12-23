// The fake hosting service, as its own process beside a hosted install. The email routes are the test fixture of the
// commit under test (apps/api/test/fixtures/invite-mail-service.ts); this file adds https and a signed seat count.
// Started by install.mjs. It answers on this machine only and sends nothing anywhere.
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [app, cert, key] = process.argv.slice(2);
const fixture = (name) => import(pathToFileURL(path.join(app, 'apps/api/test/fixtures', name)).href);
const { CELL_ID, CONTROL_PLANE, FETCH_TOKEN } = await fixture('telemetry.ts');
const { inviteMailService } = await fixture('invite-mail-service.ts');
const service = inviteMailService();
// Every email asked for, oldest first. Newer commits keep the kinds other than invitations in a list of their own.
const mails = [];
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const SEATS = 25;
let version = 0;

function seatStatement() {
  const now = Math.floor(Date.now() / 1000);
  version += 1;
  const payload = JSON.stringify({ cell_id: CELL_ID, seats: SEATS, version: now * 100 + (version % 100), issued_at: now, expires_at: now + 6 * 86_400 });
  const signed = `deft-seat-v1.${Buffer.from(payload).toString('base64url')}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
}

const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const answer = (status, text) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(text); };
  try {
    if (request.method === 'GET' && request.url === `/v1/cells/${CELL_ID}/seat-statement`) {
      if (request.headers.authorization !== `Bearer ${FETCH_TOKEN}`) return answer(401, '{}');
      return answer(200, JSON.stringify({ statement: seatStatement() }));
    }
    if (request.method !== 'POST' || !request.url.startsWith('/v1/cells/mail')) return answer(404, '{}');
    const result = await service.fetch(`${CONTROL_PLANE}${request.url}`, {
      method: 'POST', redirect: 'error', body: Buffer.concat(chunks).toString('utf8'),
      headers: { 'content-type': request.headers['content-type'] ?? '', authorization: request.headers.authorization ?? '' },
    });
    const asked = [service.mails, service.personMails ?? []].flat().filter((mail) => !mails.includes(mail));
    mails.push(...asked);
    // An email that was accepted counts as sent the next time the workspace asks.
    if (result.status === 202) for (const mail of asked) service.states[mail.request_id] = 'sent';
    answer(result.status, await result.text());
  } catch {
    service.problems.push(`${request.method} ${request.url.split('?')[0]}`);
    answer(500, '{}');
  }
});

process.on('message', ({ id, ask }) => {
  process.send({ id, value: ask === 'mails' ? mails : ask === 'problems' ? service.problems : null });
});
process.on('disconnect', () => process.exit(0));
server.listen(4013, 'localhost', () => process.send({
  id: 'ready', value: { cellId: CELL_ID, fetchToken: FETCH_TOKEN, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url') },
}));

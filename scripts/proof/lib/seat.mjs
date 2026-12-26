// A stand-in for the hosted seat service, for CI only: an Ed25519 key pair, a
// signed seat statement in the deft-seat-v1 format the app checks, and a tiny
// HTTPS server that hands it out. The seat count can be changed while the run
// goes, to prove what the app does at its limit.
import { generateKeyPairSync, sign, createPrivateKey } from 'node:crypto';
import { createServer } from 'node:https';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function makeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  return { publicKeyB64url: jwk.x, privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}

// The payload keys must be exactly these, in this order, with no spaces.
export function signStatement({ privatePem, cellId, seats, version, lifetimeSeconds = 6 * 24 * 3600 }) {
  const now = Math.floor(Date.now() / 1000);
  const payload = `{"cell_id":${JSON.stringify(cellId)},"seats":${Math.trunc(seats)},"version":${Math.trunc(version)},"issued_at":${now - 60},"expires_at":${now + lifetimeSeconds}}`;
  const seg = b64url(Buffer.from(payload, 'utf8'));
  const sig = sign(null, Buffer.from(`deft-seat-v1.${seg}`, 'ascii'), createPrivateKey(privatePem));
  return `deft-seat-v1.${seg}.${b64url(sig)}`;
}

// node scripts/proof/lib/seat.mjs serve <stateFile> <port> <certPem> <keyPem>
// The state file holds { privatePem, cellId, seats, version, fetchToken }; edit it to change seats.
if (process.argv[2] === 'serve') {
  const [, , , stateFile, port, certPath, keyPath] = process.argv;
  const server = createServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, (req, res) => {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    const url = new URL(req.url, 'https://localhost');
    if (url.pathname === '/statement') {
      if (req.headers.authorization !== `Bearer ${state.fetchToken}`) { res.writeHead(401).end(); return; }
      const token = signStatement(state);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ statement: token }));
      return;
    }
    if (url.pathname === '/seats') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Manage seats</title><h1 style="font-family:system-ui">Manage seats</h1><p style="font-family:system-ui">Seat changes happen on the billing site. (Stand-in page for the proof run.)</p>');
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(Number(port), '127.0.0.1', () => console.log(`seat stand-in on ${port}`));
}

// node scripts/proof/lib/seat.mjs init <stateFile> <cellId> <seats>  -> prints the public key
if (process.argv[2] === 'init') {
  const [, , , stateFile, cellId, seats] = process.argv;
  const keys = makeKeys();
  const fetchToken = b64url(Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(24))));
  writeFileSync(stateFile, JSON.stringify({ privatePem: keys.privatePem, publicKey: keys.publicKeyB64url, cellId, seats: Number(seats), version: 1, fetchToken }, null, 2));
  console.log(JSON.stringify({ publicKey: keys.publicKeyB64url, fetchToken }));
}

// Change the seat count (and bump the version) during a run.
export function setSeats(stateFile, seats) {
  if (!existsSync(stateFile)) throw new Error('no seat state');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.seats = seats;
  state.version += 1;
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

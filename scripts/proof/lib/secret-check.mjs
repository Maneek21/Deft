// Fails the job if any secret made for this run appears in the evidence pack.
// Artifacts in a public repository can be downloaded by anyone signed in, so
// every file under <outDir> is scanned (text and binary) before upload.
// Usage: node lib/secret-check.mjs <privateDir> <outDir>
// Prints only file names and secret labels, never a secret.
import fs from 'node:fs';
import path from 'node:path';
import { PASSWORD } from '../people.mjs';

const [, , privateDir, outDir] = process.argv;
if (!privateDir || !outDir) { console.error('usage: secret-check.mjs <privateDir> <outDir>'); process.exit(2); }

const secrets = new Map(); // value -> label
const add = (label, value) => {
  if (typeof value !== 'string') return;
  const v = value.trim();
  if (v.length >= 8) secrets.set(v, label);
};

// 1. The generated settings (every value except plain switches and URLs).
const SECRET_KEYS = /SECRET|KEY|TOKEN|PASSWORD|KEYRING|SHA256/;
const envFile = path.join(privateDir, 'app.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i);
    const v = line.slice(i + 1);
    if (!SECRET_KEYS.test(k)) continue;
    add(`env ${k}`, v);
    if (k === 'DEFT_APP_RUN_KEYRINGS') {
      try {
        const ring = JSON.parse(v);
        for (const purpose of ['run_encryption', 'receipt_signing', 'fingerprint']) for (const key of Object.values(ring[purpose]?.keys ?? {})) add(`keyring ${purpose}`, key);
      } catch { /* the whole value is already listed */ }
    }
  }
}
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
add('setup token', read(path.join(privateDir, 'setup-token')));
add('tls key', read(path.join(privateDir, 'key.pem'))?.split('\n').slice(1, 2).join(''));

// 2. The seat signer.
const seat = read(path.join(privateDir, 'seat-state.json'));
if (seat) {
  const s = JSON.parse(seat);
  add('seat fetch token', s.fetchToken);
  add('seat private key', s.privatePem?.split('\n').slice(1, 2).join(''));
}

// 3. People's sessions, authenticator seeds, recovery codes, agent and MCP tokens, the shared password.
add('shared password', PASSWORD);
const state = read(path.join(privateDir, 'state.json'));
if (state) {
  const st = JSON.parse(state);
  for (const [who, s] of Object.entries(st.sessions ?? {})) {
    add(`${who} access token`, s.access);
    add(`${who} refresh token`, s.refresh);
    add(`${who} authenticator seed`, s.otp?.secret);
    for (const code of s.recoveryCodes ?? []) add(`${who} recovery code`, code);
  }
  for (const [name, a] of Object.entries(st.ids?.agents ?? {})) add(`agent ${name} token`, a?.token);
  for (const [k, v] of Object.entries(st.ids ?? {})) if (k.startsWith('mcp_')) add(`${k} token`, v?.token);
}

// The camera's own sign-ins (look pictures).
const camera = read(path.join(privateDir, 'look-tokens.json'));
if (camera) for (const [who, t] of Object.entries(JSON.parse(camera))) { add(`${who} camera access token`, t.access); add(`${who} camera refresh token`, t.refresh); }

// 4. The model provider key, when the run had one (passed in the environment, never written to disk).
const modelKey = (process.env.PROOF_MODEL_KEY || '').trim();
if (modelKey) {
  add('model key', modelKey);
  // A cut-off copy counts too: the key's first 20 and last 16 characters.
  if (modelKey.length >= 32) { add('model key (start)', modelKey.slice(0, 20)); add('model key (end)', modelKey.slice(-16)); }
}

// A JWT can appear in parts: also look for each one's signature part.
for (const [v, label] of [...secrets]) {
  const parts = v.split('.');
  if (parts.length === 3 && parts[2].length >= 16) secrets.set(parts[2], `${label} (signature)`);
}

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const hits = [];
for (const file of walk(outDir)) {
  const body = fs.readFileSync(file).toString('latin1');
  for (const [value, label] of secrets) if (body.includes(value)) hits.push(`${path.relative(outDir, file)}: ${label}`);
}

console.log(`secret check: ${secrets.size} secret values against ${walk(outDir).length} files`);
if (hits.length) {
  console.error(`secret check FAILED: ${hits.length} match(es); nothing will be uploaded`);
  for (const h of hits.slice(0, 50)) console.error(`  ${h}`);
  process.exit(1);
}
console.log('secret check: clean');

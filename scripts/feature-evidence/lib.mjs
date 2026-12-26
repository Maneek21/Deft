// Shared pieces: addresses, waiting, a small API client, two-step codes, and keeping links and keys out of the log.
import { createHmac } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
const ownAddress = () => Object.values(networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
/** Where the app is opened: localhost, or with FEATURE_EVIDENCE_HOST=own this machine's own address, a plain http page. */
export const HOST = process.env.FEATURE_EVIDENCE_HOST === 'own' ? ownAddress() : 'localhost';
if (!HOST) throw new Error('This machine has no address of its own');
export const WEB = `http://${HOST}:4010`;
export const API = `http://${HOST}:4011`;
export const HOSTING = 'https://localhost:4013';
/** The browser engine the stories run in: chromium, firefox or webkit. */
export const ENGINE = process.env.FEATURE_EVIDENCE_ENGINE || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(ENGINE)) throw new Error(`Not a browser engine: ${ENGINE}`);
/** The folder of a story's results. Another engine has its own, so the results of one story can lie side by side. */
export const folderOf = (name, engine = ENGINE) => (engine === 'chromium' ? name : `${name}-${engine}`);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
export const storyNames = () => readdirSync(path.join(HERE, 'stories'))
  .filter((file) => /^[a-z0-9][a-z0-9-]*\.mjs$/.test(file)).map((file) => file.slice(0, -4)).sort();

/** The value after `--name` on the command line, or the fallback. */
export function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  const value = at >= 0 ? process.argv[at + 1] : undefined;
  if (value === undefined && fallback === undefined) throw new Error(`--${name} is required`);
  return value ?? fallback;
}

/** Text for the log and the pack: no signed tokens, no link secrets, no ids, no colour codes. */
export const plain = (value) => String(value?.message ?? value)
  .replace(/\u001b\[\d+m/g, '')
  .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, ':token')
  .replace(/([#?&](?:token|setup|code)=)[^\s"'&]+/g, '$1:token')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{17,}/gi, ':id')
  .replace(/\b[\w+/-]{40,}={0,2}/g, ':long');

export async function until(read, message = 'the wait', timeout = 15_000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await read(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${message} (waited ${Math.round(timeout / 1000)} s; last: ${plain(last).slice(0, 200)})`);
    await sleep(100);
  }
}

/** The six digits an authenticator app shows for this secret now. */
export function twoStepCode(secret, now = Date.now()) {
  const bits = [...secret.replace(/=+$/, '')].map((letter) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** One made-up person talking to the API. */
export class Session {
  constructor(person) { this.person = person; }

  async call(method, address, body) {
    const form = body instanceof FormData;
    const response = await fetch(`${API}${address}`, {
      method,
      headers: {
        ...(this.access ? { authorization: `Bearer ${this.access}` } : {}),
        ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (response.ok) return json;
    throw Object.assign(new Error(`${method} ${plain(address)} answered ${response.status} ${json?.code ?? ''} ${json?.error ?? ''}`), { status: response.status, code: json?.code, body: json });
  }

  /** Takes a sign-in's answer. Hosted owners and admins set up two-step verification first, then give a code. */
  async take(json, beforeCode) {
    if (json?.user?.id) this.person.id = json.user.id;
    if (json?.two_step?.status === 'enrolment_required') {
      this.access = json.two_step.token;
      const { secret } = await this.call('POST', '/api/auth/two-step/enrol/start', {});
      this.person.secret = secret;
      json = await this.call('POST', '/api/auth/two-step/enrol/confirm', { code: twoStepCode(secret) });
    } else if (json?.two_step?.status === 'code_required') {
      if (!this.person.secret) throw new Error(`${this.person.name} set up two-step verification in the browser; their code is not known here`);
      await beforeCode?.(this.person);
      json = await this.call('POST', '/api/auth/two-step/verify', { challenge_token: json.two_step.token, code: twoStepCode(this.person.secret) });
    }
    if (!json?.accessToken) throw new Error(`No session for ${this.person.name}`);
    this.access = json.accessToken;
    this.refresh = json.refreshToken;
    return this;
  }

  async login(beforeCode) {
    const { email, password } = this.person;
    const ask = () => this.call('POST', '/api/auth/login', { email, password });
    // One account may sign in ten times a minute.
    const answer = await ask().catch(async (error) => { if (error.status !== 429) throw error; await sleep(61_000); return ask(); });
    return this.take(answer, beforeCode);
  }
}

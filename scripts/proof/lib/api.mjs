// A small client for the Deft API as each made-up person, with the hosted
// two-step sign-in done the way a person does it: password, then an
// authenticator code (made by lib/totp.mjs from the secret saved at enrolment).
import { parseOtpauth, freshCode, nextWindowCode } from './totp.mjs';

export class ApiError extends Error {
  constructor(method, path, status, body) {
    super(`${method} ${path} -> ${status} ${body?.code ?? ''} ${body?.error ?? ''}`.trim());
    this.status = status;
    this.body = body;
  }
}

export class Session {
  constructor(base, person, state = {}) {
    this.base = base.replace(/\/$/, '');
    this.person = person;
    this.access = state.access ?? null;
    this.refresh = state.refresh ?? null;
    this.otp = state.otp ?? null;
    this.recoveryCodes = state.recoveryCodes ?? null;
    this.userId = state.userId ?? null;
  }

  toJSON() {
    return { access: this.access, refresh: this.refresh, otp: this.otp, recoveryCodes: this.recoveryCodes, userId: this.userId };
  }

  async raw(method, path, { body, token, headers = {}, form } = {}) {
    const h = { accept: 'application/json', ...headers };
    const auth = token === undefined ? this.access : token;
    if (auth) h.authorization = `Bearer ${auth}`;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(`${this.base}${path}`, { method, headers: h, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { text: text.slice(0, 400) }; }
    return { status: res.status, ok: res.ok, json, headers: res.headers };
  }

  async req(method, path, body, opts = {}) {
    let r = await this.raw(method, path, { body, ...opts });
    // Rate limited: wait as asked (or 2 s, then longer) and try again, a few times.
    for (let i = 0; r.status === 429 && i < 6; i += 1) {
      const after = Number(r.headers.get('retry-after'));
      await new Promise((ok) => setTimeout(ok, Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 2000 * (i + 1)));
      r = await this.raw(method, path, { body, ...opts });
    }
    if (r.status === 401 && this.refresh && !opts.token) {
      await this.refreshSession();
      r = await this.raw(method, path, { body, ...opts });
    }
    if (!r.ok) throw new ApiError(method, path, r.status, r.json);
    return r.json;
  }

  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b, o) { return this.req('POST', p, b ?? {}, o); }
  patch(p, b, o) { return this.req('PATCH', p, b ?? {}, o); }
  put(p, b, o) { return this.req('PUT', p, b ?? {}, o); }
  del(p, o) { return this.req('DELETE', p, undefined, o); }

  async refreshSession() {
    const r = await this.raw('POST', '/api/auth/refresh', { body: { refreshToken: this.refresh }, token: null });
    if (r.ok && r.json?.accessToken) {
      this.access = r.json.accessToken;
      this.refresh = r.json.refreshToken ?? this.refresh;
      return;
    }
    await this.login();
  }

  takeIssued(json) {
    if (json?.accessToken) {
      this.access = json.accessToken;
      this.refresh = json.refreshToken ?? null;
      return true;
    }
    return false;
  }

  // First enrolment of an authenticator with the enrol-only token.
  async enrol(challengeToken) {
    const started = await this.req('POST', '/api/auth/two-step/enrol/start', { current_password: this.person.password }, { token: challengeToken });
    this.otp = parseOtpauth(started.otpauth_url);
    const code = await freshCode(this.otp);
    const confirmed = await this.req('POST', '/api/auth/two-step/enrol/confirm', { code }, { token: challengeToken });
    this.recoveryCodes = confirmed.recovery_codes ?? null;
    if (!this.takeIssued(confirmed)) await this.login();
  }

  async answer(twoStep) {
    if (twoStep.status === 'enrolment_required') return this.enrol(twoStep.token);
    // Codes are one-use per window: take the next window's code when one was used a moment ago.
    const code = this.lastCodeAt && Date.now() - this.lastCodeAt < 31_000 ? await nextWindowCode(this.otp) : await freshCode(this.otp);
    this.lastCodeAt = Date.now();
    const verified = await this.req('POST', '/api/auth/two-step/verify', { challenge_token: twoStep.token, code }, { token: null });
    if (verified.two_step) return this.answer(verified.two_step);
    if (!this.takeIssued(verified)) throw new Error(`two-step verify gave no session for ${this.person.email}`);
  }

  async login() {
    const r = await this.req('POST', '/api/auth/login', { email: this.person.email, password: this.person.password }, { token: null });
    this.userId = r.user?.id ?? this.userId;
    if (this.takeIssued(r)) return this;
    if (r.two_step) await this.answer(r.two_step);
    return this;
  }

  async signupOwner(orgName, setupToken) {
    const r = await this.req('POST', '/api/auth/signup', {
      name: this.person.name, email: this.person.email, password: this.person.password, org_name: orgName, setup_token: setupToken,
    }, { token: null });
    this.userId = r.user?.id;
    if (!this.takeIssued(r) && r.two_step) await this.answer(r.two_step);
    return r;
  }

  async acceptInvite(token) {
    const r = await this.req('POST', '/api/invites/accept', { token, name: this.person.name, password: this.person.password }, { token: null });
    this.userId = r.user?.id ?? this.userId;
    if (!this.takeIssued(r) && r.two_step) await this.answer(r.two_step);
    if (!this.access) await this.login();
    return r;
  }
}

export const inviteTokenFrom = (inviteUrl) => {
  // The app puts the secret in the fragment: <app>/invite#token=<token>.
  const u = new URL(inviteUrl, 'https://placeholder.invalid');
  const fromHash = new URLSearchParams(u.hash.replace(/^#/, '')).get('token');
  return fromHash ?? u.searchParams.get('token');
};

// Retry a call that can race the app's own background work (search indexing, jobs).
export async function eventually(fn, { tries = 20, waitMs = 1500 } = {}) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  if (last) throw last;
  throw new Error('condition not met in time');
}

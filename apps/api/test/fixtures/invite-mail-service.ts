/**
 * A stand-in for the hosting service's two email routes. It keeps
 * the agreed form of every request (src/lib/hosted-mail.ts) and nothing else: a request in another form
 * is refused, and the reason is kept for the test to read.
 */
import assert from 'node:assert/strict';
import { CELL_ID, CONTROL_PLANE, FETCH_TOKEN } from './telemetry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The other kinds, and how long their links last at most. */
const PERSON_KINDS: Record<string, { lastsMs: number; extra: string[] }> = {
  confirm: { lastsMs: 24 * 60 * 60 * 1000, extra: [] },
  password_reset: { lastsMs: 60 * 60 * 1000, extra: [] },
  unread: { lastsMs: 30 * 24 * 60 * 60 * 1000, extra: ['mention_count', 'unread_count'] },
};
const DAY_MS = 24 * 60 * 60 * 1000;

export type MailRequest = { cell_id: string; request_id: string; invite_id: string; kind: string; to: string; token: string; expires_at: string };
/** The request for any other email: `person_id` in place of `invite_id`. */
export type PersonMailRequest = Omit<MailRequest, 'invite_id'> & { person_id: string; unread_count?: number; mention_count?: number };

function isSignedToken(token: unknown): boolean {
  if (typeof token !== 'string' || token.length > 2048) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !part || Buffer.from(part, 'base64url').toString('base64url') !== part)) return false;
  return JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')).alg === 'HS256';
}

function mailProblem(body: Record<string, unknown>): string | null {
  const person = PERSON_KINDS[String(body.kind)];
  const who = person ? 'person_id' : 'invite_id';
  const fields = ['cell_id', 'expires_at', who, 'kind', 'request_id', 'to', 'token', ...person?.extra ?? []].sort();
  if (JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(fields)) return 'fields';
  if (!UUID_V4.test(String(body.request_id))) return 'request_id';
  if (!UUID.test(String(body[who]))) return who;
  if (!person && body.kind !== 'invite') return 'kind';
  if (person?.extra.length) {
    const counts = [body.unread_count, body.mention_count];
    if (!counts.every((count) => Number.isSafeInteger(count) && (count as number) >= 0) || counts.every((count) => count === 0)) return 'counts';
  }
  if (typeof body.to !== 'string' || body.to.length > 254 || !/^[^\s@<>,;:"]+@[^\s@<>,;:"]+$/.test(body.to)) return 'to';
  if (!isSignedToken(body.token)) return 'token';
  if (typeof body.expires_at !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(body.expires_at)) return 'expires_at';
  const left = Date.parse(body.expires_at) - Date.now();
  return left > 0 && left <= (person?.lastsMs ?? 8 * DAY_MS) ? null : 'expires_at';
}

/** One answer: a status code, or no answer at all until the caller gives up. */
export type Answer = number | 'hang' | 'refused connection';

export function inviteMailService() {
  const service = {
    /** Every request to /v1/cells/mail, answered or not. */
    mails: [] as MailRequest[],
    /** Those of the other kinds, in the same order. */
    personMails: [] as PersonMailRequest[],
    statusRequests: [] as Array<{ cell_id: string; request_ids: string[] }>,
    /** Rules a request broke. Stays empty. */
    problems: [] as string[],
    /** The next answers to /v1/cells/mail; after them, 202. */
    answers: [] as Answer[],
    /** The answer to every /v1/cells/mail once `answers` is empty. */
    always: 202 as Answer,
    delayMs: 0,
    statusAnswer: 200 as Answer,
    states: {} as Record<string, unknown>,
    fetch: async (url: string, init: RequestInit): Promise<Response> => {
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error', 'the bearer token is never sent on to another address');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('content-type'), 'application/json');
      const text = String(init.body);
      const body = JSON.parse(text) as Record<string, unknown>;
      const answer = async (planned: Answer, json: unknown): Promise<Response> => {
        if (service.delayMs) await new Promise((done) => setTimeout(done, service.delayMs));
        if (planned === 'refused connection') throw new TypeError('fetch failed');
        if (planned === 'hang') {
          assert.ok(init.signal, 'a request that is never answered must be given up');
          // A timer keeps the process awake: the signal's own does not.
          const awake = setInterval(() => {}, 1000);
          return new Promise((_, reject) => init.signal!.addEventListener('abort', () => { clearInterval(awake); reject(init.signal!.reason); }));
        }
        return new Response(JSON.stringify(json), { status: planned, headers: { 'content-type': 'application/json' } });
      };
      if (headers.get('authorization') !== `Bearer ${FETCH_TOKEN}` || body.cell_id !== CELL_ID) {
        service.problems.push('authorization');
        return answer(401, { error: 'unauthorized' });
      }
      if (url === `${CONTROL_PLANE}/v1/cells/mail`) {
        const problem = Buffer.byteLength(text) > 4096 ? 'size' : mailProblem(body);
        if (problem) {
          service.problems.push(problem);
          return answer(400, { error: 'malformed', issue: problem });
        }
        if (body.kind === 'invite') service.mails.push(body as MailRequest);
        else service.personMails.push(body as PersonMailRequest);
        const planned = service.answers.shift() ?? service.always;
        return answer(planned, planned === 202 ? { status: 'queued' } : { error: 'refused' });
      }
      assert.equal(url, `${CONTROL_PLANE}/v1/cells/mail/status`);
      const ids = body.request_ids;
      if (JSON.stringify(Object.keys(body).sort()) !== '["cell_id","request_ids"]' || !Array.isArray(ids)
        || ids.length < 1 || ids.length > 50 || !ids.every((id) => UUID_V4.test(String(id)))) {
        service.problems.push('status request');
        return answer(400, { error: 'malformed' });
      }
      service.statusRequests.push(body as { cell_id: string; request_ids: string[] });
      return answer(service.statusAnswer, { states: Object.fromEntries(Object.entries(service.states).filter(([id]) => ids.includes(id))) });
    },
  };
  return service;
}

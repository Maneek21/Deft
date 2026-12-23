/**
 * "Download your data" (upgrade 0.3.0-preview.172.19): an owner, admin or
 * member gets a zip of what they themself can see, without the files. The
 * routes are routes/member-exports.ts; what is in the zip is the exporter's
 * member view (lib/workspace-export), run as a process of its own
 * (lib/workspace-export/member-download.ts).
 *
 * One is made at a time on the whole server (member_exports_one_working_idx),
 * in the order they were asked for. The zip is under the uploads folder in a
 * folder no storage key or upload address can name, and only
 * openMemberExport, for the person it belongs to, reads it. It is kept for 48
 * hours, and goes at once when that person leaves or becomes a guest, when
 * they delete it, and when the workspace switches downloads off.
 *
 * The row decides, the disk follows: whatever ends a download changes its row
 * first, and tick() then stops the process and removes every file no row
 * stands for. A row left "working" by a server that stopped becomes "failed".
 */
import { fork } from 'node:child_process';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, desc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { memberExports, memberExportSettings } from '@deft/db/member-exports';
import { auditLog, orgMembers, orgs, users } from '@deft/db/schema';
import { DEFT_RELEASE_VERSION } from './agent-channel.js';
import { syncNotificationToAttention } from './attention.js';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { workerExecArgv } from './document-import-worker-runner.js';
import { deliverWithRelease } from './drive-file-store.js';
import { LocalFileStore, StoredFileChangedError } from './file-store.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { uploadsRoot } from './uploads-root.js';
import { NOT_INCLUDED } from './workspace-export/format.js';
import type { DownloadAnswer, DownloadLimits, DownloadRequest } from './workspace-export/member-download.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Person = { id: string; org_id: string };
type Row = typeof memberExports.$inferSelect;
type Failure = 'too_large' | 'no_space' | 'too_long' | 'interrupted' | 'lost' | 'error';
type DeletedReason = 'person' | 'expired' | 'left' | 'became_guest' | 'switched_off';

const MB = 1024 * 1024;
const LIMITS: DownloadLimits = { maxBytes: 2048 * MB, startBytes: 512 * MB, keepFreeBytes: 256 * MB, maxMs: 30 * 60_000 };
/** The most tries in 24 hours, failed ones included. */
const MAX_TRIES = 3;
/** The process's memory: about 235 MB in all at its most, measured with 100,000 messages and 5,000 documents. */
const CHILD_MEMORY = ['--max-old-space-size=128', '--max-semi-space-size=2'];
/** A download may take this long; a reader that stops for a minute is cut off sooner (deliverWithRelease). */
const MAX_DELIVERY_MS = 2 * 60 * 60_000;
const CHILD = fileURLToPath(new URL(`./workspace-export/member-download.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url));

let limits = LIMITS;
let childFile = CHILD;
/** Tests only; without options, the real ones again. */
export function _setMemberExportsForTest(options: { limits?: Partial<DownloadLimits>; childFile?: string } = {}): void {
  limits = { ...LIMITS, ...options.limits };
  childFile = options.childFile ?? CHILD;
}

export const memberExportsFolder = (): string => join(uploadsRoot(), '.member-exports');
const zipName = (id: string) => `${id}.zip`;

/** What the page says is left out: every line of the exporter's own list, in plain words, after the two things this download adds. */
const PLAIN: readonly string[] = [
  'Mail and mail attachments.',
  'Anything that was deleted.',
  'Scheduled messages that have not been sent, and reminders.',
  'Notifications, what agents did and their approvals, AI memory, and generated briefings and standups.',
  'Integration settings, connected accounts, and every password, key and sign-in.',
  'Bookmarks, saved views, favorites and version history. The saved versions of documents you can edit are included.',
  'Changes to a document that are still being saved.',
  'Links from app records, such as Contacts, to other things in Deft.',
];
export const NOT_IN_DOWNLOAD: ReadonlyArray<{ of: string | null; text: string }> = [
  { of: null, text: 'The files themselves, such as attachments and files in drives. Their names are listed.' },
  { of: null, text: 'The text of private assistant conversations, which is encrypted. They are listed without it.' },
  ...NOT_INCLUDED.map((of, index) => ({ of, text: PLAIN[index] ?? of })),
];

const FAILURES: Record<Failure, string> = {
  too_large: 'Your data is too large to download here. Ask whoever runs this server for an export.',
  no_space: 'The server does not have enough room for the file right now. Nothing was kept. Try again later.',
  too_long: 'It took too long and was stopped. Nothing was kept. Try again.',
  interrupted: 'The server restarted while your file was being made. Nothing was kept. Try again.',
  lost: 'The file is no longer on the server. Try again.',
  error: 'Something went wrong while your file was being made. Nothing was kept. Try again.',
};

export class MemberExportRefusal extends Error {
  constructor(readonly status: 403 | 404 | 409 | 429, readonly code: string, message: string) { super(message); }
}
const notFound = () => new MemberExportRefusal(404, 'NOT_FOUND', 'Download not found');

// ---------------------------------------------------------------------------
// Who

/** An active owner, admin or member who is a person. `row` names the columns the person comes from. */
const eligibleSql = (orgId: SQL, userId: SQL) => sql`EXISTS (SELECT 1 FROM org_members person JOIN users account ON account.id = person.user_id
  WHERE person.org_id = ${orgId} AND person.user_id = ${userId} AND person.is_active = true AND person.role <> 'guest' AND account.kind = 'human')`;
const switchedOffSql = (orgId: SQL) => sql`EXISTS (SELECT 1 FROM member_export_settings setting WHERE setting.org_id = ${orgId} AND setting.enabled = false)`;
const rowEligible = eligibleSql(sql`${memberExports.org_id}`, sql`${memberExports.user_id}`);
const rowSwitchedOff = switchedOffSql(sql`${memberExports.org_id}`);

async function requirePerson(reader: Pick<typeof db, 'select'>, person: Person, lock = false): Promise<void> {
  const query = reader.select({ role: orgMembers.role, kind: users.kind }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, person.org_id), eq(orgMembers.user_id, person.id), eq(orgMembers.is_active, true)));
  const [found] = await (lock ? query.for('share', { of: orgMembers }) : query);
  if (!found || found.role === 'guest' || found.kind !== 'human') {
    throw new MemberExportRefusal(403, 'FORBIDDEN', 'Only owners, admins and members can download their data.');
  }
}

export async function memberExportsEnabled(orgId: string, reader: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [row] = await reader.select({ enabled: memberExportSettings.enabled }).from(memberExportSettings).where(eq(memberExportSettings.org_id, orgId));
  return row?.enabled ?? true;
}

// ---------------------------------------------------------------------------
// The page

/** When the person can ask again, or null for now. One in 24 hours; one that failed does not count, unless trying again cannot help. */
async function askAgainAt(reader: Pick<typeof db, 'select'>, person: Person): Promise<Date | null> {
  const day = 24 * 60 * 60_000;
  const recent = await reader.select({ status: memberExports.status, failure: memberExports.failure, created_at: memberExports.created_at }).from(memberExports)
    .where(and(eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id), gt(memberExports.created_at, sql`now() - interval '24 hours'`)))
    .orderBy(desc(memberExports.created_at));
  const counted = recent.find((row) => row.status !== 'failed' || row.failure === 'too_large') ?? recent[MAX_TRIES - 1];
  return counted ? new Date(counted.created_at.getTime() + day) : null;
}

const shown = (row: Row) => ({
  id: row.id, status: row.status, failure: row.failure, message: row.failure ? FAILURES[row.failure as Failure] ?? FAILURES.error : null,
  deleted_reason: row.deleted_reason, size_bytes: row.size_bytes, asked_at: row.created_at, ready_at: row.ready_at, expires_at: row.expires_at,
});

export async function memberExportPage(person: Person) {
  await requirePerson(db, person);
  const [[row], enabled, again] = await Promise.all([
    db.select().from(memberExports).where(and(eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id)))
      .orderBy(desc(memberExports.created_at)).limit(1),
    memberExportsEnabled(person.org_id),
    askAgainAt(db, person),
  ]);
  return { enabled, export: row ? shown(row) : null, ask_again_at: again, not_included: NOT_IN_DOWNLOAD.map((line) => line.text) };
}

const personIs = (error: unknown): boolean => {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if ((current as { constraint?: unknown }).constraint === 'member_exports_one_under_way_idx') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};

export async function askForMemberExport(person: Person) {
  const row = await db.transaction(async (tx) => {
    // Held until this is written: someone leaving meanwhile ends it (endMemberExportsInTx).
    await requirePerson(tx, person, true);
    if (!(await memberExportsEnabled(person.org_id, tx))) {
      throw new MemberExportRefusal(403, 'DOWNLOADS_OFF', 'Downloads are turned off for this workspace.');
    }
    const [under] = await tx.select({ id: memberExports.id }).from(memberExports)
      .where(and(eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id), inArray(memberExports.status, ['waiting', 'working'])));
    if (under) throw new MemberExportRefusal(409, 'ALREADY_ASKED', 'Your file is already being made.');
    if (await askAgainAt(tx, person)) throw new MemberExportRefusal(429, 'ASKED_TODAY', 'You can ask once in 24 hours.');
    const [made] = await tx.insert(memberExports).values({ org_id: person.org_id, user_id: person.id }).returning();
    await logAuditEvent({ ...entry(made!), action: 'member_export.requested' }, tx);
    return made!;
  }).catch((error: unknown) => {
    // Asked twice at once: the second waited for the first, and is refused.
    throw personIs(error) ? new MemberExportRefusal(409, 'ALREADY_ASKED', 'Your file is already being made.') : error;
  });
  void kickMemberExports();
  return shown(row);
}

const entry = (row: Pick<Row, 'id' | 'org_id' | 'user_id'>) =>
  ({ orgId: row.org_id, actorType: 'user', actorId: row.user_id, entityType: 'member_export', entityId: row.id }) as const;

// ---------------------------------------------------------------------------
// Ending

/** Ends the live rows that match and writes their entries. The files go with the next tick. */
async function endInTx(tx: Tx, where: SQL | undefined, reason: DeletedReason | SQL<string>, actorId?: string): Promise<number> {
  const ended = await tx.update(memberExports).set({
    status: 'deleted', deleted_reason: typeof reason === 'string' ? reason : sql`${reason}`, ended_at: sql`now()`, updated_at: sql`now()`,
  }).where(and(inArray(memberExports.status, ['waiting', 'working', 'ready']), where))
    .returning({ id: memberExports.id, org_id: memberExports.org_id, user_id: memberExports.user_id, reason: memberExports.deleted_reason });
  if (ended.length > 0) {
    await tx.insert(auditLog).values(ended.map((row) => ({
      org_id: row.org_id, actor_type: actorId ? 'user' : 'system', actor_id: actorId ?? 'member-exports', action: 'member_export.deleted',
      entity_type: 'member_export', entity_id: row.id, metadata: { reason: row.reason, person_id: row.user_id },
    })));
  }
  return ended.length;
}

/** Someone leaves or becomes a guest, in the transaction that changes their membership. Their file stops working with it; call kickMemberExports after commit to remove it. */
export async function endMemberExportsInTx(tx: Tx, orgId: string, userId: string, reason: 'left' | 'became_guest'): Promise<void> {
  await endInTx(tx, and(eq(memberExports.org_id, orgId), eq(memberExports.user_id, userId)), reason);
}

/** The person deletes their own file. */
export async function deleteMemberExport(person: Person, id: string): Promise<void> {
  await requirePerson(db, person);
  const ended = await db.transaction((tx) => endInTx(tx, and(
    eq(memberExports.id, id), eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id), eq(memberExports.status, 'ready'),
  ), 'person', person.id));
  if (ended === 0) throw notFound();
  await kickMemberExports();
}

/** Switches downloads on or off for the workspace. Off also deletes every file and stops what is being made. */
export async function setMemberExportsEnabled(actor: Person, enabled: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    const [manager] = await tx.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.user_id, actor.id), eq(orgMembers.is_active, true))).for('share');
    if (manager?.role !== 'owner' && manager?.role !== 'admin') throw new MemberExportRefusal(403, 'FORBIDDEN', 'Owner or admin role required');
    const before = await memberExportsEnabled(actor.org_id, tx);
    const changed = await tx.insert(memberExportSettings).values({ org_id: actor.org_id, enabled, updated_by: actor.id }).onConflictDoUpdate({
      target: memberExportSettings.org_id, set: { enabled, updated_by: actor.id, updated_at: sql`now()` }, setWhere: sql`${memberExportSettings.enabled} <> ${enabled}`,
    }).returning({ org_id: memberExportSettings.org_id });
    if (changed.length === 0 || before === enabled) return;
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: enabled ? 'org.member_exports_on' : 'org.member_exports_off',
      entityType: 'org', entityId: actor.org_id,
    }, tx);
    if (!enabled) await endInTx(tx, eq(memberExports.org_id, actor.org_id), 'switched_off');
  });
  // Also ends one that was asked for while the switch was being turned.
  if (!enabled) await kickMemberExports();
}

// ---------------------------------------------------------------------------
// Downloading

const mineAndReady = (person: Person, id: string) => and(
  eq(memberExports.id, id), eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id), eq(memberExports.status, 'ready'),
  gt(memberExports.expires_at, sql`now()`), rowEligible, sql`NOT ${rowSwitchedOff}`,
);
/** The downloads being sent: one a person, ended when the file is deleted. */
const sending = new Map<string, { id: string; stop: AbortController }>();

export async function openMemberExport(person: Person, id: string, signal: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; size: number; name: string }> {
  await requirePerson(db, person);
  const [row] = await db.select({ size: memberExports.size_bytes, ready_at: memberExports.ready_at, slug: orgs.slug }).from(memberExports)
    .innerJoin(orgs, eq(orgs.id, memberExports.org_id)).where(mineAndReady(person, id));
  if (!row) throw notFound();
  if (sending.has(person.id)) throw new MemberExportRefusal(409, 'DOWNLOAD_RUNNING', 'A download is already running. Wait for it to finish.');
  const own = { id, stop: new AbortController() };
  sending.set(person.id, own);
  const release = () => { if (sending.get(person.id) === own) sending.delete(person.id); };
  try {
    const source = await new LocalFileStore(memberExportsFolder()).openVerified(zipName(id), row.size!, null).catch(async (error: unknown) => {
      if (!(error instanceof StoredFileChangedError)) throw error;
      await db.update(memberExports).set({ status: 'failed', failure: 'lost', ended_at: sql`now()` }).where(mineAndReady(person, id));
      throw notFound();
    });
    const allowed = await db.transaction(async (tx) => {
      const [still] = await tx.select({ id: memberExports.id }).from(memberExports).where(mineAndReady(person, id)).for('share', { of: memberExports });
      if (still) await logAuditEvent({ ...entry({ id, org_id: person.org_id, user_id: person.id }), action: 'member_export.downloaded' }, tx);
      return Boolean(still);
    }).catch(async (error: unknown) => { await source.cancel().catch(() => undefined); throw error; });
    if (!allowed) {
      await source.cancel().catch(() => undefined);
      throw notFound();
    }
    return {
      body: deliverWithRelease(source, release, { signal: AbortSignal.any([signal, own.stop.signal]), maxMs: MAX_DELIVERY_MS }),
      size: row.size!, name: `${topName(row.slug, row.ready_at!)}.zip`,
    };
  } catch (error) {
    release();
    throw error;
  }
}

function topName(slug: string, at: Date): string {
  const safe = slug.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  return `deft-data-${safe || 'workspace'}-${at.toISOString().slice(0, 10)}`;
}

// ---------------------------------------------------------------------------
// Making

type Run = { id: string; stop: () => void; done: Promise<void> };
let started = false;
let run: Run | null = null;
let ticks: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

/** After the job workers are up: what a stopped server left working has failed, and what waits is made. */
export async function startMemberExports(): Promise<void> {
  started = true;
  await kickMemberExports(true);
}

/** Before the server stops: what is being made is stopped, and has failed. */
export async function stopMemberExports(): Promise<void> {
  started = false;
  clearTimeout(timer);
  await ticks;
  run?.stop();
  await run?.done;
}

/** Brings the process and the disk in line with the rows, and starts the next one. Never throws. */
export function kickMemberExports(starting = false): Promise<void> {
  ticks = ticks.then(() => tick(starting)).catch(() => {
    console.error('[member-exports] a pass failed; it runs again in a minute');
    wakeIn(60_000, starting);
  });
  return ticks;
}

/** Tests only: when nothing is left to do. */
export async function memberExportsSettled(): Promise<void> {
  for (;;) {
    const seen = ticks;
    await seen;
    if (run) await run.done;
    else if (seen === ticks) return;
  }
}

function wakeIn(ms: number, starting = false): void {
  clearTimeout(timer);
  if (!started) return;
  timer = setTimeout(() => void kickMemberExports(starting), Math.min(Math.max(ms, 1_000), 24 * 60 * 60_000));
  timer.unref?.();
}

async function tick(starting: boolean): Promise<void> {
  if (!started) return;
  if (starting && !run) {
    await db.update(memberExports).set({ status: 'failed', failure: 'interrupted', ended_at: sql`now()` }).where(eq(memberExports.status, 'working'));
  }
  await db.transaction((tx) => endInTx(tx,
    sql`(NOT ${rowEligible} OR ${rowSwitchedOff} OR (${memberExports.status} = 'ready' AND ${memberExports.expires_at} <= now()))`,
    sql<string>`CASE WHEN NOT ${rowEligible} THEN 'left' WHEN ${rowSwitchedOff} THEN 'switched_off' ELSE 'expired' END`));

  if (run) {
    const [row] = await db.select({ id: memberExports.id }).from(memberExports).where(and(eq(memberExports.id, run.id), eq(memberExports.status, 'working')));
    if (!row) {
      run.stop();
      await run.done;
    }
  }
  await removeLeftovers();
  if (!run) await startNext();

  const { rows: [next] } = await db.execute<{ ms: string | null }>(sql`SELECT extract(epoch FROM min(expires_at) - now()) * 1000 AS ms FROM member_exports WHERE status = 'ready'`);
  if (next?.ms != null) wakeIn(Number(next.ms) + 500);
}

/** Removes every file that is not a ready row's zip or the running process's, and ends the sending of one that is gone. */
async function removeLeftovers(): Promise<void> {
  // The files first, then who they may belong to: one that is finished in between is found ready.
  const names = await readdir(memberExportsFolder()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const running = run?.id;
  const ready = new Set((await db.select({ id: memberExports.id }).from(memberExports).where(eq(memberExports.status, 'ready'))).map((row) => row.id));
  for (const { id, stop } of sending.values()) if (!ready.has(id)) stop.abort();
  for (const name of names) {
    if (name.endsWith('.zip') && ready.has(name.slice(0, -'.zip'.length))) continue;
    if (running && name.startsWith(`${running}.`)) continue;
    await rm(join(memberExportsFolder(), name), { recursive: true, force: true });
  }
}

async function startNext(): Promise<void> {
  const [row] = await db.update(memberExports).set({ status: 'working', started_at: sql`now()`, updated_at: sql`now()` }).where(and(
    eq(memberExports.status, 'waiting'),
    sql`${memberExports.id} = (SELECT waiting.id FROM member_exports waiting WHERE waiting.status = 'waiting' ORDER BY waiting.created_at, waiting.id LIMIT 1)`,
    sql`NOT EXISTS (SELECT 1 FROM member_exports working WHERE working.status = 'working')`,
  )).returning();
  if (!row) return;
  const [org] = await db.select({ slug: orgs.slug }).from(orgs).where(eq(orgs.id, row.org_id));
  const { stop, answer } = runProcess({
    folder: memberExportsFolder(), id: row.id, orgId: row.org_id, userId: row.user_id, topName: topName(org!.slug, new Date()),
    uploads: uploadsRoot(), deftVersion: DEFT_RELEASE_VERSION, limits,
  });
  const done = answer.then((result) => settle(row, result)).catch(() => {
    // The row still says working. The next pass, or the next start, fails it.
    console.error('[member-exports] a finished download could not be recorded');
  }).then(async () => {
    run = null;
    // A row that could not be settled above stays in the way of every other one.
    await db.update(memberExports).set({ status: 'failed', failure: 'error', ended_at: sql`now()` })
      .where(and(eq(memberExports.id, row.id), eq(memberExports.status, 'working'))).catch(() => wakeIn(60_000, true));
    void kickMemberExports();
  });
  run = { id: row.id, stop, done };
}

type Outcome = { ok: true; size: number } | { ok: false; failure: Failure };

/** One process, low in priority. It ends with an answer, at its time limit, or with `stop`. */
function runProcess(request: DownloadRequest): { stop: () => void; answer: Promise<Outcome> } {
  let kill: () => void = () => undefined;
  let stopped: Failure | null = null;
  const stop = (failure: Failure) => { stopped ??= failure; kill(); };
  const answer = mkdir(request.folder, { recursive: true, mode: 0o700 }).then(() => new Promise<Outcome>((resolve) => {
    if (stopped) { resolve({ ok: false, failure: stopped }); return; }
    const child = fork(childFile, [], {
      execArgv: [...workerExecArgv(), ...CHILD_MEMORY], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, MALLOC_ARENA_MAX: '2', UV_THREADPOOL_SIZE: '2' },
    });
    kill = () => { child.kill('SIGKILL'); };
    let said: DownloadAnswer | null = null;
    const limit = setTimeout(() => stop('too_long'), request.limits.maxMs);
    const end = () => {
      clearTimeout(limit);
      resolve(stopped ? { ok: false, failure: stopped } : said ?? { ok: false, failure: 'error' });
    };
    child.once('message', (message) => { said = message as DownloadAnswer; });
    child.once('error', () => { if (child.pid === undefined) end(); else kill(); });
    child.once('close', end);
    if (child.pid !== undefined) {
      try { setPriority(child.pid, constants.priority.PRIORITY_LOW); } catch { /* it runs as any other */ }
    }
    child.send(request, () => undefined);
  }), () => ({ ok: false, failure: 'error' }) as const);
  return { stop: () => stop('interrupted'), answer };
}

/** Records how it ended. A row that is no longer working was ended meanwhile: nothing changes, and its file is removed with the next pass. */
async function settle(row: Row, outcome: Outcome): Promise<void> {
  const mine = and(eq(memberExports.id, row.id), eq(memberExports.status, 'working'));
  if (!outcome.ok) {
    await db.update(memberExports).set({ status: 'failed', failure: outcome.failure, ended_at: sql`now()` }).where(mine);
    return;
  }
  const notice = await db.transaction(async (tx) => {
    const [ready] = await tx.update(memberExports).set({
      status: 'ready', size_bytes: outcome.size, ready_at: sql`now()`, expires_at: sql`now() + interval '48 hours'`,
    }).where(and(mine, rowEligible, sql`NOT ${rowSwitchedOff}`)).returning({ id: memberExports.id });
    if (!ready) return null;
    await logAuditEvent({ ...entry(row), action: 'member_export.ready', metadata: { size_bytes: outcome.size } }, tx);
    return createNotificationIfAllowed({
      org_id: row.org_id, user_id: row.user_id, type: 'system', title: 'Your data is ready to download',
      body: 'The file is kept for 48 hours.', link: '/settings/your-data', metadata: { kind: 'member_export', export_id: row.id },
    }, {}, tx);
  });
  if (notice) await syncNotificationToAttention(notice).catch(() => console.warn('[member-exports] the notice could not be shown at once'));
}

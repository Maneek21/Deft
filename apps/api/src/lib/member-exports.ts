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
 * stands for. That works from the first request on; only making files waits
 * for startMemberExports. A row left "working" with no process becomes "failed".
 *
 * The browser fetches the file itself: the page asks for a pass
 * (passForMemberExport) and sends it in a form.
 *
 * All kept files together have a limit (keptRoom). When it is reached, the
 * oldest one its owner has downloaded goes first.
 */
import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { memberExports, memberExportSettings } from '@deft/db/member-exports';
import { auditLog, orgMembers, orgs, users, webSessions } from '@deft/db/schema';
import { DEFT_RELEASE_VERSION } from './agent-channel.js';
import { syncNotificationToAttention } from './attention.js';
import { logAuditEvent } from './audit.js';
import { isBuiltServer } from './built-server.js';
import { db } from './db.js';
import { workerExecArgv } from './document-import-worker-runner.js';
import { deliverWithRelease } from './drive-file-store.js';
import { makeDirectory } from './sync-directory.js';
import { env } from './env.js';
import { LocalFileStore, StoredFileChangedError } from './file-store.js';
import { logNumber, logSignal } from './log-metadata.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { uploadsRoot } from './uploads-root.js';
import { NOT_INCLUDED } from './workspace-export/format.js';
import type { DownloadAnswer, DownloadLimits, DownloadRequest } from './workspace-export/member-download.js';
import { measureStorage } from './workspace-limits.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Person = { id: string; org_id: string };
type Row = typeof memberExports.$inferSelect;
type Failure = 'too_large' | 'no_space' | 'too_long' | 'interrupted' | 'lost' | 'error';
type DeletedReason = 'person' | 'expired' | 'room' | 'left' | 'became_guest' | 'switched_off';

const MB = 1024 * 1024;
const LIMITS: DownloadLimits = { maxBytes: 2048 * MB, keepFreeBytes: 256 * MB, roomShare: 0.1, maxMs: 30 * 60_000 };
/** All kept files together: at most this, or this share of the space Deft may use when that is less. */
const KEPT = { bytes: 1024 * MB, share: 0.1 };
/** What a person's file is taken to need when they never had one. */
const FIRST_FILE_BYTES = 1 * MB;
/** A pass for a download works this long, once. */
const PASS_MS = 60_000;
/** The most tries in 24 hours, failed ones included. */
const MAX_TRIES = 3;
/** The process's memory: about 235 MB in all at its most, measured with 100,000 messages and 5,000 documents. */
const CHILD_MEMORY = ['--max-old-space-size=128', '--max-semi-space-size=2'];
/**
 * Everything the process may read of the server's settings, besides the
 * database address: how to run, how to reach the database, and the hosted
 * storage limit it measures against. No key or secret of the server.
 */
const CHILD_SETTINGS = [
  'NODE_ENV', 'TZ', 'TMPDIR', 'NODE_EXTRA_CA_CERTS', 'PGSSLMODE', 'PGOPTIONS',
  'DEFT_HOSTED', 'DEFT_HOSTED_LIMIT_STORAGE_PERCENT', 'DEFT_HOSTED_LIMIT_STORAGE_FREE_MB',
] as const;
/** A download may take this long; a reader that stops for a minute is cut off sooner (deliverWithRelease). */
const MAX_DELIVERY_MS = 2 * 60 * 60_000;
const CHILD = fileURLToPath(new URL(isBuiltServer
  ? '../../dist/server/member-download-process.mjs'
  : `./workspace-export/member-download-process.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url));

let limits = LIMITS;
let kept = KEPT;
let passMs = PASS_MS;
let childFile = CHILD;
/** Tests only; without options, the real ones again. */
export function _setMemberExportsForTest(options: { limits?: Partial<DownloadLimits>; kept?: Partial<typeof KEPT>; passMs?: number; childFile?: string } = {}): void {
  limits = { ...LIMITS, ...options.limits };
  kept = { ...KEPT, ...options.kept };
  passMs = options.passMs ?? PASS_MS;
  childFile = options.childFile ?? CHILD;
}

export const memberExportsFolder = (): string => join(uploadsRoot(), '.member-exports');
const zipName = (id: string) => `${id}.zip`;

/** The exporter's own list of what it leaves out (NOT_INCLUDED), each entry with its plain sentence for the page. */
export const PLAIN_WORDS: Readonly<Record<string, string>> = {
  'Mail and mail attachments: not included by this command; the mail/ folder is reserved for them.':
    'Mail and mail attachments.',
  'Deleted items (anything deleted in Deft before the export, including documents in a drive\'s trash and the notes they were moved from). A deleted project is still named when a task in the export belongs to it.':
    'Anything that was deleted. A deleted project is still named when a task in the download belongs to it.',
  'Scheduled messages that have not been sent, and reminders.':
    'Scheduled messages that have not been sent, and reminders.',
  'Hours written down on tasks, sign-offs of tasks (the requests, the answers and their comments), and updates on how a project is doing.':
    'Hours on tasks, sign-offs of tasks and updates on projects. The Hours page has a download of its own.',
  'Answers to events (going, maybe, declined) and their meeting links.':
    'Answers to events (going, maybe, declined) and their meeting links.',
  'Links for people outside the workspace.':
    'Links for people outside the workspace.',
  'Notifications, agent actions and approvals, agent run history, AI memory, generated briefings and standups, and what Deft works out about people and messages.':
    'Notifications, what agents did and their approvals, AI memory, generated briefings and standups, and what Deft works out about people and messages.',
  'Integration settings, schedules of agents, task rules and the web addresses they send to, apps added by their address, connected accounts, and every credential or secret Deft stores (passwords, sessions, tokens, keys, invite and recovery links, two-step secrets).':
    'Integration settings, schedules of agents, task rules and the web addresses they send to, apps added by their address, connected accounts, and every password, key and sign-in.',
  'Personal preferences (bookmarks, saved views, favorites, sections of channels) and version history, except the saved versions of documents: a member\'s export has those only for the documents they can edit, and a guest\'s none.':
    'Bookmarks, saved views, favorites, your sections of channels and version history. The saved versions of documents you can edit are included.',
  'The live-editing state of documents. Each document\'s content is in data/documents.jsonl and documents/.':
    'Changes to a document that are still being saved.',
  'Records Deft keeps for its own work: the audit log, what somebody has read, requests for access to documents, imports of tasks, questions connected apps asked Defty, email it sent, notices about storage, and downloads of a person\'s data.':
    'Records Deft keeps for its own work, such as those of imports, email it sent and downloads like this one.',
  'Teams and groups for mentions, tags, task templates, the activity list of a task, who pinned a message, open suggestions in documents, the documents and drives linked to tasks and projects, how messages, tasks and decisions refer to each other, the sources of Knowledge pages, skills written for agents, custom emoji, and what a connected App keeps for itself.':
    'Teams and groups for mentions, tags, task templates, who changed what on a task, who pinned a message, open suggestions in documents, the documents and drives linked to tasks and projects, how messages, tasks and decisions refer to each other, the sources of Knowledge pages, skills written for agents, custom emoji, and what connected Apps keep for themselves.',
  'Links from app records (such as Contacts) to other Deft items, such as tasks. Links between app records are included when both records are.':
    'Links from app records, such as Contacts, to other things in Deft, such as tasks. Links between app records are included when both records are.',
};
/** What the page says is left out, after the two things this download adds. */
export const NOT_IN_DOWNLOAD: ReadonlyArray<{ of: string | null; text: string }> = [
  { of: null, text: 'The files themselves, such as attachments, recordings of voice messages and files in drives. They are listed, and a voice message comes with its text when it has one.' },
  { of: null, text: 'The text of private assistant conversations, which is encrypted. They are listed without it.' },
  ...NOT_INCLUDED.map((of) => ({ of, text: PLAIN_WORDS[of] ?? of })),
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
const passNotValid = () => new MemberExportRefusal(403, 'PASS_NOT_VALID', 'The download did not start. Press Download again.');
const alreadyRunning = () => new MemberExportRefusal(409, 'DOWNLOAD_RUNNING', 'A download is already running. Wait for it to finish.');
const noRoom = () => new MemberExportRefusal(409, 'NO_ROOM', 'There is no room for your file right now. Try again later.');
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
  // The account before the membership, as someone's removal holds them (membership-guard.ts).
  if (lock) await reader.select({ id: users.id }).from(users).where(eq(users.id, person.id)).for('key share');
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

/** A ready file past its time is gone for the person, whether or not a pass has removed it yet. */
const hasExpired = (row: Row) => row.status === 'ready' && row.expires_at !== null && row.expires_at.getTime() <= Date.now();
const shown = (row: Row) => ({
  id: row.id, status: hasExpired(row) ? 'deleted' : row.status, failure: row.failure, message: row.failure ? FAILURES[row.failure as Failure] ?? FAILURES.error : null,
  deleted_reason: hasExpired(row) ? 'expired' : row.deleted_reason, size_bytes: row.size_bytes, asked_at: row.created_at, ready_at: row.ready_at, expires_at: row.expires_at,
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
    if (await noRoomFor(tx, person)) throw noRoom();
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
// Room

type KeptRoom = {
  /** The most that all kept files together may take. */
  limit: number;
  /** What a new file can take: what is left, and every file its owner has downloaded. */
  forOne: number;
};

/** The limit for all kept files of the server together, and what a new one can take of it. */
async function keptRoom(reader: Pick<typeof db, 'select'>): Promise<KeptRoom> {
  const files = await reader.select({ id: memberExports.id, kept_bytes: memberExports.size_bytes, downloaded_at: memberExports.downloaded_at })
    .from(memberExports).where(eq(memberExports.status, 'ready'));
  const total = files.reduce((sum, file) => sum + (file.kept_bytes ?? 0), 0);
  const measured = await measureStorage(uploadsRoot());
  const usable = !measured ? Infinity : measured.hosted ? measured.limitBytes : measured.freeBytes + total;
  const limit = Math.floor(Math.min(kept.bytes, usable * kept.share));
  const canGo = files.filter((file) => file.downloaded_at && !isBeingSent(file.id)).reduce((sum, file) => sum + (file.kept_bytes ?? 0), 0);
  return { limit, forOne: Math.max(0, Math.min(limit, limit - total + canGo)) };
}

/** Whether a file as large as this person's last one would not fit now. */
async function noRoomFor(reader: Pick<typeof db, 'select'>, person: Person): Promise<boolean> {
  const { limit, forOne } = await keptRoom(reader);
  const [last] = await reader.select({ size: memberExports.size_bytes }).from(memberExports)
    .where(and(eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id), sql`${memberExports.size_bytes} IS NOT NULL`))
    .orderBy(desc(memberExports.created_at)).limit(1);
  return forOne < Math.min(last?.size ?? FIRST_FILE_BYTES, limit) || forOne === 0;
}

/** Ends the oldest downloaded files until `size` more fits in the limit; false when it cannot. */
async function makeRoomInTx(tx: Tx, size: number, limit: number): Promise<boolean> {
  const files = await tx.select({ id: memberExports.id, size: memberExports.size_bytes, downloaded_at: memberExports.downloaded_at })
    .from(memberExports).where(eq(memberExports.status, 'ready')).orderBy(asc(memberExports.ready_at), asc(memberExports.id)).for('update');
  let over = files.reduce((sum, file) => sum + (file.size ?? 0), size) - limit;
  const going: string[] = [];
  for (const file of files) {
    if (over <= 0) break;
    if (!file.downloaded_at || isBeingSent(file.id)) continue;
    going.push(file.id);
    over -= file.size ?? 0;
  }
  if (over > 0) return false;
  if (going.length > 0) await endInTx(tx, inArray(memberExports.id, going), 'room');
  return true;
}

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
/** The downloads being sent: one for a person in a workspace, ended when the file is deleted. */
const sending = new Map<string, { id: string; stop: AbortController }>();
const sendingKey = (person: Person) => `${person.org_id}:${person.id}`;
const isBeingSent = (id: string) => [...sending.values()].some((one) => one.id === id);

type Pass = { person: Person; sid: string; id: string; until: number };
/** The passes given out, by the hash of each. Here only, so a restart ends them; a person has one in a workspace. */
const passes = new Map<string, Pass>();
const passHash = (pass: string) => createHash('sha256').update(pass).digest('hex');

/** The person's own file that can be sent now, or a refusal. A file that is gone from the disk is recorded as lost. */
async function requireSendable(person: Person, id: string): Promise<{ size: number; name: string }> {
  await requirePerson(db, person);
  const [row] = await db.select({ size: memberExports.size_bytes, ready_at: memberExports.ready_at, slug: orgs.slug }).from(memberExports)
    .innerJoin(orgs, eq(orgs.id, memberExports.org_id)).where(mineAndReady(person, id));
  if (!row) throw notFound();
  if ((await new LocalFileStore(memberExportsFolder()).stat(zipName(id)))?.size !== row.size) await lost(person, id);
  if (sending.has(sendingKey(person))) throw alreadyRunning();
  return { size: row.size!, name: `${topName(row.slug, row.ready_at!)}.zip` };
}

async function lost(person: Person, id: string): Promise<never> {
  await db.update(memberExports).set({ status: 'failed', failure: 'lost', ended_at: sql`now()` }).where(mineAndReady(person, id));
  throw notFound();
}

/** A pass for one download of the person's file, for the form the page sends. It says at once when the file cannot be sent. */
export async function passForMemberExport(person: Person & { sid: string }, id: string): Promise<{ pass: string }> {
  await requireSendable(person, id);
  for (const [hash, given] of passes) if (given.until <= Date.now() || sendingKey(given.person) === sendingKey(person)) passes.delete(hash);
  const pass = randomBytes(32).toString('base64url');
  passes.set(passHash(pass), { person: { id: person.id, org_id: person.org_id }, sid: person.sid, id, until: Date.now() + passMs });
  return { pass };
}

/** The bytes for a pass, which works once. Everything that let the person ask for it is checked again. */
export async function openMemberExport(pass: string, signal: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; size: number; name: string }> {
  const given = passes.get(passHash(pass));
  passes.delete(passHash(pass));
  if (!given || given.until <= Date.now()) throw passNotValid();
  const { person, sid, id } = given;
  const [session] = await db.select({ id: webSessions.id }).from(webSessions).where(and(eq(webSessions.id, sid), eq(webSessions.org_id, person.org_id),
    eq(webSessions.user_id, person.id), isNull(webSessions.revoked_at), sql`${webSessions.expires_at} > ${new Date()}`));
  if (!session) throw passNotValid();
  const { size, name } = await requireSendable(person, id);
  const key = sendingKey(person);
  if (sending.has(key)) throw alreadyRunning();
  const own = { id, stop: new AbortController() };
  sending.set(key, own);
  let whole = false;
  const release = () => {
    if (sending.get(key) === own) sending.delete(key);
    if (whole) void noteDownloaded(person, id);
  };
  try {
    const source = await new LocalFileStore(memberExportsFolder()).openVerified(zipName(id), size, null)
      .catch((error: unknown) => { if (error instanceof StoredFileChangedError) return lost(person, id); throw error; });
    const allowed = await db.transaction(async (tx) => {
      const [still] = await tx.select({ id: memberExports.id }).from(memberExports).where(mineAndReady(person, id)).for('share', { of: memberExports });
      if (still) await logAuditEvent({ ...entry({ id, org_id: person.org_id, user_id: person.id }), action: 'member_export.downloaded' }, tx);
      return Boolean(still);
    }).catch(async (error: unknown) => { await source.cancel().catch(() => undefined); throw error; });
    if (!allowed) {
      await source.cancel().catch(() => undefined);
      throw notFound();
    }
    const watched = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ flush() { whole = true; } }));
    return { body: deliverWithRelease(watched, release, { signal: AbortSignal.any([signal, own.stop.signal]), maxMs: MAX_DELIVERY_MS }), size, name };
  } catch (error) {
    release();
    throw error;
  }
}

/** The whole file was sent: from now on it may go when room is needed. */
async function noteDownloaded(person: Person, id: string): Promise<void> {
  await db.update(memberExports).set({ downloaded_at: sql`now()` })
    .where(and(eq(memberExports.id, id), eq(memberExports.org_id, person.org_id), eq(memberExports.user_id, person.id)))
    .catch(() => console.warn('[member-exports] a finished download could not be noted'));
}

function topName(slug: string, at: Date): string {
  const safe = slug.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  return `deft-data-${safe || 'workspace'}-${at.toISOString().slice(0, 10)}`;
}

// ---------------------------------------------------------------------------
// Making

type Run = { id: string; stop: () => void; done: Promise<void> };
/** Whether files are made: between startMemberExports and stopMemberExports. Everything else works without it. */
let started = false;
/** No pass has looked yet at what a stopped server left behind. */
let fresh = true;
let stopping = false;
let run: Run | null = null;
let ticks: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

/** After the job workers are up: what a stopped server left working has failed, and what waits is made. */
export async function startMemberExports(): Promise<void> {
  started = true;
  fresh = true;
  stopping = false;
  await kickMemberExports();
}

/** Before the server stops: what is being made is stopped, and has failed. */
export async function stopMemberExports(): Promise<void> {
  started = false;
  stopping = true;
  clearTimeout(timer);
  await ticks;
  run?.stop();
  await run?.done;
  await ticks;
}

/** Brings the process and the disk in line with the rows, and starts the next one. Never throws. */
export function kickMemberExports(): Promise<void> {
  ticks = ticks.then(tick).catch(() => {
    console.error('[member-exports] a pass failed; it runs again in a minute');
    wakeIn(60_000);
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

function wakeIn(ms: number): void {
  clearTimeout(timer);
  if (stopping) return;
  timer = setTimeout(() => void kickMemberExports(), Math.min(Math.max(ms, 1_000), 24 * 60 * 60_000));
  timer.unref?.();
}

async function tick(): Promise<void> {
  if (started && !run) {
    // No process stands behind a row that says working: the server stopped, or it could not be recorded how it ended.
    await db.update(memberExports).set({ status: 'failed', failure: fresh ? 'interrupted' : 'error', ended_at: sql`now()` }).where(eq(memberExports.status, 'working'));
    fresh = false;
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
  const allGone = await removeLeftovers();
  if (started && !run) await startNext();

  const { rows: [next] } = await db.execute<{ ms: string | null }>(sql`SELECT extract(epoch FROM min(expires_at) - now()) * 1000 AS ms FROM member_exports WHERE status = 'ready'`);
  if (!allGone) wakeIn(60_000);
  else if (next?.ms != null) wakeIn(Number(next.ms) + 500);
}

/** Ends the sending of every file that is not a ready row's, and removes it. The running process's stay. False: one could not be removed. */
async function removeLeftovers(): Promise<boolean> {
  // The files first, then who they may belong to: one that is finished in between is found ready.
  const names = await readdir(memberExportsFolder()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const running = run?.id;
  const ready = new Set((await db.select({ id: memberExports.id }).from(memberExports).where(eq(memberExports.status, 'ready'))).map((row) => row.id));
  for (const { id, stop } of sending.values()) if (!ready.has(id)) stop.abort();
  let allGone = true;
  for (const name of names) {
    if (name.endsWith('.zip') && ready.has(name.slice(0, -'.zip'.length))) continue;
    if (running && name.startsWith(`${running}.`)) continue;
    await rm(join(memberExportsFolder(), name), { recursive: true, force: true }).catch(() => {
      allGone = false;
      console.error('[member-exports] a file could not be removed; it is tried again in a minute');
    });
  }
  return allGone;
}

type Next = { id: string; org_id: string; user_id: string; slug: string };

/** Starts the one that waited longest. One that fails before its process runs is failed here, and the one after it starts. */
async function startNext(): Promise<void> {
  for (;;) {
    const [row] = await db.update(memberExports).set({ status: 'working', started_at: sql`now()`, updated_at: sql`now()` }).where(and(
      eq(memberExports.status, 'waiting'),
      sql`${memberExports.id} = (SELECT waiting.id FROM member_exports waiting WHERE waiting.status = 'waiting' ORDER BY waiting.created_at, waiting.id LIMIT 1)`,
      sql`NOT EXISTS (SELECT 1 FROM member_exports working WHERE working.status = 'working')`,
    )).returning({
      id: memberExports.id, org_id: memberExports.org_id, user_id: memberExports.user_id,
      slug: sql<string>`(SELECT workspace.slug FROM orgs workspace WHERE workspace.id = member_exports.org_id)`,
    });
    if (!row) return;
    let failure: Failure = 'error';
    try {
      const room = await keptRoom(db);
      if (room.forOne > 0) {
        launch(row, room);
        return;
      }
      failure = 'no_space';
    } catch {
      console.error('[member-exports] a file could not be started');
    }
    await fail(row, failure);
  }
}

const stillWorking = (row: Next) => and(eq(memberExports.id, row.id), eq(memberExports.org_id, row.org_id), eq(memberExports.status, 'working'));
const fail = (row: Next, failure: Failure) => db.update(memberExports).set({ status: 'failed', failure, ended_at: sql`now()` }).where(stillWorking(row));

function launch(row: Next, room: KeptRoom): void {
  const { stop, answer } = runProcess({
    folder: memberExportsFolder(), id: row.id, orgId: row.org_id, userId: row.user_id, topName: topName(row.slug, new Date()),
    uploads: uploadsRoot(), deftVersion: DEFT_RELEASE_VERSION, limits, zip: { mostBytes: room.limit, roomBytes: room.forOne },
  });
  const done = answer.then((result) => settle(row, result, room.limit)).catch(() => {
    // The row still says working; the next pass fails it.
    console.error('[member-exports] a finished download could not be recorded');
  }).then(() => {
    run = null;
    void kickMemberExports();
  });
  run = { id: row.id, stop, done };
}

/** The settings the process gets: the address of the server's own database, and CHILD_SETTINGS. */
function childEnvironment(): NodeJS.ProcessEnv {
  const given: Record<string, string> = { DATABASE_URL: env.DATABASE_URL, MALLOC_ARENA_MAX: '2', UV_THREADPOOL_SIZE: '2' };
  for (const name of CHILD_SETTINGS) {
    const value = process.env[name];
    if (value !== undefined) given[name] = value;
  }
  return given as NodeJS.ProcessEnv;
}

/** One line for the operator: a fixed reason and how the process ended, never what it said or held. */
function logDied(timeLimit: boolean, code: number | null, signal: NodeJS.Signals | null): void {
  if (timeLimit) console.error('[member-exports] the process that makes a file was stopped at its time limit');
  else if (signal !== null) console.error(`[member-exports] the process that makes a file died: signal ${logSignal(signal)}`);
  else if (code !== null) console.error(`[member-exports] the process that makes a file died: exit code ${logNumber(code)}`);
  else console.error('[member-exports] the process that makes a file could not start');
}

type Outcome = { ok: true; size: number } | { ok: false; failure: Failure };

/** One process, low in priority. It ends with an answer, at its time limit, or with `stop`. */
function runProcess(request: DownloadRequest): { stop: () => void; answer: Promise<Outcome> } {
  let kill: () => void = () => undefined;
  let stopped: Failure | null = null;
  const stop = (failure: Failure) => { stopped ??= failure; kill(); };
  const answer = makeDirectory(request.folder, 0o700).then(() => new Promise<Outcome>((resolve) => {
    if (stopped) { resolve({ ok: false, failure: stopped }); return; }
    const child = fork(childFile, [], {
      execArgv: [...workerExecArgv(), ...CHILD_MEMORY], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: childEnvironment(),
    });
    kill = () => { child.kill('SIGKILL'); };
    let said: DownloadAnswer | null = null;
    const limit = setTimeout(() => stop('too_long'), request.limits.maxMs);
    const end = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(limit);
      if (stopped !== 'interrupted' && (stopped || !said)) logDied(stopped === 'too_long', code, signal);
      resolve(stopped ? { ok: false, failure: stopped } : said ?? { ok: false, failure: 'error' });
    };
    child.once('message', (message) => { said = message as DownloadAnswer; });
    child.once('error', () => { if (child.pid === undefined) end(null, null); else kill(); });
    child.once('close', end);
    if (child.pid !== undefined) {
      try { setPriority(child.pid, constants.priority.PRIORITY_LOW); } catch { /* it runs as any other */ }
    }
    child.send(request, () => undefined);
  }), () => ({ ok: false, failure: 'error' }) as const);
  return { stop: () => stop('interrupted'), answer };
}

/** Records how it ended. A row that is no longer working was ended meanwhile: nothing changes, and its file is removed with the next pass. */
async function settle(row: Next, outcome: Outcome, limit: number): Promise<void> {
  if (!outcome.ok) {
    await fail(row, outcome.failure);
    return;
  }
  const settled = await db.transaction(async (tx) => {
    const [still] = await tx.select({ id: memberExports.id }).from(memberExports).where(and(stillWorking(row), rowEligible, sql`NOT ${rowSwitchedOff}`)).for('update');
    if (!still) return { fits: true, notice: null };
    if (!(await makeRoomInTx(tx, outcome.size, limit))) return { fits: false, notice: null };
    await tx.update(memberExports).set({
      status: 'ready', size_bytes: outcome.size, ready_at: sql`now()`, expires_at: sql`now() + interval '48 hours'`,
    }).where(stillWorking(row));
    await logAuditEvent({ ...entry(row), action: 'member_export.ready', metadata: { size_bytes: outcome.size } }, tx);
    return {
      fits: true,
      notice: await createNotificationIfAllowed({
        org_id: row.org_id, user_id: row.user_id, type: 'system', title: 'Your data is ready to download',
        body: 'The file is kept for 48 hours.', link: '/settings/your-data', metadata: { kind: 'member_export', export_id: row.id },
      }, {}, tx),
    };
  });
  if (!settled.fits) await fail(row, 'no_space');
  if (settled.notice) await syncNotificationToAttention(settled.notice).catch(() => console.warn('[member-exports] the notice could not be shown at once'));
}

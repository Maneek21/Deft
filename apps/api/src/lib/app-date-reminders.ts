// "Vendors: 7 days before Renews on, remind the Owner. If there is none,
// remind Priya. Not when Status is Ended." (upgrade 0.3.0-preview.174.2)
//
// An owner or admin sets these in the settings of an installed app. A job
// looks every quarter hour while one is on (workers/index.ts). From 9:00 where
// a person is, it gives them one notice a day for each reminder, naming the
// records whose date came near and that they were not told about yet. Nothing
// is planned ahead: records, people, time zones and the app's fields are read
// as they are at that moment, so a changed date counts and a cleared one, an
// archived record or an app that is off says nothing. After a day without a
// server the notice comes late and says "was yesterday".
//
// A mark for each reminder, record, date and person is saved in one
// transaction with the notice, under a lock on the reminder, so that nobody
// is told twice and nobody is missed.
import { and, asc, eq, gte, inArray, isNotNull, lte, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { moduleInstallations, moduleRecords, moduleVersions, orgMembers, users } from '@deft/db/schema';
import { appDateReminderMarks, appDateReminders, type AppDateReminderRow } from '@deft/db/app-date-reminders';
import { ModuleFieldKeySchema, ModuleKeySchema, type DeftModuleManifest as DeftModuleManifestV1, type ModuleActor } from '@deft/shared/modules';
import { escapeHtmlText } from '@deft/shared';
import { emitToUser } from '../socket.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { instantOf } from './ics-series.js';
import { logId } from './log-metadata.js';
import { ModuleError } from './module-errors.js';
import { assertCurrentModuleManagerWithExecutor, getModuleInstallation, insertAudit, requireModuleInstallationWriteAccessWithExecutor,
  verifyManifest, type ModuleInstallationView } from './module-service.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { cutStoredPreview } from './preview-cut.js';
import { calendarDayInZone, resolveViewerTimezone } from './task-dates.js';

type Tx = CoreDatabaseTransaction;
type Reader = Pick<typeof db, 'select'>;

export const MAX_REMINDERS_PER_APP = 10;
/** The hour of the day, where the person is, from which they are told. */
const HOUR = 9;
/** A date this many days ago is still told, after the server was down. */
const DAYS_LATE = 2;
const DAY = 86_400_000;
/** Names in one notice. */
const NAMES = 3;

const UserIdSchema = z.string().trim().min(1).max(128);

/** What a reminder says. The person is `recipient_user_id` or whoever is in the person field `recipient_field`. */
export const AppDateReminderInputSchema = z.strictObject({
  collection_key: ModuleKeySchema,
  date_field: ModuleFieldKeySchema,
  days_before: z.number().int().min(0).max(30),
  recipient_field: ModuleFieldKeySchema.nullable().default(null),
  recipient_user_id: UserIdSchema.nullable().default(null),
  stand_in_user_id: UserIdSchema,
  skip_field: ModuleFieldKeySchema.nullable().default(null),
  skip_value: z.string().min(1).max(200).nullable().default(null),
});
export type AppDateReminderInput = z.infer<typeof AppDateReminderInputSchema>;

/** The parts of a reminder that decide which records it names and whom it tells; a draft has no id yet. */
type Rule = Pick<AppDateReminderRow, 'org_id' | 'installation_id' | 'collection_key' | 'date_field' | 'days_before'
  | 'recipient_field' | 'recipient_user_id' | 'stand_in_user_id' | 'skip_field' | 'skip_value'>;

const refuse = (message: string): never => { throw new ModuleError(message, 'MODULE_VALIDATION_ERROR', 400); };

// ─── What the app's file has now ─────────────────────────────────────────────

/** What a reminder names, by the app's own words, and what of it the app no longer has. */
function look(rule: Omit<Rule, 'org_id' | 'installation_id' | 'stand_in_user_id'>, manifest: DeftModuleManifestV1) {
  const collection = manifest.collections.find(({ key }) => key === rule.collection_key);
  const field = (key: string) => collection?.fields.find((candidate) => candidate.key === key);
  const date = field(rule.date_field);
  const person = rule.recipient_field === null ? undefined : field(rule.recipient_field);
  const skip = rule.skip_field === null ? undefined : field(rule.skip_field);
  const missing: Array<'records' | 'date' | 'person' | 'choice'> = [];
  if (!collection) missing.push('records');
  else {
    if (date?.type !== 'date') missing.push('date');
    if (rule.recipient_field !== null && !(person?.type === 'member' && !person.multiple)) missing.push('person');
    if (rule.skip_field !== null && !(skip?.type === 'single_select' && skip.options.some(({ value }) => value === rule.skip_value))) missing.push('choice');
  }
  return { collection, date, missing };
}

// ─── Which records reached their date ────────────────────────────────────────

export type ReachedRecord = { id: string; title: string; /** YYYY-MM-DD */ date: string; /** Who is in the person field. */ person: string | null };

/**
 * The records of a collection that are not archived and whose date is from
 * `from` to `to` (YYYY-MM-DD), without those left out by the choice, soonest
 * first. The one place that decides it, whatever is then done about them.
 */
export async function recordsThatReachedDate(
  reader: Reader,
  rule: Pick<Rule, 'org_id' | 'installation_id' | 'collection_key' | 'date_field' | 'recipient_field' | 'skip_field' | 'skip_value'>,
  { from, to }: { from: string; to: string },
): Promise<ReachedRecord[]> {
  // The dates are text of one form, so text in "C" order is date order and no stored value can fail a cast.
  const date = sql<string>`(${moduleRecords.data} ->> ${rule.date_field}) COLLATE "C"`;
  const rows = await reader.select({
    id: moduleRecords.id,
    title: moduleRecords.search_title,
    date,
    person: rule.recipient_field === null ? sql<null>`NULL::text` : sql<string | null>`${moduleRecords.data} ->> ${rule.recipient_field}`,
  }).from(moduleRecords).where(and(
    eq(moduleRecords.org_id, rule.org_id),
    eq(moduleRecords.installation_id, rule.installation_id),
    eq(moduleRecords.collection_key, rule.collection_key),
    eq(moduleRecords.is_deleted, false),
    gte(date, from), lte(date, to),
    rule.skip_field === null ? undefined : sql`${moduleRecords.data} ->> ${rule.skip_field} IS DISTINCT FROM ${rule.skip_value}`,
  )).orderBy(sql`3`, asc(moduleRecords.search_title), asc(moduleRecords.id));
  return rows.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date));
}

const plusDays = (day: string, days: number): string => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);

// ─── Whom to tell ────────────────────────────────────────────────────────────

/** Of `ids`, the people who can be told: active in the workspace, not a guest and not an AI. */
async function reachable(reader: Reader, orgId: string, ids: Iterable<string>): Promise<Set<string>> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) return new Set();
  const rows = await reader.select({ id: users.id }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), sql`${orgMembers.user_id} = ANY(${sql.param(asked)}::text[])`, canBeTold));
  return new Set(rows.map(({ id }) => id));
}
export const canBeTold: SQL = and(eq(orgMembers.is_active, true), inArray(orgMembers.role, ['owner', 'admin', 'member']),
  eq(users.kind, 'human'), eq(users.is_agent, false))!;

/** The owner who is in the workspace the longest. */
async function firstOwner(reader: Reader, orgId: string): Promise<string | null> {
  const [owner] = await reader.select({ id: users.id }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), canBeTold, eq(orgMembers.role, 'owner')))
    .orderBy(asc(orgMembers.joined_at), asc(orgMembers.id)).limit(1);
  return owner?.id ?? null;
}

type Told = { userId: string; timezone: string; /** Today where they are. */ day: string; records: ReachedRecord[] };

/** The records in reach of the reminder now, under who is to be told about each, by the day it is where they are. */
async function reachedByPerson(reader: Reader, rule: Rule, now: Date): Promise<Told[]> {
  // Wide enough for every time zone; each person's own day decides below.
  const records = await recordsThatReachedDate(reader, rule, {
    from: calendarDayInZone('UTC', -DAYS_LATE - 1, now), to: calendarDayInZone('UTC', rule.days_before + 1, now),
  });
  if (records.length === 0) return [];
  const named = (record: ReachedRecord) => rule.recipient_field === null ? rule.recipient_user_id : record.person;
  const there = await reachable(reader, rule.org_id,
    [...records.map(named), rule.stand_in_user_id].filter((id): id is string => Boolean(id)));
  const standIn = rule.stand_in_user_id && there.has(rule.stand_in_user_id) ? rule.stand_in_user_id : await firstOwner(reader, rule.org_id);
  const byPerson = new Map<string, ReachedRecord[]>();
  for (const record of records) {
    const person = named(record);
    const userId = person && there.has(person) ? person : standIn;
    if (!userId) continue;
    const list = byPerson.get(userId);
    if (list) list.push(record); else byPerson.set(userId, [record]);
  }
  const told: Told[] = [];
  for (const [userId, all] of byPerson) {
    const timezone = await resolveViewerTimezone({ userId, orgId: rule.org_id, reader });
    const day = calendarDayInZone(timezone, 0, now);
    const from = plusDays(day, -DAYS_LATE), to = plusDays(day, rule.days_before);
    const inReach = all.filter(({ date }) => date >= from && date <= to);
    if (inReach.length > 0) told.push({ userId, timezone, day, records: inReach });
  }
  return told;
}

// ─── The notice ──────────────────────────────────────────────────────────────

function whenText(date: string, day: string): string {
  const days = Math.round((Date.parse(date) - Date.parse(day)) / DAY);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'was yesterday';
  return days > 0 ? `in ${days} days` : `was ${-days} days ago`;
}
const dayText = (date: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(date));

/** "Acme, Figma, Zoom and 4 more", as buildTaskNudgeDigest counts them. */
function nameList(names: string[]): string {
  const shown = names.slice(0, NAMES), more = names.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
const nameOf = ({ title }: ReachedRecord): string => cutStoredPreview(title.replace(/\s+/g, ' ').trim(), 80) || 'Untitled';

/** The words of a notice. The title, which an alert shows on a locked phone, names no record. */
export function reminderNotice(of: { collection: string; field: string; day: string; records: ReachedRecord[] }) {
  const first = of.records[0]!.date;
  const together = of.records.every(({ date }) => date === first);
  const names = of.records.map((record) => together ? nameOf(record) : `${nameOf(record)} (${whenText(record.date, of.day)})`);
  return {
    title: `${of.collection}, ${of.field}: ${together ? whenText(first, of.day) : `${of.records.length} dates`}`.slice(0, 200),
    // A notice's body is HTML.
    body: escapeHtmlText(`${nameList(names)}${together ? `: ${dayText(first)}` : ''}`),
  };
}

/** The app's list, showing the dates the notice is about. */
function listLink(slug: string, rule: Rule, records: ReachedRecord[]): string {
  const filters = [{ field: rule.date_field, operator: 'gte', value: records[0]!.date }, { field: rule.date_field, operator: 'lte', value: records.at(-1)!.date }];
  return `/modules/${encodeURIComponent(slug)}/${encodeURIComponent(rule.collection_key)}?${new URLSearchParams({
    filters: JSON.stringify(filters), sort: rule.date_field, direction: 'asc' })}`;
}

/** Of `told`, the records each person was not told about yet, and the people told something today already. */
async function notYetTold(tx: Tx, reminderId: string, told: Told[]) {
  const dates = told.flatMap(({ records }) => records.map(({ date }) => date)).sort();
  const people = sql`${appDateReminderMarks.user_id} = ANY(${sql.param(told.map(({ userId }) => userId))}::text[])`;
  const marks = await tx.select({ record: appDateReminderMarks.record_id, date: appDateReminderMarks.record_date, user: appDateReminderMarks.user_id })
    .from(appDateReminderMarks).where(and(eq(appDateReminderMarks.reminder_id, reminderId), people,
      gte(appDateReminderMarks.record_date, dates[0]!), lte(appDateReminderMarks.record_date, dates.at(-1)!)));
  const known = new Set(marks.map((mark) => `${mark.user} ${mark.record} ${mark.date}`));
  const days = await tx.selectDistinct({ user: appDateReminderMarks.user_id, day: appDateReminderMarks.told_on }).from(appDateReminderMarks)
    .where(and(eq(appDateReminderMarks.reminder_id, reminderId), people, isNotNull(appDateReminderMarks.told_on)));
  const toldOn = new Set(days.map(({ user, day }) => `${user} ${day}`));
  return told.map((person) => ({
    ...person,
    toldToday: toldOn.has(`${person.userId} ${person.day}`),
    records: person.records.filter(({ id, date }) => !known.has(`${person.userId} ${id} ${date}`)),
  }));
}

/** Tells everybody whom one reminder is due for now, once. Returns the notices made. */
async function sendReminder(id: string, now: Date) {
  return db.transaction(async (tx) => {
    const [at] = await tx.select({ org_id: appDateReminders.org_id, installation_id: appDateReminders.installation_id })
      .from(appDateReminders).where(eq(appDateReminders.id, id)).limit(1);
    if (!at) return [];
    // The app is held first, as every change of its records and settings does, then the reminder: a second
    // job, a merge and an app being turned off each come before this or after it.
    const [app] = await tx.select().from(moduleInstallations).where(and(eq(moduleInstallations.id, at.installation_id),
      eq(moduleInstallations.org_id, at.org_id), eq(moduleInstallations.is_enabled, true), eq(moduleInstallations.is_deleted, false))).for('share');
    if (!app) return [];
    const [rule] = await tx.select().from(appDateReminders).where(and(eq(appDateReminders.id, id), eq(appDateReminders.is_on, true))).for('no key update');
    if (!rule) return [];
    const [version] = await tx.select().from(moduleVersions).where(and(eq(moduleVersions.org_id, app.org_id),
      eq(moduleVersions.installation_id, app.id), eq(moduleVersions.is_active, true))).limit(1);
    if (!version) return [];
    const manifest = await verifyManifest(version);
    const { collection, date, missing } = look(rule, manifest);
    if (!collection || !date || missing.length > 0) return [];

    const morning = (await reachedByPerson(tx, rule, now)).filter(({ day, timezone }) => {
      const nine = instantOf(Date.parse(day) + HOUR * 3_600_000, timezone);
      return now.getTime() >= nine && nine >= rule.starts_at.getTime();
    });
    if (morning.length === 0) return [];
    const due = (await notYetTold(tx, rule.id, morning)).filter(({ toldToday, records }) => !toldToday && records.length > 0);
    // notification_reminder_unique: one notice for each reminder, person and day.
    const keyOf = ({ userId, day }: Told) => `app-date:${rule.id}:${userId}:${day}`;
    const made = await createNotificationsIfAllowed(due.map((person) => ({
      org_id: rule.org_id,
      user_id: person.userId,
      type: 'reminder' as const,
      ...reminderNotice({ collection: collection.name, field: date.label, day: person.day, records: person.records }),
      link: listLink(app.slug, rule, person.records),
      // named_app_id: shown only while the reader may open that app (native-mention-visibility.ts).
      metadata: { reminder_id: keyOf(person), named_app_id: app.id },
    })), { channel: 'calendar', bypassUserPreferences: true, onConflictDoNothing: true }, tx);
    const sent = new Set(made.map(({ metadata }) => (metadata as { reminder_id?: unknown }).reminder_id));
    const marks = due.filter((person) => sent.has(keyOf(person)))
      .flatMap(({ userId, day, records }) => records.map((record) => ({ record_id: record.id, record_date: record.date, user_id: userId, told_on: day })));
    if (marks.length > 0) {
      await tx.execute(sql`INSERT INTO app_date_reminder_marks (org_id, installation_id, reminder_id, record_id, record_date, user_id, told_on)
        SELECT ${rule.org_id}, ${app.id}, ${rule.id}, mark.record_id, mark.record_date, mark.user_id, mark.told_on
        FROM jsonb_to_recordset(${JSON.stringify(marks)}::jsonb) AS mark(record_id text, record_date date, user_id text, told_on date)`);
    }
    return made;
  });
}

/** One look at every reminder that is on (the `app-date-reminders` job). One that fails leaves the others alone and is tried again at the next look. */
export async function sendDueAppReminders(now = new Date()): Promise<void> {
  const waiting = await db.select({ id: appDateReminders.id }).from(appDateReminders)
    .innerJoin(moduleInstallations, and(eq(moduleInstallations.id, appDateReminders.installation_id), eq(moduleInstallations.org_id, appDateReminders.org_id)))
    .where(and(eq(appDateReminders.is_on, true), eq(moduleInstallations.is_enabled, true), eq(moduleInstallations.is_deleted, false)))
    .orderBy(asc(appDateReminders.id));
  for (const { id } of waiting) {
    try {
      for (const notice of await sendReminder(id, now)) emitToUser(notice.org_id, notice.user_id, 'notification:new', notice);
    } catch {
      console.warn(`[app-date-reminders] reminder ${logId(id)} could not be looked at; it is tried again`);
    }
  }
}

// ─── Settings ────────────────────────────────────────────────────────────────

export type AppDateReminderView = Omit<AppDateReminderInput, 'stand_in_user_id'> & {
  id: string;
  stand_in_user_id: string | null;
  is_on: boolean;
  /** What the app no longer has since an update. Not empty: the reminder has stopped. */
  missing: Array<'records' | 'date' | 'person' | 'choice'>;
  /** The chosen person, or the stand-in, left, is a guest now or is an AI. */
  recipient_gone: boolean;
  stand_in_gone: boolean;
  names_now: NamesNow;
};
export type NamesNow = { count: number; /** Of those, whose date the person was told about already. */ told: number; names: string[] };

/** What the reminder would name now. */
async function namesNow(tx: Tx, rule: Rule, reminderId: string | null, now: Date): Promise<NamesNow> {
  const told = await reachedByPerson(tx, rule, now);
  const records = told.flatMap((person) => person.records).sort((a, b) => a.date.localeCompare(b.date));
  const left = reminderId && told.length > 0 ? (await notYetTold(tx, reminderId, told)).reduce((sum, person) => sum + person.records.length, 0) : records.length;
  return { count: records.length, told: records.length - left, names: records.slice(0, NAMES).map(nameOf) };
}

const NOTHING: NamesNow = { count: 0, told: 0, names: [] };

async function toView(tx: Tx, rule: AppDateReminderRow, manifest: DeftModuleManifestV1, now: Date): Promise<AppDateReminderView> {
  const { missing } = look(rule, manifest);
  const there = await reachable(tx, rule.org_id, [rule.recipient_user_id, rule.stand_in_user_id].filter((id): id is string => id !== null));
  return {
    id: rule.id,
    collection_key: rule.collection_key, date_field: rule.date_field, days_before: rule.days_before,
    recipient_field: rule.recipient_field, recipient_user_id: rule.recipient_user_id, stand_in_user_id: rule.stand_in_user_id,
    skip_field: rule.skip_field, skip_value: rule.skip_value, is_on: rule.is_on,
    missing,
    recipient_gone: rule.recipient_field === null && !(rule.recipient_user_id && there.has(rule.recipient_user_id)),
    stand_in_gone: !(rule.stand_in_user_id && there.has(rule.stand_in_user_id)),
    names_now: missing.length > 0 ? NOTHING : await namesNow(tx, rule, rule.id, now),
  };
}

/** Refuses what the app, or the workspace, does not have. Says it in the app's own words. */
export async function checkAppDateReminder(reader: Reader, orgId: string, input: AppDateReminderInput, manifest: DeftModuleManifestV1): Promise<void> {
  if ((input.recipient_field === null) === (input.recipient_user_id === null)) refuse('Choose who to remind: a person, or a person field of the record.');
  if ((input.skip_field === null) !== (input.skip_value === null)) refuse('Choose both the field and its value, or neither.');
  const { missing } = look(input, manifest);
  if (missing.includes('records')) refuse('This app has no such records.');
  if (missing.includes('date')) refuse('Choose a date field of these records.');
  if (missing.includes('person')) refuse('Choose a field that holds one person.');
  if (missing.includes('choice')) refuse('Choose a choice field of these records and one of its values.');
  const people = [input.recipient_user_id, input.stand_in_user_id].filter((id): id is string => id !== null);
  const there = await reachable(reader, orgId, people);
  if (people.some((id) => !there.has(id))) refuse('Choose people who are in this workspace. Guests and agents can’t be reminded.');
}

const ruleOf = (app: { id: string }, orgId: string, input: AppDateReminderInput): Rule => ({ ...input, org_id: orgId, installation_id: app.id });

const FAMILIAR = { allowDisabledForAdmin: true };

function assertManager(actor: ModuleActor): void {
  if (actor.kind !== 'human' || (actor.role !== 'owner' && actor.role !== 'admin')) {
    throw new ModuleError('Only owners and admins can set reminders.', 'MODULE_ACCESS_DENIED', 403);
  }
}

export async function listAppDateReminders(actor: ModuleActor, slug: string, now = new Date()) {
  assertManager(actor);
  const app = await getModuleInstallation(actor, { slug }, FAMILIAR);
  const reminders = await db.transaction(async (tx) => {
    const rows = await tx.select().from(appDateReminders)
      .where(and(eq(appDateReminders.org_id, actor.org_id), eq(appDateReminders.installation_id, app.id)))
      .orderBy(asc(appDateReminders.created_at), asc(appDateReminders.id));
    const views: AppDateReminderView[] = [];
    for (const row of rows) views.push(await toView(tx, row, app.manifest, now));
    return views;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  // Whom a reminder can name.
  const people = await db.select({ id: users.id, name: users.name }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, actor.org_id), canBeTold)).orderBy(sql`lower(${users.name})`, asc(users.id));
  return { reminders, people, max: MAX_REMINDERS_PER_APP };
}

/** What a reminder that is not saved yet would name now. */
export async function previewAppDateReminder(actor: ModuleActor, slug: string, value: unknown, now = new Date()): Promise<NamesNow> {
  assertManager(actor);
  const input = AppDateReminderInputSchema.parse(value);
  const app = await getModuleInstallation(actor, { slug }, FAMILIAR);
  await checkAppDateReminder(db, actor.org_id, input, app.manifest);
  return db.transaction((tx) => namesNow(tx, ruleOf(app, actor.org_id, input), null, now), { accessMode: 'read only' });
}

/** Runs `change` for an owner or admin of now, with the app held. */
async function changing<T>(actor: ModuleActor, identifier: { slug: string } | { moduleId: string }, change: (tx: Tx, app: ModuleInstallationView) => Promise<T>): Promise<T> {
  assertManager(actor);
  return db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    return change(tx, await requireModuleInstallationWriteAccessWithExecutor(tx, actor, identifier));
  });
}

const audit = (tx: Tx, actor: ModuleActor, app: ModuleInstallationView, change: 'create' | 'update' | 'delete', id: string) =>
  insertAudit(tx, actor, { action: `module.reminder_${change}`, entityType: 'module_installation', entityId: app.id, metadata: { reminder_id: id } });

export async function createAppDateReminder(actor: ModuleActor, identifier: { slug: string } | { moduleId: string }, value: unknown): Promise<AppDateReminderView> {
  const input = AppDateReminderInputSchema.parse(value);
  return changing(actor, identifier, async (tx, app) => {
    await checkAppDateReminder(tx, actor.org_id, input, app.manifest);
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(appDateReminders)
      .where(and(eq(appDateReminders.org_id, actor.org_id), eq(appDateReminders.installation_id, app.id))) as [{ n: number }];
    if (n >= MAX_REMINDERS_PER_APP) refuse(`An app can have ${MAX_REMINDERS_PER_APP} reminders. Delete one to add another.`);
    const now = new Date();
    const [row] = await tx.insert(appDateReminders).values({ ...ruleOf(app, actor.org_id, input),
      starts_at: now, created_by: actor.actor_id, updated_by: actor.actor_id }).returning();
    await audit(tx, actor, app, 'create', row!.id);
    return toView(tx, row!, app.manifest, now);
  });
}

async function ownReminder(tx: Tx, orgId: string, app: ModuleInstallationView, id: string): Promise<AppDateReminderRow> {
  const [row] = await tx.select().from(appDateReminders).where(and(eq(appDateReminders.id, id), eq(appDateReminders.org_id, orgId),
    eq(appDateReminders.installation_id, app.id))).for('update');
  if (!row) throw new ModuleError('This reminder is no longer there.', 'MODULE_NOT_FOUND', 404);
  return row;
}

/** Saves a reminder's words anew, or turns it on or off. From then on it waits for the next 9:00. */
export async function updateAppDateReminder(actor: ModuleActor, slug: string, id: string, value: unknown): Promise<AppDateReminderView> {
  const change = z.union([z.strictObject({ is_on: z.boolean() }), AppDateReminderInputSchema]).parse(value);
  return changing(actor, { slug }, async (tx, app) => {
    const before = await ownReminder(tx, actor.org_id, app, id);
    if (!('is_on' in change)) {
      await checkAppDateReminder(tx, actor.org_id, change, app.manifest);
      // What people were told was about the other date.
      if (change.date_field !== before.date_field || change.collection_key !== before.collection_key) {
        await tx.delete(appDateReminderMarks).where(eq(appDateReminderMarks.reminder_id, id));
      }
    }
    const now = new Date();
    const [row] = await tx.update(appDateReminders).set({ ...change, starts_at: now, updated_by: actor.actor_id })
      .where(eq(appDateReminders.id, id)).returning();
    await audit(tx, actor, app, 'update', id);
    return toView(tx, row!, app.manifest, now);
  });
}

export async function deleteAppDateReminder(actor: ModuleActor, slug: string, id: string): Promise<void> {
  await changing(actor, { slug }, async (tx, app) => {
    await ownReminder(tx, actor.org_id, app, id);
    await tx.delete(appDateReminders).where(eq(appDateReminders.id, id));
    await audit(tx, actor, app, 'delete', id);
  });
}

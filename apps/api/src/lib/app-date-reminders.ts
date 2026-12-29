// "Vendors: 7 days before Renews on, remind the Owner. If there is none,
// remind Priya. Not when Status is Ended." (upgrade 0.3.0-preview.174.2)
//
// An owner or admin sets these in the settings of an installed app. A job
// looks every quarter hour while one is on (workers/index.ts). At 9:00 where a
// person is, it gives them one notice a day for each reminder, naming the
// records whose date came near and that they were not told about yet. Nothing
// is planned ahead: records, people, time zones and the app's fields are read
// as they are at that moment, so a changed date counts and a cleared one, an
// archived record or an app that is off says nothing.
//
// Each reminder keeps the time of its last finished look (looked_at). A person
// is told only when their 9:00 lies after it, and after the switching on, so
// lists are read only when it was 9:00 for somebody since, and what changes
// after 9:00 waits for the next morning. After a day without a server, or a
// look that failed, the notice comes late and says "was yesterday".
//
// A mark for each reminder, record, date and person is saved in one
// transaction with the notice, under a lock on the reminder, so that nobody
// is told twice and nobody is missed.
import { and, asc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { moduleInstallations, moduleRecords, moduleVersions, orgMembers, orgs, users } from '@deft/db/schema';
import { appDateReminderMarks, appDateReminders, type AppDateReminderRow } from '@deft/db/app-date-reminders';
import { ModuleFieldKeySchema, ModuleKeySchema, projectModuleRecordDisplayTitle, type DeftModuleManifest as DeftModuleManifestV1, type ModuleActor } from '@deft/shared/modules';
import { escapeHtmlText } from '@deft/shared';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { instantOf, wallClock } from './ics-series.js';
import { logId } from './log-metadata.js';
import { ModuleError } from './module-errors.js';
import { assertCurrentModuleManagerWithExecutor, getModuleInstallation, insertAudit, requireModuleInstallationWriteAccessWithExecutor,
  verifyManifest, type ModuleInstallationView } from './module-service.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { cutStoredPreview } from './preview-cut.js';
import { calendarDayInZone, chosenTimezone } from './task-dates.js';

type Tx = CoreDatabaseTransaction;
type Reader = Pick<typeof db, 'select'>;

export const MAX_REMINDERS_PER_APP = 10;
const MAX_DAYS_BEFORE = 30;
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
  days_before: z.number().int().min(0).max(MAX_DAYS_BEFORE),
  recipient_field: ModuleFieldKeySchema.nullable().default(null),
  recipient_user_id: UserIdSchema.nullable().default(null),
  stand_in_user_id: UserIdSchema,
  skip_field: ModuleFieldKeySchema.nullable().default(null),
  skip_value: z.string().min(1).max(200).nullable().default(null),
});
export type AppDateReminderInput = z.infer<typeof AppDateReminderInputSchema>;

/** The parts of a reminder that decide which records it names and whom it tells; a draft has no id yet. */
type Rule = Pick<AppDateReminderRow, 'org_id' | 'installation_id' | 'collection_key' | 'date_field' | 'days_before'
  | 'recipient_field' | 'recipient_user_id' | 'stand_in_user_id' | 'skip_field' | 'skip_value' | 'starts_at' | 'looked_at'>;

const refuse = (message: string): never => { throw new ModuleError(message, 'MODULE_VALIDATION_ERROR', 400); };

// ─── What the app's file has now ─────────────────────────────────────────────

/** What a reminder names, by the app's own words, and what of it the app no longer has. */
function look(rule: Pick<Rule, 'collection_key' | 'date_field' | 'recipient_field' | 'skip_field' | 'skip_value'>, manifest: DeftModuleManifestV1) {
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

export type ReachedRecord = {
  id: string;
  title: string | null;
  /** The record's values, when it has no stored title. */
  data: unknown;
  /** YYYY-MM-DD */
  date: string;
  /** Who is in the person field. */
  person: string | null;
  /** What the "not when" field holds. */
  choice: string | null;
};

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
  const value = (field: string | null) => field === null ? sql<null>`NULL::text` : sql<string | null>`${moduleRecords.data} ->> ${field}`;
  const rows = await reader.select({
    id: moduleRecords.id,
    title: moduleRecords.search_title,
    date,
    data: sql<unknown>`CASE WHEN COALESCE(${moduleRecords.search_title}, '') = '' THEN ${moduleRecords.data} END`,
    person: value(rule.recipient_field),
    choice: value(rule.skip_field),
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
const dayIn = (timezone: string, at: Date): string => new Date(wallClock(at.getTime(), timezone)).toISOString().slice(0, 10);

/** 9:00 on a day in a time zone. */
const nineOn = (timezone: string, day: string): number => instantOf(Date.parse(day) + HOUR * 3_600_000, timezone);
/** Today's 9:00 in a time zone, or 0 while it is still to come: nobody is told in the night, also not late. */
function thisMorning(timezone: string, now: Date): number {
  const nine = nineOn(timezone, dayIn(timezone, now));
  return nine <= now.getTime() ? nine : 0;
}

/** From when on a 9:00 counts for a reminder. */
const since = ({ starts_at, looked_at }: Pick<Rule, 'starts_at' | 'looked_at'>): number => Math.max(starts_at.getTime(), looked_at?.getTime() ?? 0);

// ─── Whom to tell ────────────────────────────────────────────────────────────

/** Of `ids`, the people who can be told, with their time zone: active in the workspace, not a guest and not an AI. */
async function reachable(reader: Reader, orgId: string, ids: Iterable<string>): Promise<Map<string, string>> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) return new Map();
  const rows = await reader.select({ id: users.id, own: users.timezone, workspace: orgs.timezone }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id)).innerJoin(orgs, eq(orgs.id, orgMembers.org_id))
    .where(and(eq(orgMembers.org_id, orgId), sql`${orgMembers.user_id} = ANY(${sql.param(asked)}::text[])`, canBeTold));
  return new Map(rows.map(({ id, own, workspace }) => [id, chosenTimezone(own, workspace)]));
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

type Told = { userId: string; /** Today where they are. */ day: string; records: ReachedRecord[] };

/**
 * The records in reach of the reminder now, under who is to be told about each,
 * by the day it is where they are. `atNine`: only for people whose 9:00 came
 * since the reminder's last look. A date that had passed before the reminder
 * was switched on, or more than two days ago, is not in reach. The last look
 * does not count here: it may have been for the 9:00 of another time zone.
 */
async function reachedByPerson(reader: Reader, rule: Rule, now: Date, atNine: boolean): Promise<Told[]> {
  // Wide enough for every time zone; each person's own day decides below.
  const records = await recordsThatReachedDate(reader, rule, {
    from: calendarDayInZone('UTC', -DAYS_LATE - 1, now), to: calendarDayInZone('UTC', rule.days_before + 1, now),
  });
  if (records.length === 0) return [];
  const named = (record: ReachedRecord) => rule.recipient_field === null ? rule.recipient_user_id : record.person;
  const there = await reachable(reader, rule.org_id,
    [...records.map(named), rule.stand_in_user_id].filter((id): id is string => Boolean(id)));
  const standIn = rule.stand_in_user_id && there.has(rule.stand_in_user_id) ? rule.stand_in_user_id : await firstOwner(reader, rule.org_id);
  if (standIn && !there.has(standIn)) for (const [id, timezone] of await reachable(reader, rule.org_id, [standIn])) there.set(id, timezone);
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
    const timezone = there.get(userId);
    if (!timezone) continue;
    if (atNine && thisMorning(timezone, now) <= since(rule)) continue;
    const day = dayIn(timezone, now);
    const from = [plusDays(day, -DAYS_LATE), dayIn(timezone, rule.starts_at)].sort().at(-1)!;
    const to = plusDays(day, rule.days_before);
    const inReach = all.filter(({ date }) => date >= from && date <= to);
    if (inReach.length > 0) told.push({ userId, day, records: inReach });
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
function nameList(shown: string[], count: number): string {
  const more = count - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
/** What a record is called, as its links are (module-service.ts). */
const nameIn = (manifest: DeftModuleManifestV1, collectionKey: string) => ({ id, title, data }: ReachedRecord): string => {
  let name = title;
  // Values that do not fit the app's file of now have no title to read.
  if (!name) try { name = projectModuleRecordDisplayTitle(manifest, collectionKey, data); } catch { name = null; }
  return cutStoredPreview((name ?? '').replace(/\s+/g, ' ').trim(), 80) || id;
};

/** The words of a notice. The title, which an alert shows on a locked phone, names no record. */
export function reminderNotice(of: { collection: string; field: string; day: string; records: ReachedRecord[]; nameOf: (record: ReachedRecord) => string }) {
  const first = of.records[0]!.date;
  const together = of.records.every(({ date }) => date === first);
  const names = of.records.slice(0, NAMES).map((record) => together ? of.nameOf(record) : `${of.nameOf(record)} (${whenText(record.date, of.day)})`);
  return {
    title: `${of.collection}, ${of.field}: ${together ? whenText(first, of.day) : `${of.records.length} dates`}`.slice(0, 200),
    // A notice's body is HTML.
    body: escapeHtmlText(`${nameList(names, of.records.length)}${together ? `: ${dayText(first)}` : ''}`),
  };
}

/** The app's list, showing the records the notice is about as far as its filters can say it: a filter leaves out a record without a value. */
function listLink(slug: string, rule: Rule, { userId, records }: Told): string {
  const filters = [
    { field: rule.date_field, operator: 'gte', value: records[0]!.date }, { field: rule.date_field, operator: 'lte', value: records.at(-1)!.date },
    ...(rule.recipient_field !== null && records.every(({ person }) => person === userId) ? [{ field: rule.recipient_field, operator: 'eq', value: userId }] : []),
    ...(rule.skip_field !== null && records.every(({ choice }) => choice) ? [{ field: rule.skip_field, operator: 'neq', value: rule.skip_value }] : []),
  ];
  return `/modules/${encodeURIComponent(slug)}/${encodeURIComponent(rule.collection_key)}?${new URLSearchParams({
    filters: JSON.stringify(filters), sort: rule.date_field, direction: 'asc' })}`;
}

/** Of `told`, the records each person was not told about yet, and the people told something today already. */
async function notYetTold(tx: Tx, reminderId: string, told: Told[]) {
  // Whatever was told on one of these days is about a date in this range, too.
  const days = told.map(({ day }) => day).sort();
  const marks = await tx.select({ record: appDateReminderMarks.record_id, date: appDateReminderMarks.record_date, user: appDateReminderMarks.user_id, day: appDateReminderMarks.told_on })
    .from(appDateReminderMarks).where(and(eq(appDateReminderMarks.reminder_id, reminderId),
      sql`${appDateReminderMarks.user_id} = ANY(${sql.param(told.map(({ userId }) => userId))}::text[])`,
      gte(appDateReminderMarks.record_date, plusDays(days[0]!, -DAYS_LATE)), lte(appDateReminderMarks.record_date, plusDays(days.at(-1)!, MAX_DAYS_BEFORE))));
  const known = new Set(marks.map((mark) => `${mark.user} ${mark.record} ${mark.date}`));
  const toldOn = new Set(marks.map(({ user, day }) => `${user} ${day}`));
  return told.map((person) => ({
    ...person,
    toldToday: toldOn.has(`${person.userId} ${person.day}`),
    records: person.records.filter(({ id, date }) => !known.has(`${person.userId} ${id} ${date}`)),
  }));
}

/** Tells everybody whom one reminder is due for now, once. `morning`: the latest 9:00 of today that somebody in the workspace had. Returns the notices made. */
async function sendReminder(id: string, now: Date, morning: number) {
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
    // Another job may have finished this look meanwhile.
    if (!rule || morning <= since(rule)) return [];
    const [version] = await tx.select().from(moduleVersions).where(and(eq(moduleVersions.org_id, app.org_id),
      eq(moduleVersions.installation_id, app.id), eq(moduleVersions.is_active, true))).limit(1);
    if (!version) return [];
    const manifest = await verifyManifest(version);
    const { collection, date, missing } = look(rule, manifest);
    // It goes with the notices and the marks: a look that fails is made again.
    await tx.update(appDateReminders).set({ looked_at: now, updated_at: rule.updated_at }).where(eq(appDateReminders.id, id));
    if (!collection || !date || missing.length > 0) return [];

    const reached = await reachedByPerson(tx, rule, now, true);
    if (reached.length === 0) return [];
    const due = (await notYetTold(tx, rule.id, reached)).filter(({ toldToday, records }) => !toldToday && records.length > 0);
    const nameOf = nameIn(manifest, rule.collection_key);
    // notification_reminder_unique: one notice for each reminder, person and day.
    const keyOf = ({ userId, day }: Told) => `app-date:${rule.id}:${userId}:${day}`;
    const made = await createNotificationsIfAllowed(due.map((person) => ({
      org_id: rule.org_id,
      user_id: person.userId,
      type: 'reminder' as const,
      ...reminderNotice({ collection: collection.name, field: date.label, day: person.day, records: person.records, nameOf }),
      link: listLink(app.slug, rule, person),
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

/** The latest 9:00 of today that somebody who can be told had, for each workspace. */
async function latestMornings(orgIds: string[], now: Date): Promise<Map<string, number>> {
  const rows = await db.selectDistinct({ org: orgMembers.org_id, own: users.timezone, workspace: orgs.timezone }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id)).innerJoin(orgs, eq(orgs.id, orgMembers.org_id))
    .where(and(sql`${orgMembers.org_id} = ANY(${sql.param(orgIds)}::text[])`, canBeTold));
  const inZone = new Map<string, number>(), last = new Map<string, number>();
  for (const { org, own, workspace } of rows) {
    const timezone = chosenTimezone(own, workspace);
    const morning = inZone.get(timezone) ?? thisMorning(timezone, now);
    inZone.set(timezone, morning);
    last.set(org, Math.max(morning, last.get(org) ?? 0));
  }
  return last;
}

/** One look at every reminder that is on (the `app-date-reminders` job). One that fails leaves the others alone and is tried again at the next look. */
export async function sendDueAppReminders(now = new Date()): Promise<void> {
  const on = await db.select({ id: appDateReminders.id, org_id: appDateReminders.org_id, starts_at: appDateReminders.starts_at, looked_at: appDateReminders.looked_at }).from(appDateReminders)
    .innerJoin(moduleInstallations, and(eq(moduleInstallations.id, appDateReminders.installation_id), eq(moduleInstallations.org_id, appDateReminders.org_id)))
    .where(and(eq(appDateReminders.is_on, true), eq(moduleInstallations.is_enabled, true), eq(moduleInstallations.is_deleted, false)))
    .orderBy(asc(appDateReminders.id));
  if (on.length === 0) return;
  // No list is read while it has not been 9:00 for anybody since the last look.
  const mornings = await latestMornings([...new Set(on.map(({ org_id }) => org_id))], now);
  for (const reminder of on) {
    const morning = mornings.get(reminder.org_id) ?? 0;
    if (morning <= since(reminder)) continue;
    try {
      const made = await sendReminder(reminder.id, now, morning);
      // Saved already: the Inbox has them, whether or not an open page hears of it.
      await emitVisibleNotifications(made).catch(() => console.warn('[app-date-reminders] open pages could not be told of new notices'));
    } catch {
      console.warn(`[app-date-reminders] reminder ${logId(reminder.id)} could not be looked at; it is tried again`);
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
async function namesNow(tx: Tx, rule: Rule, reminderId: string | null, manifest: DeftModuleManifestV1, now: Date): Promise<NamesNow> {
  const told = await reachedByPerson(tx, rule, now, false);
  const records = told.flatMap((person) => person.records).sort((a, b) => a.date.localeCompare(b.date));
  const left = reminderId && told.length > 0 ? (await notYetTold(tx, reminderId, told)).reduce((sum, person) => sum + person.records.length, 0) : records.length;
  return { count: records.length, told: records.length - left, names: records.slice(0, NAMES).map(nameIn(manifest, rule.collection_key)) };
}

const NOTHING: NamesNow = { count: 0, told: 0, names: [] };

async function toView(tx: Tx, rule: AppDateReminderRow, { manifest, enabled }: ModuleInstallationView, now: Date): Promise<AppDateReminderView> {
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
    // An app that is off shows no records.
    names_now: missing.length > 0 || !enabled ? NOTHING : await namesNow(tx, rule, rule.id, manifest, now),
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

const ruleOf = (app: { id: string }, orgId: string, input: AppDateReminderInput) => ({ ...input, org_id: orgId, installation_id: app.id });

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
    for (const row of rows) views.push(await toView(tx, row, app, now));
    return views;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  // Whom a reminder can name.
  const people = [...await reminderNames(db, actor.org_id)].map(([id, name]) => ({ id, name }));
  return { reminders, people, max: MAX_REMINDERS_PER_APP };
}

/** What a reminder that is not saved yet would name now. */
export async function previewAppDateReminder(actor: ModuleActor, slug: string, value: unknown, now = new Date()): Promise<NamesNow> {
  assertManager(actor);
  const input = AppDateReminderInputSchema.parse(value);
  const app = await getModuleInstallation(actor, { slug }, FAMILIAR);
  await checkAppDateReminder(db, actor.org_id, input, app.manifest);
  if (!app.enabled) return NOTHING;
  return db.transaction((tx) => namesNow(tx, { ...ruleOf(app, actor.org_id, input), starts_at: now, looked_at: null }, null, app.manifest, now), { accessMode: 'read only' });
}

/** Runs `change` for an owner or admin of now, with the app held. */
export async function changing<T>(actor: ModuleActor, identifier: { slug: string } | { moduleId: string }, change: (tx: Tx, app: ModuleInstallationView) => Promise<T>, options?: typeof FAMILIAR): Promise<T> {
  assertManager(actor);
  return db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    return change(tx, await requireModuleInstallationWriteAccessWithExecutor(tx, actor, identifier, options));
  });
}

const audit = (tx: Tx, actor: ModuleActor, app: ModuleInstallationView, change: 'create' | 'update' | 'delete', id: string) =>
  insertAudit(tx, actor, { action: `module.reminder_${change}`, entityType: 'module_installation', entityId: app.id, metadata: { reminder_id: id } });

export async function createAppDateReminder(actor: ModuleActor, identifier: { slug: string } | { moduleId: string }, value: unknown): Promise<AppDateReminderView> {
  const input = AppDateReminderInputSchema.parse(value);
  return changing(actor, identifier, (tx, app) => insertAppDateReminder(tx, actor, app, input));
}

/** Within `changing`. */
export async function insertAppDateReminder(tx: Tx, actor: ModuleActor, app: ModuleInstallationView, input: AppDateReminderInput): Promise<AppDateReminderView> {
  await checkAppDateReminder(tx, actor.org_id, input, app.manifest);
  const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(appDateReminders)
    .where(and(eq(appDateReminders.org_id, actor.org_id), eq(appDateReminders.installation_id, app.id))) as [{ n: number }];
  if (n >= MAX_REMINDERS_PER_APP) refuse(`An app can have ${MAX_REMINDERS_PER_APP} reminders. Delete one to add another.`);
  const now = new Date();
  const [row] = await tx.insert(appDateReminders).values({ ...ruleOf(app, actor.org_id, input),
    starts_at: now, created_by: actor.actor_id, updated_by: actor.actor_id }).returning();
  await audit(tx, actor, app, 'create', row!.id);
  return toView(tx, row!, app, now);
}

async function ownReminder(tx: Tx, orgId: string, app: ModuleInstallationView, id: string): Promise<AppDateReminderRow> {
  const [row] = await tx.select().from(appDateReminders).where(and(eq(appDateReminders.id, id), eq(appDateReminders.org_id, orgId),
    eq(appDateReminders.installation_id, app.id))).for('update');
  if (!row) throw new ModuleError('This reminder is no longer there.', 'MODULE_NOT_FOUND', 404);
  return row;
}

const GONE = { records: 'these records', date: 'its date field', person: 'its person field', choice: 'the choice it leaves out' } as const;

/** With fewer days before, whoever was told about a later date than it now reaches is told again when that date is near. */
async function forgetToldEarly(tx: Tx, id: string, daysBefore: number, now: Date): Promise<void> {
  const people = await tx.selectDistinct({ id: users.id, own: users.timezone, workspace: orgs.timezone }).from(appDateReminderMarks)
    .innerJoin(users, eq(users.id, appDateReminderMarks.user_id)).innerJoin(orgs, eq(orgs.id, appDateReminderMarks.org_id))
    .where(eq(appDateReminderMarks.reminder_id, id));
  const last = people.map((person) => ({ user_id: person.id, day: plusDays(dayIn(chosenTimezone(person.own, person.workspace), now), daysBefore) }));
  await tx.execute(sql`DELETE FROM app_date_reminder_marks told USING jsonb_to_recordset(${JSON.stringify(last)}::jsonb) AS reach(user_id text, day date)
    WHERE told.reminder_id = ${id} AND told.user_id = reach.user_id AND told.record_date > reach.day`);
}

/** Saves a reminder's words anew, or turns it on or off. From then on it waits for the next 9:00. */
export async function updateAppDateReminder(actor: ModuleActor, slug: string, id: string, value: unknown): Promise<AppDateReminderView> {
  const change = z.union([z.strictObject({ is_on: z.boolean() }), AppDateReminderInputSchema]).parse(value);
  return changing(actor, { slug }, async (tx, app) => {
    const before = await ownReminder(tx, actor.org_id, app, id);
    const now = new Date();
    if ('is_on' in change) {
      const { missing } = look(before, app.manifest);
      if (change.is_on && missing.length > 0) refuse(`This reminder cannot be switched on: the app no longer has ${missing.map((part) => GONE[part]).join(' and ')}. Edit it, or delete it.`);
    } else {
      await checkAppDateReminder(tx, actor.org_id, change, app.manifest);
      // What people were told was about the other date.
      if (change.date_field !== before.date_field || change.collection_key !== before.collection_key) {
        await tx.delete(appDateReminderMarks).where(eq(appDateReminderMarks.reminder_id, id));
      } else if (change.days_before < before.days_before) await forgetToldEarly(tx, id, change.days_before, now);
    }
    const [row] = await tx.update(appDateReminders).set({ ...change, starts_at: now, updated_by: actor.actor_id })
      .where(eq(appDateReminders.id, id)).returning();
    await audit(tx, actor, app, 'update', id);
    return toView(tx, row!, app, now);
  });
}

export async function deleteAppDateReminder(actor: ModuleActor, slug: string, id: string): Promise<void> {
  await changing(actor, { slug }, async (tx, app) => {
    await ownReminder(tx, actor.org_id, app, id);
    await tx.delete(appDateReminders).where(eq(appDateReminders.id, id));
    await audit(tx, actor, app, 'delete', id);
  }, FAMILIAR);
}

// ─── For agents and their proposals ──────────────────────────────────────────

/** What people in the workspace are called, by name; one whose name others have too, with their email address where a person reads it. */
export async function reminderNames(reader: Reader, orgId: string, readBy: 'person' | 'agent' = 'person'): Promise<Map<string, string>> {
  const rows = await reader.select({ id: users.id, name: users.name, email: users.email, alike: sql<number>`count(*) OVER (PARTITION BY lower(${users.name}))::int` })
    .from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id)).where(and(eq(orgMembers.org_id, orgId), canBeTold))
    .orderBy(sql`lower(${users.name})`, asc(users.id));
  return new Map(rows.map(({ id, name, email, alike }) => [id, readBy === 'person' && alike > 1 && email ? `${name} (${email})` : name]));
}

const daysText = (days: number, field: string): string => days === 0 ? `on the day of ${field}` : `${days} ${days === 1 ? 'day' : 'days'} before ${field}`;

/** "Vendors: 7 days before Renews on, remind the Owner. If there is none, remind Priya. Not when Status is Ended." Null once the app has not all of it. */
export function reminderSentence(input: AppDateReminderInput | AppDateReminderRow, manifest: DeftModuleManifestV1, names: ReadonlyMap<string, string>): string | null {
  const { collection, date, missing } = look(input, manifest);
  if (!collection || !date || missing.length > 0) return null;
  const field = (key: string) => collection.fields.find((candidate) => candidate.key === key)!;
  const name = (id: string | null) => names.get(id ?? '') ?? 'somebody who is gone';
  const skip = input.skip_field === null ? null : field(input.skip_field);
  const value = skip?.type === 'single_select' ? skip.options.find((option) => option.value === input.skip_value)?.label : undefined;
  return [
    `${collection.name}: ${daysText(input.days_before, date.label)}, remind ${input.recipient_field === null ? name(input.recipient_user_id) : `whoever is in ${field(input.recipient_field).label}`}.`,
    `If there is nobody, remind ${name(input.stand_in_user_id)}.`,
    ...(skip ? [`Not when ${skip.label} is ${value}.`] : []),
  ].join(' ');
}

/** The app has a saved reminder, on or off, with the same words. */
export async function hasSameReminder(reader: Reader, orgId: string, installationId: string, input: AppDateReminderInput): Promise<boolean> {
  const words = Object.keys(AppDateReminderInputSchema.shape) as Array<keyof AppDateReminderInput>;
  const [same] = await reader.select({ id: appDateReminders.id }).from(appDateReminders).where(and(eq(appDateReminders.org_id, orgId),
    eq(appDateReminders.installation_id, installationId), ...words.map((word) => sql`${appDateReminders[word]} IS NOT DISTINCT FROM ${input[word]}`))).limit(1);
  return same !== undefined;
}

/** The saved reminders of an app for an agent that may read it, in the words of its own tool (app-reminder-action.ts). */
export async function remindersForAgent(orgId: string, installationId: string, manifest: DeftModuleManifestV1) {
  const rows = await db.select().from(appDateReminders).where(and(eq(appDateReminders.org_id, orgId), eq(appDateReminders.installation_id, installationId)))
    .orderBy(asc(appDateReminders.created_at), asc(appDateReminders.id));
  const names = rows.length > 0 ? await reminderNames(db, orgId, 'agent') : new Map<string, string>();
  return rows.map((row) => {
    const summary = reminderSentence(row, manifest, names);
    return {
      collection_key: row.collection_key, date_field: row.date_field, days_before: row.days_before,
      person_field: row.recipient_field, person: row.recipient_user_id, stand_in: row.stand_in_user_id,
      skip_field: row.skip_field, skip_value: row.skip_value, is_on: row.is_on,
      // Stopped: the app no longer has one of its fields.
      stopped: summary === null, summary,
    };
  });
}

/**
 * What an update of the app stopped: the reminders that are on, miss something now and missed nothing in the file
 * before it, "Vendors: 7 days before Renews on". When that file cannot be read (null), all that miss something.
 */
export async function stoppedReminders(orgId: string, app: Pick<ModuleInstallationView, 'id' | 'manifest'>, before: DeftModuleManifestV1 | null): Promise<string[]> {
  const rows = await db.select().from(appDateReminders).where(and(eq(appDateReminders.org_id, orgId), eq(appDateReminders.installation_id, app.id), eq(appDateReminders.is_on, true)))
    .orderBy(asc(appDateReminders.created_at), asc(appDateReminders.id));
  return rows.filter((row) => look(row, app.manifest).missing.length > 0 && (before === null || look(row, before).missing.length === 0)).map((row) => {
    const { collection, date } = look(row, app.manifest);
    return `${collection?.name ?? row.collection_key}: ${daysText(row.days_before, date?.label ?? row.date_field)}`;
  });
}

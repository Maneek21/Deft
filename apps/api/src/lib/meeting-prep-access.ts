// Who reads a meeting prep. Its text, in the brief and in the copy in its
// notice, is written from messages and tasks and is given only while its reader
// can read every one of them. The stored rows stay as they are; this is asked
// at read time. A brief is judged by the sources of every run that names it
// (`output.evidence`), a notice by its own (`metadata.prep_sources`), or by its
// run where it has none.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { automationRuns, messages, orgMembers, projects, tasks } from '@deft/db/schema';
import { db } from './db.js';
import { readableSpaceSql } from './space-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';

type Reader = Pick<typeof db, 'select'>;
/** A notice, or the attention item made from it. */
type Row = { org_id: string; user_id: string; type?: string; kind?: string; title: string | null; body: string | null; metadata: unknown };

export const MEETING_PREP_UNAVAILABLE = 'This meeting prep is no longer available.';

/** The ids in a list of sources (ids, or a run's evidence), or null when they are not all known. */
function prepSourceIds(sources: unknown): string[] | null {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  const ids = sources.map((item) => (typeof item === 'string' ? item : (item as { source_id?: unknown } | null)?.source_id));
  return ids.every((id): id is string => typeof id === 'string' && /^(event|message|task):./.test(id)) ? [...new Set(ids)] : null;
}

/** For each list of sources: whether `userId` is an active member and can read every message and task in it now. One that is not known is not readable. */
export async function readablePrepSources(userId: string, orgId: string, lists: unknown[], reader: Reader = db): Promise<boolean[]> {
  if (lists.length === 0) return [];
  const [member] = await reader.select({ id: orgMembers.id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).limit(1);
  if (!member) return lists.map(() => false);
  const known = lists.map(prepSourceIds);
  const named = (kind: string) => [...new Set(known.flatMap((ids) => ids ?? [])
    .filter((id) => id.startsWith(`${kind}:`)).map((id) => id.slice(kind.length + 1)))];
  const messageIds = named('message');
  const taskIds = named('task');
  const readable = new Set<string>();
  if (messageIds.length > 0) {
    for (const { id } of await reader.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.org_id, orgId), eq(messages.is_deleted, false), inArray(messages.id, messageIds),
        readableSpaceSql(userId, messages.space_id, messages.org_id)))) readable.add(`message:${id}`);
  }
  if (taskIds.length > 0) {
    for (const { id } of await reader.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), inArray(tasks.id, taskIds),
        visibleTaskCondition(userId)))) readable.add(`task:${id}`);
  }
  return known.map((ids) => ids !== null && ids.every((id) => id.startsWith('event:') || readable.has(id)));
}

/** What a prep's notice is judged by: its own sources, or its run; `made` is when the app made the notice, by the clock that writes `started_at`. */
type By = { sources: unknown } | { run: string; made: Date };

/** Null for a prep's notice from before runs, whose sources nothing names; undefined for every other row. */
function judgedBy({ metadata, title, type, kind }: Row): By | null | undefined {
  const { event_id: event, automation_run_id: run, prep_sources: sources, delivery_policy: policy } = (metadata ?? {}) as Record<string, unknown>;
  if (event == null) return undefined;
  if (sources !== undefined) return { sources };
  if (run != null) return { run: String(run), made: new Date(String((policy as { evaluated_at?: unknown } | null | undefined)?.evaluated_at)) };
  return (type ?? kind) === 'system' && title?.startsWith('Meeting prep: ') ? null : undefined;
}

/**
 * `rows` for their readers (each row's `user_id`): the notice of a meeting prep
 * its reader can't read now says so instead of its text; every other row is
 * returned as it is.
 */
export async function withoutUnreadablePreps<T extends Row>(rows: readonly T[], reader: Reader = db): Promise<T[]> {
  const shown = [...rows];
  const byReader = new Map<string, Array<{ at: number; by: By }>>();
  rows.forEach((row, at) => {
    const by = judgedBy(row);
    if (by === undefined) return;
    const { prep_sources: _sources, ...metadata } = row.metadata as Record<string, unknown>;
    shown[at] = { ...row, body: MEETING_PREP_UNAVAILABLE, metadata };
    if (by === null) return;
    const key = `${row.org_id}\u0000${row.user_id}`;
    byReader.set(key, [...(byReader.get(key) ?? []), { at, by }]);
  });
  for (const preps of byReader.values()) {
    const { org_id: orgId, user_id: userId } = rows[preps[0]!.at]!;
    const runIds = [...new Set(preps.flatMap(({ by }) => ('run' in by ? [by.run] : [])))];
    const runs = runIds.length === 0 ? [] : await reader.select({ id: automationRuns.id, started: automationRuns.started_at, evidence: sql<unknown>`${automationRuns.output}->'evidence'` })
      .from(automationRuns).where(and(eq(automationRuns.org_id, orgId), eq(automationRuns.user_id, userId),
        eq(automationRuns.kind, 'meeting_prep'), inArray(automationRuns.id, runIds)));
    // A run that began again after the notice has the sources of a later text.
    const readable = await readablePrepSources(userId, orgId, preps.map(({ by }) => ('run' in by
      ? runs.find(({ id, started }) => id === by.run && started && started <= by.made)?.evidence : by.sources)), reader);
    preps.forEach(({ at }, index) => { if (readable[index]) shown[at] = rows[at]!; });
  }
  return shown;
}

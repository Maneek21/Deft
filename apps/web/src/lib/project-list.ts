'use client';

// The projects of the person signed in, one stored list for the side menu and
// the Tasks page (GET /api/projects). Each project carries its newest update
// and whether this person may post one, so opening a board asks once.

import { useEffect } from 'react';
import useSWR, { mutate as swrMutate } from 'swr';
import type { ProjectHealth } from '@deft/shared/project-health';
import { api } from '@/lib/api';
import { onProjectChange } from './project-changes';
import { getActiveSessionCacheScope, sessionSWRKey, sessionSWRPath } from './session-cache';
import { onSessionEnd } from './session-local-data';
import { onBoardsForgotten } from './task-board-memory';

type SessionScope = string | null | undefined;
export type ListedProject = {
  id: string; name: string; prefix: string; color: string | null; description: string | null; lead_id: string | null;
  task_counter: number; total_tasks: number; done_tasks: number;
  /** False where a guest sees the project only through a task (the API refuses a new one). */
  can_add_tasks?: boolean;
  /** Both absent from a server older than this page. */
  newest_update?: { id: string; health: ProjectHealth; note: string; created_at: string; edited_at: string | null; author_id: string | null; author_name: string } | null;
  can_post_update?: boolean;
};
export type HealthMark = { project_id: string; health: ProjectHealth; created_at: string; edited_at?: string | null };

const listKey = (scope: SessionScope) => sessionSWRKey(scope ?? null, '/api/projects');

/** What was read this lately still counts for a part that opens beside the one that read it. */
const RECENT_MS = 2000;
type Read = { key: string; began: number; done: boolean; rows: Promise<ListedProject[]> };
let last: Read | null = null;
/** The parts on the screen that show the list. */
let showing = 0;
// A read that began before a change can lack it: nobody joins it afterwards.
onProjectChange(() => { last = null; });
onBoardsForgotten(() => { last = null; });
onSessionEnd(() => { last = null; });

async function askRows(path: string): Promise<ListedProject[]> {
  const res = await api.get(path);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const rows: unknown = await res.json();
  return Array.isArray(rows) ? rows as ListedProject[] : [];
}

function readRows(key: string, recent: boolean): Promise<ListedProject[]> {
  if (last?.key === key && (!last.done || (recent && Date.now() - last.began < RECENT_MS))) return last.rows;
  const read: Read = { key, began: Date.now(), done: false, rows: askRows(sessionSWRPath(key)) };
  last = read;
  read.rows.then(() => { read.done = true; }, () => { if (last === read) last = null; });
  return read.rows;
}

/** Reads the list for every part that shows it. `recent`: one read a moment ago will do. Throws when it can't be read. */
export async function readProjectList(scope: SessionScope, recent = false): Promise<ListedProject[]> {
  const key = listKey(scope);
  // Without a session to keep it for, it is read and not stored.
  if (!key) return askRows('/api/projects');
  const rows = readRows(key, recent);
  await swrMutate(key, rows, { revalidate: false });
  return rows;
}

/** The same after a change made here: a read already on its way does not count. */
export function readProjectListAgain(scope: SessionScope): Promise<ListedProject[]> {
  last = null;
  return readProjectList(scope);
}

/** Changes the stored list at once, until it is read again. */
export function changeProjectList(scope: SessionScope, change: (rows: ListedProject[]) => ListedProject[]): void {
  void swrMutate<ListedProject[]>(listKey(scope), (rows) => rows && change(rows), { revalidate: false });
}

let looked = 0;
/** Back at this window: asks for the marks alone, and for the list when one of them is another. */
async function lookAgain(scope: SessionScope, key: string, rows: readonly ListedProject[]): Promise<void> {
  if (Date.now() - looked < 5000) return;
  looked = Date.now();
  const res = await api.get('/api/project-health');
  const marks = res.ok ? (await res.json() as { projects?: HealthMark[] } | null)?.projects : null;
  if (!Array.isArray(marks) || scope !== getActiveSessionCacheScope()) return;
  const said = (mark: HealthMark) => [mark.project_id, mark.health, mark.created_at, mark.edited_at ?? ''].join(' ');
  if (marks.map(said).sort().join('\n') !== marksOf(rows).map(said).sort().join('\n')) await readProjectListAgain(scope);
}

/** The marks of a list that brings them. */
export function marksOf(rows: readonly ListedProject[]): HealthMark[] {
  return rows.flatMap(({ id, newest_update: update }) => (update ? [{ project_id: id, health: update.health, created_at: update.created_at, edited_at: update.edited_at }] : []));
}

/** The stored list, read when nobody has just done so. After a lost connection the app's frame asks for it (announceProjectsAgain). */
export function useProjectList(scope: SessionScope): { projects: ListedProject[] | undefined; failed: boolean; olderServer: boolean } {
  const key = listKey(scope);
  const { data, error } = useSWR<ListedProject[]>(key, (asked: string) => readRows(asked, true), { revalidateOnFocus: false, revalidateOnReconnect: false });
  const olderServer = Boolean(data?.length) && data!.every((project) => project.can_post_update === undefined);
  useEffect(() => {
    showing += 1;
    // Whoever comes back later reads for themself.
    return () => { showing -= 1; if (showing === 0) last = null; };
  }, []);
  useEffect(() => {
    if (!key || !data?.length || olderServer) return;
    const back = () => { if (document.visibilityState !== 'hidden') void lookAgain(scope, key, data).catch(() => undefined); };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, [scope, key, data, olderServer]);
  return { projects: data, failed: Boolean(error) && !data, olderServer };
}

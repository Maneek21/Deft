// Download links for files in drives (API: apps/api/src/routes/drive-file-links.ts):
// the shapes it answers, the keys, and what the page outside the app
// (/f/link) asks. A link is `/f/link#<token>`: browsers never send what is
// after `#` to a server, and the token reaches the API in a POST body.
import { driveFileKey } from './drive-files';
import { sessionSWRKey } from './session-cache';
import type { WorkspaceDocumentLink } from './document-outside-links';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export const FILE_LINK_DAYS = [1, 7, 30, 90] as const;
export type FileLinkDays = (typeof FILE_LINK_DAYS)[number];
export const FILE_LINK_DAY_OPTIONS = FILE_LINK_DAYS.map((days) => ({ value: String(days), label: days === 1 ? '1 day' : `${days} days` }));

export const fileLinksKey = (fileId: string) => `${driveFileKey(fileId)}/links`;
export const WORKSPACE_FILE_LINKS_PATH = '/api/file-links';
/** useSWRInfinite's keys for Settings → Links outside: newest first, each page after the last one's `next`. The page shows links to docs too, and asks for them. */
export function workspaceFileLinkPages(scope: string | null) {
  return (index: number, previous: WorkspaceFileLinks | null) => {
    if (index > 0 && !previous?.next) return null;
    return sessionSWRKey(scope, `${WORKSPACE_FILE_LINKS_PATH}?documents=1${index === 0 ? '' : `&after=${encodeURIComponent(previous!.next!)}`}`);
  };
}

type LinkBase = {
  id: string; created_by_name: string | null; created_at: string; expires_at: string;
  download_count: number; last_downloaded_at: string | null;
  /** False while its maker is here and can't share the file, while a kept one's file is in another drive, while the file is in the trash or blocked, or while links are off for the workspace. */
  works: boolean;
} & KeptLink;
/** `kept`: it stands on its own, since its maker left. `maker_left`: and they are not back. `moved`: what it leads to is in another drive now. */
export type KeptLink = { kept?: boolean; maker_left?: boolean; moved?: boolean };
type MadeBy = KeptLink & { created_by_name: string | null };
export const linkMaker = (link: MadeBy) => `${link.created_by_name ?? 'someone'}${link.maker_left ? ' (left)' : ''}`;
/** Said beside a link that stopped although its file or doc is there for the reader: its maker lost the right to share it, or, once they left, it was moved. */
export function whyNotWorking(link: MadeBy, what: 'file' | 'doc' = 'file'): string {
  if (link.moved) return `Doesn’t work now: this ${what} was moved to another drive.`;
  if (link.kept) return 'Doesn’t work now.';
  return `Doesn’t work now: ${link.created_by_name ?? 'someone'} can no longer share this ${what}.`;
}
export type FileLink = LinkBase & { version_number: number; current_version: boolean };
export type FileLinks = { enabled: boolean; links: FileLink[] };
/** No id and name: the reader can't open the file. `in_trash`: it is in the trash of a drive they can edit. */
export type WorkspaceFileLink = LinkBase & { kind?: 'file'; file_id: string | null; file_name: string | null; in_trash: boolean };
export type WorkspaceFileLinks = { enabled: boolean; links: Array<WorkspaceFileLink | WorkspaceDocumentLink>; next: string | null };
export type MadeFileLink = { link: { id: string; expires_at: string }; path: string };

export function downloadsLabel(link: Pick<LinkBase, 'download_count' | 'last_downloaded_at'>, relative: (iso: string) => string): string {
  if (link.download_count === 0) return 'Not downloaded yet';
  const when = link.last_downloaded_at ? relative(link.last_downloaded_at) : null;
  if (link.download_count === 1) return when ? `Downloaded once, ${when}` : 'Downloaded once';
  return `Downloaded ${link.download_count} times${when ? `, last ${when}` : ''}`;
}

// ---------------------------------------------------------------------------
// Outside the app

export type OutsideFile = { workspace_name: string; file_name: string; size_bytes: number; expires_at: string };
export type OutsideRefusal = { ok: false; gone: boolean; message: string };

export const readFileLinkToken = (hash: string): string | null => hash.replace(/^#/, '').trim() || null;

/** One POST with the token in its body: no session, no cookie, no referrer. */
export function send(path: string, token: string, signal?: AbortSignal, more: Record<string, number> = {}): Promise<Response> {
  return fetch(`${API_URL}/api/file-links/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...more }),
    credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
  });
}

export async function refusal(res: Response, paused = 'Downloads are paused for now. Try again later.'): Promise<OutsideRefusal> {
  const { status } = res;
  // Read whatever the status: an answer nobody reads keeps its request open.
  const code = (await res.json().catch(() => null) as { code?: unknown } | null)?.code;
  // 404: it doesn't work any more. 400 and 413: what is after `#` was never a link of ours.
  if (status === 404 || status === 400 || status === 413) return { ok: false, gone: true, message: '' };
  if (status === 429) return { ok: false, gone: false, message: 'Too many tries. Wait a minute, then try again.' };
  if (code === 'BUSY') return { ok: false, gone: false, message: 'Too many downloads are running. Try again in a moment.' };
  // A paused workspace: a try in a moment won't help.
  if (code === 'PAUSED') return { ok: false, gone: false, message: paused };
  return { ok: false, gone: false, message: 'Something went wrong. Try again in a moment.' };
}
export const unreachable: OutsideRefusal = { ok: false, gone: false, message: 'Could not reach the server. Check your connection and try again.' };

export async function openOutsideFile(token: string, signal?: AbortSignal): Promise<{ ok: true; file: OutsideFile } | OutsideRefusal> {
  try {
    const res = await send('open', token, signal);
    return res.ok ? { ok: true, file: await res.json() as OutsideFile } : await refusal(res);
  } catch {
    return unreachable;
  }
}

/** The file's bytes, always as application/octet-stream, so the browser saves them and never shows them here. */
export async function fetchOutsideFile(token: string, signal: AbortSignal): Promise<{ ok: true; blob: Blob } | OutsideRefusal> {
  try {
    const res = await send('download', token, signal);
    return res.ok ? { ok: true, blob: new Blob([await res.arrayBuffer()], { type: 'application/octet-stream' }) } : await refusal(res);
  } catch {
    return unreachable;
  }
}

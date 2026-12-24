// Links to a copy of a doc (API: apps/api/src/routes/document-outside-links.ts):
// the shapes it answers, the keys and words, and what the page outside the app
// (/d-shared) asks. They work as links to files do (file-links.ts): the token
// is after `#` and reaches the API in a POST body.
import { documentKey, type SessionScope } from '@/components/documents/document-keys';
import { refusal, send, unreachable, type KeptLink, type OutsideRefusal } from './file-links';

/** A block or a piece of text of a copy (apps/api/src/lib/document-outside-copy.ts): never an id, and a `leftOut` where something of the workspace was. */
export type OutsideNode = {
  type: string; attrs?: Record<string, string | number | boolean>; text?: string;
  marks?: Array<{ type: string; href?: string }>; content?: OutsideNode[];
};
export type OutsideDocumentPage = { workspace_name: string; title: string; content: OutsideNode; expires_at: string };
export type LeftOut = { kind: string; count: number };
export type DocumentCopyPreview = { page: Omit<OutsideDocumentPage, 'expires_at'>; images: string[]; left_out: LeftOut[]; fingerprint: string };

export type DocumentLink = {
  id: string; created_by_name: string | null; created_at: string; expires_at: string; copied_at: string;
  open_count: number; last_opened_at: string | null;
  /** False while its maker is here and can't share the doc, while a kept one's doc is in another drive, while the doc is in the trash, or while links are off for the workspace. */
  works: boolean;
} & KeptLink;
export type DocumentLinks = { enabled: boolean; links: DocumentLink[] };
/** In Settings, Links outside. No id and title: the reader can't open the doc. */
export type WorkspaceDocumentLink = DocumentLink & { kind: 'document'; document_id: string | null; document_title: string | null; in_trash: boolean };

export const documentLinksPath = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/outside-links`;
export const documentLinksKey = (scope: SessionScope, documentId: string) => {
  const key = documentKey(scope, documentId);
  return key === null ? null : `${key}/outside-links`;
};

export function opensLabel(link: Pick<DocumentLink, 'open_count' | 'last_opened_at'>, relative: (iso: string) => string): string {
  if (link.open_count === 0) return 'Not opened yet';
  const when = link.last_opened_at ? relative(link.last_opened_at) : null;
  if (link.open_count === 1) return when ? `Opened once, ${when}` : 'Opened once';
  return `Opened ${link.open_count} times${when ? `, last ${when}` : ''}`;
}

/** What a copy shows where something was left out. */
export const NOT_IN_COPY = 'Not part of this copy';

const LEFT_OUT: Record<string, [one: string, many: string]> = {
  task: ['task', 'tasks'], document: ['doc', 'docs'], file: ['file', 'files'], task_view: ['live task view', 'live task views'],
  message: ['chat message', 'chat messages'], knowledge: ['Knowledge page', 'Knowledge pages'], link: ['link into the workspace', 'links into the workspace'],
  image: ['image that can’t be shown outside', 'images that can’t be shown outside'], outside_image: ['image from another site', 'images from other sites'],
  address: ['link that isn’t a web address. Its words stay.', 'links that aren’t web addresses. Their words stay.'],
};
/** One line of the preview's list. */
export function leftOutLabel({ kind, count }: LeftOut): string {
  const [one, many] = LEFT_OUT[kind] ?? ['other block', 'other blocks'];
  return `${count} ${count === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// Outside the app

export async function openOutsideDocument(token: string, signal?: AbortSignal): Promise<{ ok: true; page: OutsideDocumentPage } | OutsideRefusal> {
  try {
    const res = await send('document', token, signal);
    return res.ok ? { ok: true, page: await res.json() as OutsideDocumentPage } : await refusal(res, 'This page is paused for now. Try again later.');
  } catch {
    return unreachable;
  }
}

/** The bytes of a picture, or null. */
export type LoadImage = (image: number, signal: AbortSignal) => Promise<Blob | null>;

const PICTURES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** An answer as a picture: only the four kinds a browser runs nothing of. */
export async function pictureOf(res: Response): Promise<Blob | null> {
  const type = res.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  const bytes = await res.arrayBuffer();
  return res.ok && PICTURES.includes(type) ? new Blob([bytes], { type }) : null;
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** `load`, at most `most` at a time; the others wait their turn. */
export function atMost(most: number, load: LoadImage): LoadImage {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (image, signal) => {
    while (running >= most) await new Promise<void>((resolve) => { waiting.push(resolve); });
    running += 1;
    try {
      return signal.aborted ? null : await load(image, signal);
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

/** The pictures of a link's copy, at most two at a time, as many as the API sends one address. When it is busy it is asked again. */
export const outsideImages = (token: string): LoadImage => atMost(2, async (image, signal) => {
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt += 1) {
    try {
      const res = await send('document-image', token, signal, { image });
      if (res.status !== 503 && res.status !== 429) return await pictureOf(res);
      await res.arrayBuffer();
    } catch { /* no connection: tried again below */ }
    await pause(1000 * (attempt + 1), signal);
  }
  return null;
});

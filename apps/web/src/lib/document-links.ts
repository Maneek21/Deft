// Document links pasted into a message (plan Task U14; design 3.5). A
// message whose text links one of this workspace's documents, `/d/<id>`
// absolute on this origin or relative, gets that document's card under it.
// The ids found here are only ever looked up through the viewer-scoped card
// endpoint (POST /api/documents/cards), which answers null for a document the
// viewer can't open (rule C4): finding an id here reveals nothing.

const DOCUMENT_PATH = /\/d\/([A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
/** What may stand right before a relative `/d/…`: the start, a space, a quote, a bracket, `=` or `>` (an attribute or a tag). */
const RELATIVE_BOUNDARY = /[\s"'(<>[{=,;]/;
/** What may not stand right before an absolute origin: anything that would make it part of a longer URL. */
const ORIGIN_JOINED = /[A-Za-z0-9./:@+_~%-]/;

/** Document ids linked in `text`: `${origin}/d/<id>` or a relative `/d/<id>`, other origins ignored, in order, unique, at most `max` (3). */
export function documentIdsInText(text: string, origin: string, max = 3): string[] {
  const ids: string[] = [];
  if (!text || max <= 0) return ids;
  const base = origin.replace(/\/+$/, '').toLowerCase();
  for (const match of text.matchAll(DOCUMENT_PATH)) {
    const at = match.index ?? 0;
    const id = match[1]!;
    if (ids.includes(id)) continue;
    const before = at === 0 ? '' : text[at - 1]!;
    let ours = before === '' || RELATIVE_BOUNDARY.test(before);
    if (!ours && base && at >= base.length && text.slice(at - base.length, at).toLowerCase() === base) {
      const start = at - base.length;
      ours = start === 0 || !ORIGIN_JOINED.test(text[start - 1]!);
    }
    if (!ours) continue;
    ids.push(id);
    if (ids.length >= max) break;
  }
  return ids;
}

/**
 * A message's link previews without the ones its document cards already
 * show (DOCS-UI final review I4): a same-origin `/d/<id>` URL whose id is in
 * `cardIds` (the cards drawn under the message) gets only the card, not also
 * the server's generic "Deft" preview. Other previews, another origin's
 * included, are kept as they are, in order.
 */
export function withoutDocumentCardPreviews<T extends { url: string }>(previews: readonly T[], cardIds: readonly string[], origin: string): T[] {
  if (cardIds.length === 0 || !origin) return [...previews];
  const base = origin.replace(/\/+$/, '').toLowerCase();
  return previews.filter((preview) => {
    const url = typeof preview.url === 'string' ? preview.url.trim() : '';
    if (!url.toLowerCase().startsWith(`${base}/d/`)) return true;
    const [id] = documentIdsInText(url, origin, 1);
    return !(id && cardIds.includes(id));
  });
}

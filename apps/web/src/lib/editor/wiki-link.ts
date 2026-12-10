// Pure helpers for `[[` inline document linking, sub-page creation, and
// Cmd/Ctrl+K inline link normalization (no React/DOM imports; unit-tested).

import type { JSONContent } from '@tiptap/core';
import type { PaletteDocument } from '@/lib/palette-documents';

export type WikiLinkItem =
  | { kind: 'doc'; id: string; title: string; icon: string | null; href: string }
  | { kind: 'create'; title: string };

const MAX_WIKI_DOCS = 8;
const MAX_TITLE_LENGTH = 500;
const ALLOWED_URL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);
const BARE_DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[/?#].*)?$/i;

/**
 * Extracts a safe internal document href (`/d/<id>` with optional query/hash),
 * or null for external URLs, protocol-relative URLs, or other paths.
 */
export function parseInternalDocumentHref(href: unknown): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith('/d/') || trimmed.startsWith('//')) return null;
  const rest = trimmed.slice(3);
  const end = rest.search(/[/?#]/);
  const rawId = end === -1 ? rest : rest.slice(0, end);
  if (!rawId) return null;
  if (end !== -1 && rest[end] === '/') {
    const after = rest.slice(end + 1);
    if (after && !after.startsWith('?') && !after.startsWith('#')) return null;
  }
  try {
    const decoded = decodeURIComponent(rawId);
    if (!decoded || decoded.includes('/')) return null;
  } catch {
    return null;
  }
  return trimmed;
}

/** Parses `GET /api/documents/recent` into `PaletteDocument[]`. */
export function parseRecentDocuments(data: unknown, max = MAX_WIKI_DOCS): PaletteDocument[] {
  if (!data || typeof data !== 'object') return [];
  const raw = (data as { documents?: unknown }).documents;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PaletteDocument[] = [];
  for (const row of raw) {
    if (out.length >= max) break;
    if (!row || typeof row !== 'object') continue;
    const { id, title, icon } = row as Record<string, unknown>;
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: typeof title === 'string' && title.trim() ? title.trim() : 'Untitled',
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : null,
      href: `/d/${encodeURIComponent(id)}`,
    });
  }
  return out;
}

/**
 * Builds the ordered list of `[[` popup options: existing matching documents
 * (deduped, excluding the current document), followed by a "Create sub-page"
 * action whenever `query` is non-empty and sub-page creation is permitted.
 */
export function buildWikiLinkItems(input: {
  docs: readonly PaletteDocument[];
  query: string;
  currentDocumentId: string;
  canCreateSubpage: boolean;
}): WikiLinkItem[] {
  const seen = new Set<string>([input.currentDocumentId]);
  const items: WikiLinkItem[] = [];
  for (const doc of input.docs) {
    if (items.length >= MAX_WIKI_DOCS) break;
    if (!doc.id || seen.has(doc.id)) continue;
    seen.add(doc.id);
    items.push({
      kind: 'doc',
      id: doc.id,
      title: doc.title.trim() || 'Untitled',
      icon: doc.icon,
      href: doc.href,
    });
  }
  const trimmed = input.query.trim().slice(0, MAX_TITLE_LENGTH);
  if (input.canCreateSubpage && trimmed.length > 0) {
    items.push({ kind: 'create', title: trimmed });
  }
  return items;
}

/**
 * Resolves the effective loading state and visible items for the `[[` popup
 * across TipTap 3.32's suggestion lifecycle (`onBeforeStart`/`onStart`/
 * `onBeforeUpdate`/`onUpdate`), where `onStart` and the pre-fetch `onUpdate`
 * fire with `props.loading === true` before `items()` starts.
 */
export function resolveWikiLinkPopupState(input: {
  suggestionLoading: boolean;
  hintLoading?: boolean;
  hasPendingRequest: boolean;
  query: string;
  items: readonly WikiLinkItem[];
  currentDocumentId: string;
  canCreateSubpage: boolean;
}): { loading: boolean; items: WikiLinkItem[] } {
  const loading = Boolean(input.hintLoading || input.suggestionLoading || input.hasPendingRequest);
  if (loading) {
    return {
      loading: true,
      items: buildWikiLinkItems({
        docs: [],
        query: input.query,
        currentDocumentId: input.currentDocumentId,
        canCreateSubpage: input.canCreateSubpage,
      }),
    };
  }
  return { loading: false, items: [...input.items] };
}

/** TipTap JSON content inserted when a `[[` item is chosen: inline link + space. */
export function wikiLinkContent(title: string, href: string): JSONContent[] {
  const label = title.trim() || 'Untitled';
  const internal = parseInternalDocumentHref(href) !== null;
  return [
    {
      type: 'text',
      text: label,
      marks: [
        {
          type: 'link',
          attrs: {
            href,
            target: internal ? null : '_blank',
            rel: internal ? null : 'noopener noreferrer nofollow',
          },
        },
      ],
    },
    { type: 'text', text: ' ' },
  ];
}

export type NormalizedLinkResult =
  | { ok: true; href: string | null; internal: boolean }
  | { ok: false; error: string };

/**
 * Validates and normalizes user-typed link URLs from the Cmd/Ctrl+K inline
 * link popover:
 * - empty string => `{ ok: true, href: null }` (caller removes the link mark)
 * - single-slash internal path (`/d/...`, `/tasks?...`) => allowed as internal
 * - `https://`, `http://`, `mailto:` => allowed as external
 * - bare domain (`example.com/docs`) => prefixed with `https://`
 * - `javascript:`, `data:`, `vbscript:`, `//...`, control chars => rejected
 */
export function normalizeLinkHref(raw: string): NormalizedLinkResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, href: null, internal: false };
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: 'Enter a valid http(s), mailto, or /d/ link.' };
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || /\s/.test(trimmed)) {
      return { ok: false, error: 'Enter a valid http(s), mailto, or /d/ link.' };
    }
    return { ok: true, href: trimmed, internal: true };
  }
  const candidate = !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && BARE_DOMAIN.test(trimmed)
    ? `https://${trimmed}`
    : trimmed;
  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
      return { ok: false, error: 'Only http(s), mailto, and in-app links are allowed.' };
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
      return { ok: false, error: 'Enter a valid http(s), mailto, or /d/ link.' };
    }
    return { ok: true, href: parsed.href, internal: false };
  } catch {
    return { ok: false, error: 'Enter a valid http(s), mailto, or /d/ link.' };
  }
}

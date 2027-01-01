import { randomBytes } from 'node:crypto';

/** Static single-segment GET routes declared before GET /api/wiki/:slug. */
const RESERVED_WIKI_PAGE_SLUGS: ReadonlySet<string> = new Set([
  'graph',
  'log',
  'stats',
  'contradictions',
  'export',
  'doctor',
]);

/** Normalize a title to a lowercase ASCII slug without changing ordinary output. */
function normalizeWikiPageSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

/**
 * Guard a normalized slug for a new page so it is never empty and never shadows
 * one of the six static single-segment GET routes.
 */
export function guardNewWikiPageSlug(normalizedSlug: string, fallback = 'page'): string {
  const trimmed = normalizedSlug.trim();
  const cleanFallback = fallback.trim().toLowerCase();
  const safeFallback = !cleanFallback || RESERVED_WIKI_PAGE_SLUGS.has(cleanFallback) ? 'page' : cleanFallback;
  if (!trimmed) return safeFallback;
  const lowered = trimmed.toLowerCase();
  if (RESERVED_WIKI_PAGE_SLUGS.has(lowered)) return `${lowered}-page`;
  return trimmed;
}

/** Derive the guarded base slug for a newly created wiki page. */
export function newWikiPageBaseSlug(title: string, fallback = 'page'): string {
  return guardNewWikiPageSlug(normalizeWikiPageSlug(title), fallback);
}

/**
 * Only for new pages whose address is free to change. The caller inserts with
 * ON CONFLICT (org_id, slug) DO NOTHING and returns the saved row.
 */
export async function insertWikiPageWithRetry<T extends { slug: string }>(
  baseSlug: string,
  insert: (slug: string) => PromiseLike<T[]>,
  suffix: 'random' | 'numbered' = 'random',
): Promise<T> {
  // Notes have historically tried the base name, then -2 through -50.
  const limit = suffix === 'numbered' ? 50 : 5;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const slug = attempt === 1 ? baseSlug
      : `${baseSlug}-${suffix === 'numbered' ? attempt : randomBytes(6).toString('hex')}`;
    const [page] = await insert(slug);
    if (page) return page;
  }
  throw new Error('Could not assign a unique page address');
}

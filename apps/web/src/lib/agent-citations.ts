export type AgentCitation = {
  type: string;
  id: string;
  title: string;
  url?: string;
  /** When the cited item was written (message sources); shown as a date in the reader's locale. */
  created_at?: string;
};

export type AgentCitationSource = {
  id: string;
  title: string;
  href: string | null;
  /** A web page: its host, shown with its title, and the link opens in a new tab. */
  host?: string;
};

function validatedCitationHref(candidate: string): string | null {
  return candidate.length <= 2_048
    && /^\/(?![\/\\])/u.test(candidate)
    && !/[\\\u0000-\u0020]/u.test(candidate)
    ? candidate
    : null;
}

/** A web page a search found: http or https only, with no name or password in it. */
function webCitationUrl(citation: AgentCitation): URL | null {
  if (citation.type !== 'web' || typeof citation.url !== 'string' || citation.url.length > 2_048) return null;
  try {
    const url = new URL(citation.url);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
  } catch { return null; }
}

/**
 * Correct model-invented hosts only when the exact local destination is a returned source. `searchedWeb`: the answer
 * searched the web, so the server already took every address out that was not found (web-answer-links.ts), and a page
 * of another site stays a link for everybody, also for those who are not shown the sources.
 */
export function resolveAgentCitationLink(href: string, citations: readonly AgentCitation[] | null | undefined, searchedWeb = false): string | null {
  if (/[\\\u0000-\u0020]/u.test(href) || href.startsWith('//')) return null;
  let local: string;
  try {
    const url = new URL(href, 'https://deft.invalid/');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    local = `${url.pathname}${url.search}${url.hash}`;
  } catch { return null; }
  const source = normalizeAgentCitations(citations).find(citation => citation.href === local);
  if (source) return source.href;
  if ((citations ?? []).some(citation => citation && webCitationUrl(citation)?.href === new URL(href, 'https://deft.invalid/').href)) return href;
  if (searchedWeb && /^https?:\/\//iu.test(href)) return href;
  // Native-record destinations are not evidence unless the tool returned them.
  if (/^\/(modules|tasks|knowledge|calendar|chat|notes)(\/|\?|#|$)/u.test(local)) return null;
  return /^(https?:\/\/)/iu.test(href) ? href : null;
}

export type CitationDateOptions = { locale?: string; timeZone?: string; now?: Date };

// An offset written without a colon must not run into more digits or a dash: in "…T10:00:00-2026-11-18…"
// the "-2026" starts a second date, not an offset.
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}(?::\d{2}(?!\d)|\d{2}(?![\d-])))?/gu;

function citationDate(value: string, options: CitationDateOptions, includeTime: boolean): string | null {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  const { locale, timeZone, now = new Date() } = options;
  try {
    const year = (date: Date) => new Intl.DateTimeFormat('en', { year: 'numeric', timeZone }).format(date);
    const sameYear = !Number.isNaN(now.getTime()) && year(at) === year(now);
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric', month: 'short', timeZone,
      ...(sameYear && !includeTime ? {} : { year: 'numeric' as const }),
      ...(includeTime ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } as const : {}),
    }).format(at);
  } catch {
    // An unusable locale or time zone costs the date, never the chip.
    return null;
  }
}

/** Chips read as words: a stored raw timestamp becomes a short date, and a message gains its date. */
function readableCitationTitle(citation: AgentCitation, options: CitationDateOptions, includeTime = false): string {
  let dated = false;
  const title = citation.title.replace(ISO_TIMESTAMP, (stamp) => {
    const date = citationDate(stamp, options, includeTime);
    if (date) dated = true;
    return date ?? '';
  }).replace(/\s+/gu, ' ').replace(/(?:\s*·\s*){2,}/gu, ' · ').replace(/^[\s·]+|[\s·]+$/gu, '');
  const date = !dated && citation.type === 'message' && typeof citation.created_at === 'string'
    ? citationDate(citation.created_at, options, includeTime)
    : null;
  if (!title) return date ?? 'Source';
  return date ? `${title} · ${date}` : title;
}

/** Render only the authority-filtered citation projection; model-authored links are never consulted. */
export function normalizeAgentCitations(
  citations: readonly AgentCitation[] | null | undefined,
  dateOptions: CitationDateOptions = {},
): AgentCitationSource[] {
  const seen = new Set<string>();
  const sources: AgentCitationSource[] = [];
  const messageTitles = new Map<string, { source: AgentCitationSource; citation: AgentCitation }[]>();
  for (const citation of citations ?? []) {
    if (!citation || citation.type === 'mcp' || typeof citation.id !== 'string' || typeof citation.title !== 'string') continue;
    if (!citation.id || citation.id.length > 512 || !citation.title || citation.title.length > 500) continue;
    if (citation.type === 'message' && citation.title.includes(',')) continue;
    if (citation.type === 'web') {
      const page = webCitationUrl(citation);
      if (!page || seen.has(page.href)) continue;
      seen.add(page.href);
      sources.push({ id: citation.id, title: citation.title, href: page.href, host: page.hostname.replace(/^www\./u, '') });
      continue;
    }
    const candidate = typeof citation.url === 'string'
      ? citation.url
      : citation.type === 'task'
        ? `/tasks?task=${encodeURIComponent(citation.id)}`
        : null;
    const href = candidate ? validatedCitationHref(candidate) : null;
    const key = href ?? `${citation.type}:${citation.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const source = { id: citation.id, title: readableCitationTitle(citation, dateOptions), href };
    sources.push(source);
    if (citation.type === 'message') {
      const group = messageTitles.get(source.title) ?? [];
      group.push({ source, citation });
      messageTitles.set(source.title, group);
    }
  }
  // Only distinct sources with the same short label need a local time.
  for (const group of messageTitles.values()) {
    if (group.length < 2) continue;
    const titles = group.map(({ citation }) => readableCitationTitle(citation, dateOptions, true));
    group.forEach(({ source }, index) => {
      const title = titles[index]!;
      // Distinct messages may even share the same second.
      source.title = titles.indexOf(title) === titles.lastIndexOf(title) ? title : `${title} (${index + 1})`;
    });
  }
  return sources;
}

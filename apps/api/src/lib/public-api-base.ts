export function publicApiBase(overrideBaseUrl?: string): string {
  const fallback = `http://localhost:${process.env.API_PORT || '3001'}`;
  const raw = overrideBaseUrl?.trim()
    || process.env.DEFT_PUBLIC_URL?.trim()
    || process.env.PUBLIC_API_BASE_URL?.trim()
    || process.env.NEXT_PUBLIC_API_URL?.trim()
    || process.env.API_BASE_URL?.trim()
    || fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return fallback;
  }
}

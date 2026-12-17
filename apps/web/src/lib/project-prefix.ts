/** A project's prefix is two to six characters, the same as the server takes (POST /api/projects). */
export const PREFIX_MIN = 2;
export const PREFIX_MAX = 6;

/** What someone typed or pasted, as a prefix: capitals, no spaces, at most six characters. */
export function projectPrefixFrom(text: string): string {
  return Array.from(text.replace(/\s+/g, '').toUpperCase()).slice(0, PREFIX_MAX).join('');
}

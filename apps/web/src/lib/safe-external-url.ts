/** Whether a stored address may be a link: a whole http or https address with no name or password in it. Anything else is shown as text. */
export function isSafeExternalUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

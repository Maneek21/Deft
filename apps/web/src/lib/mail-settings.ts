/**
 * The person's own email settings, from GET /api/auth/me. Only a hosted
 * workspace sends them: null means that Deft sends no email here, and then
 * nothing about email is shown.
 */
export type MailSettings = { confirmed: boolean; missed_messages: boolean };

export function parseMailSettings(value: unknown): MailSettings | null {
  if (!value || typeof value !== 'object') return null;
  const { confirmed, missed_messages: missed } = value as Record<string, unknown>;
  return typeof confirmed === 'boolean' && typeof missed === 'boolean' ? { confirmed, missed_messages: missed } : null;
}

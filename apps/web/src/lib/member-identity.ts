/**
 * The line under a person's name in People's detail: their email when the
 * viewer is shown it; when not (a guest's view), an agent's "Agent employee",
 * and a human's role (Owner, Admin, Member, Guest) or nothing. A human is
 * never labelled an agent (170 retest).
 */
const ROLE_NAMES: Record<string, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', guest: 'Guest' };

export function memberIdentityLine(member: { email?: string | null; kind?: string | null; role?: string | null }): string {
  if (member.email) return member.email;
  if (member.kind === 'agent') return 'Agent employee';
  return ROLE_NAMES[(member.role ?? '').toLowerCase()] ?? '';
}

/**
 * Guests who lead a project or a team. Whoever is made a guest leads nothing
 * from that moment (routes/members.ts endLeadsInTx), but an owner or admin may
 * name a guest as lead, and somebody may have been a guest with a lead before
 * that rule. Owners and admins see them under Settings, People, and end their
 * leads there. Nothing ends by itself.
 */
import { and, asc, eq, exists, or } from 'drizzle-orm';
import { orgMembers, projects, teamMembers, teams, users } from '@deft/db/schema';
import { db } from './db.js';

export type LeadingGuest = {
  id: string;
  name: string;
  avatar_url: string | null;
  projects: Array<{ id: string; name: string }>;
  teams: Array<{ id: string; name: string }>;
};

/** For an owner or admin, who sees every project and team. An archived one is in it: its lead sees everything there too. */
export async function guestsWhoLead(orgId: string): Promise<LeadingGuest[]> {
  const isGuest = and(eq(orgMembers.org_id, orgId), eq(orgMembers.role, 'guest'), eq(orgMembers.is_active, true));
  const person = { id: users.id, name: users.name, avatar_url: users.avatar_url };
  const [ledProjects, ledTeams] = await Promise.all([
    db.select({ person, led: { id: projects.id, name: projects.name } }).from(projects)
      .innerJoin(orgMembers, and(isGuest, eq(orgMembers.user_id, projects.lead_id)))
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(eq(projects.org_id, orgId), eq(projects.is_deleted, false)))
      .orderBy(asc(projects.name), asc(projects.id)),
    // By name, or by their role in its list.
    db.select({ person, led: { id: teams.id, name: teams.name } }).from(teams)
      .innerJoin(orgMembers, and(isGuest, or(
        eq(orgMembers.user_id, teams.lead_user_id),
        exists(db.select({ id: teamMembers.id }).from(teamMembers)
          .where(and(eq(teamMembers.team_id, teams.id), eq(teamMembers.user_id, orgMembers.user_id), eq(teamMembers.role, 'lead')))),
      )))
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(eq(teams.org_id, orgId))
      .orderBy(asc(teams.name), asc(teams.id)),
  ]);
  const guests = new Map<string, LeadingGuest>();
  const of = (row: (typeof ledProjects)[number]['person']) => {
    if (!guests.has(row.id)) guests.set(row.id, { ...row, projects: [], teams: [] });
    return guests.get(row.id)!;
  };
  for (const row of ledProjects) of(row.person).projects.push(row.led);
  for (const row of ledTeams) of(row.person).teams.push(row.led);
  return [...guests.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

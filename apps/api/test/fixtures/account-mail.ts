/**
 * A made-up company for the account email tests: people of every role with a
 * password and a session, an agent, someone removed, and another workspace.
 * The hosting service is the stand-in of invite-mail-service.ts.
 */
import { inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import bcrypt from 'bcryptjs';
import { userMail } from '@deft/db/account-mail';
import { auditLog, messages, notifications, orgMembers, orgs, spaceMembers, spaces, users, webSessions } from '@deft/db/schema';
import { db } from '../../src/lib/db.js';
import { forgetMailPauseForTest, hostedMailDeps } from '../../src/lib/hosted-mail.js';
import { createWebSession } from '../../src/lib/web-sessions.js';
import { inviteMailService } from './invite-mail-service.js';
import { HOSTED_ENV } from './telemetry.js';

export const PASSWORD = 'Made-up-password-2026!';
export const NAMES = ['owner', 'admin', 'member', 'guest', 'removed', 'agent', 'stranger'] as const;
export type Name = (typeof NAMES)[number];

export async function accountMailWorld() {
  const s = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const orgId = crypto.randomUUID(), otherOrgId = crypto.randomUUID();
  const id = Object.fromEntries(NAMES.map((name) => [name, crypto.randomUUID()])) as Record<Name, string>;
  const address = (name: string) => `${name}-${s}@test.local`;
  const orgOf = (name: Name) => (name === 'stranger' ? otherOrgId : orgId);
  const saved = { ...hostedMailDeps };
  const hash = await bcrypt.hash(PASSWORD, 4);
  await db.insert(orgs).values([{ id: orgId, name: `Mail ${s}`, slug: `mail-${s}` }, { id: otherOrgId, name: `Mail other ${s}`, slug: `mail-other-${s}` }]);
  await db.insert(users).values(NAMES.map((name) => ({
    id: id[name], email: address(name), name: `Made-up ${name}`, password_hash: name === 'agent' ? null : hash, email_verified: true,
    ...(name === 'agent' ? { kind: 'agent' as const, is_agent: true } : {}),
  })));
  await db.insert(orgMembers).values(NAMES.map((name) => ({
    org_id: orgOf(name), user_id: id[name], role: (['owner', 'admin', 'guest'].includes(name) ? name : 'member') as 'owner', is_active: name !== 'removed',
  })));

  const { authRoutes } = await import('../../src/routes/auth.js');
  const { accountMailRoutes } = await import('../../src/routes/account-mail.js');
  const app = new Hono();
  app.route('/api/auth/email', accountMailRoutes);
  app.route('/api/auth', authRoutes);

  const world = {
    s, orgId, otherOrgId, id, address, app,
    service: inviteMailService(),
    /** A new service and no pause; the workspace is hosted unless `env` says otherwise. */
    fresh(env: NodeJS.ProcessEnv = HOSTED_ENV) {
      world.service = inviteMailService();
      forgetMailPauseForTest();
      Object.assign(hostedMailDeps, saved, { env, fetch: world.service.fetch, triesMs: [60, 40] });
      return world.service;
    },
    async session(name: Name) {
      return (await createWebSession({ id: id[name], email: address(name), org_id: orgOf(name) })).accessToken;
    },
    async call(method: string, path: string, options: { as?: string; body?: unknown } = {}) {
      const res = await app.request(path, {
        method,
        headers: { 'content-type': 'application/json', ...(options.as ? { authorization: `Bearer ${options.as}` } : {}) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, any> };
    },
    /** As if the person had opened the link of a confirmation email. */
    async confirm(...names: Name[]) {
      for (const name of names) {
        const mark = { confirmed_email: address(name), confirmed_at: new Date() };
        await db.insert(userMail).values({ user_id: id[name], ...mark }).onConflictDoUpdate({ target: userMail.user_id, set: mark });
      }
    },
    async mark(name: Name) {
      return (await db.select().from(userMail).where(inArray(userMail.user_id, [id[name]])))[0] ?? null;
    },
    async close() {
      Object.assign(hostedMailDeps, saved);
      const ids = Object.values(id), orgIds = [orgId, otherOrgId];
      await db.delete(notifications).where(inArray(notifications.org_id, orgIds));
      await db.delete(auditLog).where(inArray(auditLog.org_id, orgIds));
      await db.execute(sql`DELETE FROM attention_items WHERE org_id IN (${orgId}, ${otherOrgId})`);
      await db.delete(messages).where(inArray(messages.org_id, orgIds));
      await db.delete(spaceMembers).where(inArray(spaceMembers.user_id, ids));
      await db.delete(spaces).where(inArray(spaces.org_id, orgIds));
      await db.delete(webSessions).where(inArray(webSessions.user_id, ids));
      await db.delete(orgMembers).where(inArray(orgMembers.org_id, orgIds));
      await db.delete(users).where(inArray(users.id, ids));
      await db.delete(orgs).where(inArray(orgs.id, orgIds));
    },
  };
  return world;
}

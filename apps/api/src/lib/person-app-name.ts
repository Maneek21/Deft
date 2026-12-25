import { and, eq } from 'drizzle-orm';
import { mcpTokens, oauthGrants } from '@deft/db/schema';
import { db } from './db.js';

/** The names Settings gives a personal key for each known app. Any other key name is its owner's own note and stays with them. */
const KNOWN_KEY_NAMES = new Set([
  'Claude Desktop', 'Claude Code', 'ChatGPT web', 'ChatGPT desktop', 'Codex', 'Cursor / Grok Build editor', 'Grok Build terminal', 'T3 Code',
]);
const MAX_APP_NAME = 60;

/** An app's name as stored and shown: one line, without control or direction marks. Null when nothing is left. */
export function storableAppName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return name ? [...name].slice(0, MAX_APP_NAME).join('') : null;
}

/** The app a person's own MCP call came through, or null when it has no name to show. */
export async function personAppName(ctx: { org_id: string; user_id: string; grant_id?: string; token_id?: string }): Promise<string | null> {
  if (ctx.grant_id) {
    const [grant] = await db.select({ name: oauthGrants.app_name }).from(oauthGrants)
      .where(and(eq(oauthGrants.id, ctx.grant_id), eq(oauthGrants.org_id, ctx.org_id), eq(oauthGrants.user_id, ctx.user_id))).limit(1);
    return storableAppName(grant?.name);
  }
  if (!ctx.token_id) return null;
  const [token] = await db.select({ name: mcpTokens.name }).from(mcpTokens)
    .where(and(eq(mcpTokens.id, ctx.token_id), eq(mcpTokens.org_id, ctx.org_id), eq(mcpTokens.user_id, ctx.user_id))).limit(1);
  return token && KNOWN_KEY_NAMES.has(token.name) ? token.name : null;
}

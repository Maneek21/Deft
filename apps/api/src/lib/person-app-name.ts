import { and, eq } from 'drizzle-orm';
import { mcpTokens, oauthGrants } from '@deft/db/schema';
import { db } from './db.js';

/** The names Settings gives a personal key for each known app. Any other key name is its owner's own note and stays with them. */
const KEY_NAMES = [
  'Claude Desktop', 'Claude Code', 'ChatGPT web', 'ChatGPT desktop', 'Codex', 'Cursor / Grok Build editor', 'Grok Build terminal', 'T3 Code',
];
/** Every app that is named to other people, in Deft's own spelling. */
const KNOWN_APPS = new Map([
  ...KEY_NAMES, 'Claude', 'ChatGPT', 'Cursor', 'Grok', 'Gemini CLI', 'Visual Studio Code', 'Windsurf', 'Hermes', 'OpenClaw',
].map((name) => [name.toLowerCase(), name]));
/** Other names that some of them go by. */
for (const [other, name] of [
  ['claude.ai', 'Claude'], ['claude ai', 'Claude'], ['codex cli', 'Codex'], ['openai codex', 'Codex'], ['openai chatgpt', 'ChatGPT'], ['vs code', 'Visual Studio Code'], ['vscode', 'Visual Studio Code'],
] as const) KNOWN_APPS.set(other, name);

/**
 * The known app that `value` names, in Deft's spelling, or null: an app that signs in calls itself what it likes, and
 * only a known name is shown to other people. Capital letters, a version ("Claude Code/2.1", "Cursor v1.4.0") and what
 * an app adds in brackets ("Claude Code (deft)") make no difference.
 */
export function knownAppName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  const name = value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').toLowerCase().replace(/[-_\s]+/g, ' ').trim()
    .replace(/ ?\([^()]*\)$/, '').replace(/(?: |\/| \/ )v?\d+(?:\.\d+)*(?: ?[a-z]+(?:\.?\d+(?:\.\d+)*)?)?$/, '');
  return KNOWN_APPS.get(name) ?? null;
}

/** The app a person's own MCP call came through, or null when it has no name to show. */
export async function personAppName(ctx: { org_id: string; user_id: string; grant_id?: string; token_id?: string }): Promise<string | null> {
  if (ctx.grant_id) {
    const [grant] = await db.select({ name: oauthGrants.app_name }).from(oauthGrants)
      .where(and(eq(oauthGrants.id, ctx.grant_id), eq(oauthGrants.org_id, ctx.org_id), eq(oauthGrants.user_id, ctx.user_id))).limit(1);
    return knownAppName(grant?.name);
  }
  if (!ctx.token_id) return null;
  const [token] = await db.select({ name: mcpTokens.name }).from(mcpTokens)
    .where(and(eq(mcpTokens.id, ctx.token_id), eq(mcpTokens.org_id, ctx.org_id), eq(mcpTokens.user_id, ctx.user_id))).limit(1);
  return token && KEY_NAMES.includes(token.name) ? token.name : null;
}

// A person's saved mode and highlight (170). It belongs to the account (the users row), so the table has no org_id.

import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { userAppearance } from '@deft/db/user-appearance';
import { HIGHLIGHTS, THEME_MODES, isHighlight, isThemeMode, type Appearance } from '@deft/shared';
import { db } from './db.js';
import { logRouteFailure } from './log-metadata.js';

const appearanceColumns = { mode: userAppearance.mode, accent: userAppearance.accent, rev: userAppearance.rev };

/** A stored value this release does not know reads as "not chosen". */
function toAppearance(row: { mode: string | null; accent: string | null; rev: number }): Appearance {
  return { mode: isThemeMode(row.mode) ? row.mode : null, accent: isHighlight(row.accent) ? row.accent : null, rev: row.rev };
}

/** The account's saved mode and highlight, or null when nothing was ever saved. */
export async function loadAppearance(userId: string): Promise<Appearance | null> {
  const [row] = await db.select(appearanceColumns).from(userAppearance).where(eq(userAppearance.user_id, userId)).limit(1);
  return row ? toAppearance(row) : null;
}

export const appearanceUpdateSchema = z.strictObject({
  mode: z.enum(THEME_MODES).optional(),
  // A known name, or a HEX of six digits, which is kept in capitals.
  accent: z.enum(HIGHLIGHTS).or(z.string().regex(/^#[0-9a-f]{6}$/i).toUpperCase()).optional(),
  if_rev: z.number().int().nonnegative().optional(),
}).refine((value) => value.mode !== undefined || value.accent !== undefined);

/**
 * Saves the choices named and leaves the other as it was; every save adds one
 * to `rev`. With `if_rev` (0 = nothing saved yet) the save happens only while
 * that is still the current rev, and returns null otherwise. Each case is one
 * statement, so two saves at once cannot both pass the same check.
 */
export async function saveAppearance(userId: string, change: z.infer<typeof appearanceUpdateSchema>): Promise<Appearance | null> {
  const { if_rev: expected, ...choice } = change;
  const insert = () => db.insert(userAppearance).values({ user_id: userId, ...choice });
  const next = { ...choice, rev: sql`${userAppearance.rev} + 1`, updated_at: new Date() };
  const [row] = expected === undefined
    ? await insert().onConflictDoUpdate({ target: userAppearance.user_id, set: next }).returning(appearanceColumns)
    : expected === 0
      ? await insert().onConflictDoNothing({ target: userAppearance.user_id }).returning(appearanceColumns)
      : await db.update(userAppearance).set(next)
        .where(and(eq(userAppearance.user_id, userId), eq(userAppearance.rev, expected))).returning(appearanceColumns);
  return row ? toAppearance(row) : null;
}

/**
 * A new account starts on "match my device", so the one-time question about dark reaches only people who were here
 * before. Call it after the account is committed: it never fails the sign-up, and it never replaces a saved choice.
 */
export async function startNewAccountLook(userId: string): Promise<void> {
  await saveAppearance(userId, { mode: 'system', if_rev: 0 }).catch((error: unknown) => {
    console.error('[appearance] a new account has no saved look:', logRouteFailure('POST', undefined, error));
  });
}

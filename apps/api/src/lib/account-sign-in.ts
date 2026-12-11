import { DEFTY_EMAIL } from './defty-identity.js';

/**
 * Only a person's account signs in or takes a password. Agent and system
 * accounts (Defty, agent employees) never get a session from a login or a
 * refresh, a recovery link, or a password from a reset link or an invite; each
 * of those answers as it would for an unknown account.
 */
export function canSignIn(kind: string | null | undefined): boolean {
  return kind === 'human';
}

/** Defty's email, in any letter case, can't be used to sign up or be invited. */
export function isReservedAccountEmail(email: string): boolean {
  return email.trim().toLowerCase() === DEFTY_EMAIL.toLowerCase();
}

// Naming the people in a shared document (plan Task F12, rule C4). Awareness
// carries a user id and a colour, never a name (the server drops anything
// else: apps/api/src/collab/awareness.ts). Each viewer names people through
// their own members list, which the people rule has already filtered (a guest
// sees only the people they share a chat with); anyone else is "A
// collaborator", and their id is never shown.
//
// Defty is no person (the M4 ruling): it is "Defty" to every viewer, guests
// included. GET /api/auth/me tells the web its user id (org.defty_user_id),
// and namesWithDefty adds it to a viewer's names (M9 fix round 1, I2).

export const HIDDEN_COLLABORATOR = 'A collaborator';
export const DEFTY_NAME = 'Defty';
/** The agent behind a suggestion, when the viewer's list does not name it. */
export const UNKNOWN_AGENT = 'An agent';

/**
 * An edit made through a person's own AI app: "Claude (AI app)". The app has no user of its own, so its name is never
 * shown bare, as a person's would be; older edits carry no name.
 */
export const ownAppName = (appName: unknown): string => (typeof appName === 'string' && appName.trim() ? `${appName.trim()} (AI app)` : 'AI app');

/** The name `names` gives `userId`, or HIDDEN_COLLABORATOR. */
export function collaboratorName(names: ReadonlyMap<string, string>, userId: unknown): string {
  return (typeof userId === 'string' ? names.get(userId) : undefined) ?? HIDDEN_COLLABORATOR;
}

/**
 * `names` with Defty's id named "Defty", always: a members-list entry for that
 * id (a cached or legacy name) never wins over it (M9 fix round 2, I2). Every
 * other id keeps the name the people rule gave it. A new map; no id known:
 * `names` as it is.
 */
export function namesWithDefty(names: ReadonlyMap<string, string>, deftyUserId: string | null | undefined): ReadonlyMap<string, string> {
  if (!deftyUserId || names.get(deftyUserId) === DEFTY_NAME) return names;
  return new Map([...names, [deftyUserId, DEFTY_NAME]]);
}

// The access a person gives on the page where they connect an outside AI app (app/oauth/authorize): how the permissions
// are grouped, the two ready choices, and which of them the ticked boxes are. A mix of boxes is neither.

/** A permission that lets the app act: anything but reading and staying connected, a name the page does not know included. */
export const isActionScope = (scope: string) => !scope.startsWith('read:') && scope !== 'offline_access';

/** Every offered permission is in exactly one group, so each gets a box. */
export function scopeGroups(available: readonly string[]): { read: string[]; actions: string[]; session: string[] } {
  return {
    read: available.filter((scope) => scope.startsWith('read:')),
    actions: available.filter(isActionScope),
    session: available.filter((scope) => scope === 'offline_access'),
  };
}

/** What "Read only" ticks: every read permission, then staying connected. */
export function readOnlyScopes(available: readonly string[]): string[] {
  const { read, session } = scopeGroups(available);
  return [...read, ...session];
}

const sameScopes = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length === b.length && b.every((scope) => a.includes(scope));

/** Both are true when the app asks only to read: then the two choices are the same. */
export function accessPreset(selected: readonly string[], available: readonly string[]): { readOnly: boolean; all: boolean } {
  return { readOnly: sameScopes(selected, readOnlyScopes(available)), all: sameScopes(selected, available) };
}

// The two ready choices of access on the page where a person connects an outside AI app (app/oauth/authorize), and
// which of them the ticked boxes are. A mix of boxes is neither.

/** What "Read only" ticks: every read permission, then staying connected. */
export function readOnlyScopes(available: readonly string[]): string[] {
  return [
    ...available.filter((scope) => scope.startsWith('read:')),
    ...available.filter((scope) => scope === 'offline_access'),
  ];
}

const sameScopes = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length === b.length && b.every((scope) => a.includes(scope));

/** Both are true when the app asks only to read: then the two choices are the same. */
export function accessPreset(selected: readonly string[], available: readonly string[]): { readOnly: boolean; all: boolean } {
  return { readOnly: sameScopes(selected, readOnlyScopes(available)), all: sameScopes(selected, available) };
}

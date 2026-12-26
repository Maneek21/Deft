// The access a person gives on the page where they connect an outside AI app (app/oauth/authorize): how the permissions
// are grouped, the two ready choices, and which of them the ticked boxes are. A mix of boxes is neither.

/** A permission that lets the app act: anything but reading and staying connected, a name the page does not know included. */
export const isActionScope = (scope: string) => !scope.startsWith('read:') && scope !== 'offline_access';

const guestAppRestrictions = new Set(['read:modules', 'write:modules', 'read:apps', 'read:app-private-resources']);
const guestRestrictions = new Set([...guestAppRestrictions, 'approve:actions', 'ask:defty']);

export const ASK_DEFTY_LABEL = "Ask Defty to write something from a text that the app sends along. It uses your workspace's AI provider and its key.";
export const APPROVAL_ACCESS_LABEL = 'Approve or reject pending agent actions in Deft. Approving an action also requires permission to make that change.';

/** A permission can be included without adding it to the submitted scopes. Guests never review approvals. */
export function includedScopeHelp(scope: string, selected: readonly string[], guest = false): string | undefined {
  if (!guest && scope === 'approve:actions' && selected.includes('write:workspace')) {
    return 'Included with workspace write. Turn off workspace write to choose approvals separately.';
  }
}

export function guestAppLabel(scope: string): string | undefined {
  if (guestRestrictions.has(scope)) return 'Unavailable to guests.';
  if (scope === 'write:workspace') return 'Create, edit and trash Drive documents and manage your inbox. Edits may become suggestions.';
  if (scope === 'invoke:apps') return 'With batch status access, cancel unsent work in your own action batches.';
  if (scope === 'read:app-runs') return 'Read the status of your own action batches.';
}

type PermissionView = readonly string[] | 'existing' | 'confirmation';

function invokeHelp(guest: boolean, available?: PermissionView) {
  const options = [
    ['read:apps', 'proposals'],
    ['read:app-runs', 'cancellation'],
    ['read:modules', 'record actions'],
  ] as const;
  const eligible = options.filter(([scope]) => !guest || scope === 'read:app-runs');
  const offered = eligible.filter(([scope]) => !available || typeof available === 'string' || available.includes(scope));
  const choices = (offered.length ? offered : eligible).map(([scope, purpose]) => scope + ' for ' + purpose).join(' or ');
  if (available === 'existing') return 'For a new connection, request ' + choices + '.';
  if (available === 'confirmation') return 'Required permissions include ' + choices + '.';
  return offered.length ? 'Choose ' + choices + ' here.' : 'Request ' + choices + ' in your app and reconnect.';
}

// A display projection only. Submit precisely the checked permissions.
export function appAccess(selected: readonly string[], guest = false, available?: PermissionView) {
  const records = !guest && selected.includes('read:modules');
  const inspect = !guest && selected.includes('read:apps');
  const invoke = selected.includes('invoke:apps');
  const runs = selected.includes('read:app-runs');
  const canInvoke = invoke && records;
  const reads: string[] = [];
  const writes: string[] = [];
  if (inspect) reads.push('List and inspect available App actions where your role permits.');
  if (inspect && records) reads.push('Inspect actions for App records you can access.');
  if (runs) reads.push(guest ? 'Read the status of your own action batches.' : 'Read authorized App runs and the status of your own action batches.');
  if (canInvoke) writes.push('Run reviewed App actions as you on accessible records under App policies.');
  if (invoke && inspect) writes.push('Propose batches of up to 10 items for human review where App policy allows. A proposal does not run the action.');
  if (invoke && runs) writes.push('Cancel unsent work in your own action batches. Work already sent cannot be recalled.');
  const inactiveInvoke = invoke && writes.length === 0;
  const warnings = [];
  if (guest && selected.some(scope => guestAppRestrictions.has(scope))) {
    warnings.push('Guests cannot use App records, discover actions, submit batch proposals or read private App context.');
  }
  if (guest && selected.includes('approve:actions')) warnings.push('Guests cannot review approvals.');
  if (inactiveInvoke) {
    const reason = guest ? 'These permissions do not let guests run App actions.' : 'invoke:apps alone enables no actions.';
    warnings.push(reason + ' ' + invokeHelp(guest, available));
  }
  return {
    canInvoke,
    inactiveInvoke,
    reads,
    writes,
    warning: warnings.join(' '),
    effective: selected.filter(scope => !(guest && guestRestrictions.has(scope)) && !(inactiveInvoke && scope === 'invoke:apps')),
  };
}

/** Every offered permission is in exactly one group, so each gets a box. */
export function scopeGroups(available: readonly string[]): { read: string[]; actions: string[]; session: string[] } {
  return {
    read: available.filter((scope) => scope.startsWith('read:')),
    actions: available.filter(isActionScope),
    session: available.filter((scope) => scope === 'offline_access'),
  };
}

/** The sentence under the title: it names only what is ticked. */
export function accessSummary(selected: readonly string[], actor: string): string {
  const reads = selected.some((scope) => scope.startsWith('read:'));
  if (reads && selected.some(isActionScope) && selected.some(scope =>
    scope === 'invoke:apps' || scope === 'read:app-runs' || guestAppRestrictions.has(scope))) {
    return `This connector acts as ${actor}. It can read the selected data and make the changes listed below, subject to your role and App policies.`;
  }
  if (selected.some(isActionScope)) {
    return reads
      ? `This connector acts as ${actor} and can read your accessible workspace context plus perform the approved write actions shown below.`
      : `This connector acts as ${actor} and can perform the approved actions shown below.`;
  }
  if (!reads && selected.length > 0) return 'Choose a read permission or an action to continue.';
  return reads
    ? `This read-only connector acts as ${actor} and can only see Deft data your account can access.`
    : `This connector would act as ${actor}. Nothing is chosen yet.`;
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

// A shortcut can remove checked permissions only. Drive, inbox and management
// share workspace access today, so they cannot be offered as separate grants.
const accessAreas = {
  Chat: ['read:messages', 'write:messages'],
  Tasks: ['read:tasks', 'write:tasks'],
  Wiki: ['read:wiki', 'write:wiki'],
  Calendar: ['read:calendar', 'write:calendar'],
  Apps: ['read:modules', 'write:modules', 'read:apps', 'invoke:apps', 'read:app-runs', 'read:app-private-resources'],
  Workspace: ['read:workspace', 'write:workspace', 'approve:actions'],
  Defty: ['ask:defty'],
};

export function limitAccess(selected: readonly string[], area: keyof typeof accessAreas): string[] {
  const kept = selected.filter(scope => scope === 'offline_access' || accessAreas[area].includes(scope));
  return kept.some(scope => scope !== 'offline_access') ? kept : [];
}

export function narrowerChoices(selected: readonly string[]) {
  return (Object.keys(accessAreas) as (keyof typeof accessAreas)[])
    .map(area => ({ area, scopes: limitAccess(selected, area) }))
    .filter(choice => choice.scopes.length > 0 && choice.scopes.length < selected.length);
}

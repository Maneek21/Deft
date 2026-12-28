// How History names a version and who made it (spec 5.6; DOCS-UI U13,
// design 3.6). People are named only through the viewer's own names (the
// members list, the people rule); someone hidden is never named, and no id is
// ever shown (C4).
// - A version's label is its own name, else what made it.
// - An undo's stored name, "Undo of Agent edit: {summary}" (the API's undo
//   writer), reads "Undid {Agent}'s edit: {summary}", or "Undid an agent
//   edit: {summary}" when the agent is hidden (O4).
// - Line 2's credit: "by {name}", or "{Agent} for {Asker}" for an agent's
//   version when the viewer may see both (the asker is `created_by`).

import { ownAppName } from '@/lib/collab-people';

export type VersionKind = 'auto' | 'named' | 'agent' | 'restore' | 'import' | 'moved';

const KIND_LABEL: Record<VersionKind, string> = {
  auto: 'Automatic save', named: 'Named version', agent: 'Agent edit', restore: 'Restored', import: 'Imported', moved: 'Moved from Notes',
};

/** How a version is named in the list: its own name, else what made it. */
export function versionLabel(version: { kind: VersionKind; name: string | null }): string {
  return version.name?.trim() || KIND_LABEL[version.kind] || 'Version';
}

/** The undo writer's stored names: "Undo of Agent edit: {summary}", or with no summary "Undo of Agent edit" / "Undo of an agent edit". */
const UNDO = /^Undo of (?:Agent edit|an agent edit)(?::\s*([\s\S]*))?$/;

export function versionDisplayLabel(v: { kind: VersionKind; name: string | null; agent_user_id: string | null },
  names: ReadonlyMap<string, string>): string {
  const label = versionLabel(v);
  const undo = UNDO.exec(label);
  if (!undo) return label;
  const agent = v.agent_user_id ? names.get(v.agent_user_id)?.trim() : undefined;
  const head = agent ? `Undid ${agent}'s edit` : 'Undid an agent edit';
  const rest = undo[1]?.trim();
  return rest ? `${head}: ${rest}` : head;
}

/** Line 2's credit, after the time: " · by {name}", " · {Agent} for {Asker}", or nothing when the maker is hidden. */
export function versionCredit(v: { kind: VersionKind; created_by: string | null; agent_user_id: string | null; app_name?: string | null },
  names: ReadonlyMap<string, string>): string {
  // An edit through the person's own app carries their id twice.
  const own = v.kind === 'agent' && !!v.agent_user_id && v.agent_user_id === v.created_by;
  const agent = own ? ownAppName(v.app_name) : v.agent_user_id ? names.get(v.agent_user_id) : undefined;
  const asker = v.created_by ? names.get(v.created_by) : undefined;
  if (v.kind === 'agent' && agent && asker) return ` · ${agent} for ${asker}`;
  // As before: the agent when the version has one (a hidden agent is never replaced by the asker), else who made it.
  const person = v.agent_user_id ? agent : asker;
  return person ? ` · by ${person}` : '';
}

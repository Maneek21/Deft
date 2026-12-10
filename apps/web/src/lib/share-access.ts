// The Share dialog's "General access" row (design 3.3; plan U8): who reaches
// the document through its drive, worked out only from data the viewer
// already has (rule C4):
// - `drive`: GET /api/documents/:id's `drive`, which the server redacts to a
//   null name and kind when the viewer can't see the drive;
// - `listed`: the viewer's own row for that drive in GET /api/drives, when
//   there is one (their role, the drive's kind and default role, whether it is
//   their own, and the owner's name under the people rule).
// Drive member names come only from GET /api/drives/:id/members, which
// answers full access only, so `listMembers` (and the Manage link) is true
// only when the viewer's role on the drive is `full`.

import { ROLE_LABEL, type Role } from './document-copy';

export type GeneralAccess = {
  icon: 'building' | 'lock' | 'user';
  line1: string;
  line2: string | null;
  /** An open drive's default role, e.g. "Can edit". */
  roleText: string | null;
  /** Only when the viewer's drive role is 'full'. */
  manageHref: string | null;
  /** Only when the viewer's drive role is 'full'. */
  listMembers: boolean;
};

const isRole = (role: string | null | undefined): role is Role =>
  role === 'full' || role === 'edit' || role === 'comment' || role === 'view';

export function generalAccess(i: {
  orgName: string;
  drive: { id: string; name: string | null; kind: string | null };
  listed: {
    kind: 'open' | 'private' | 'personal'; default_role: string | null; role: string | null;
    is_mine: boolean; owner_name: string | null;
  } | null;
}): GeneralAccess {
  const { drive, listed } = i;
  // A drive the viewer can't see: nothing about it, not even its name.
  if (drive.name === null) {
    return { icon: 'lock', line1: 'People with access to its drive', line2: null, roleText: null, manageHref: null, listMembers: false };
  }
  const kind = listed?.kind ?? drive.kind;
  const full = listed?.role === 'full';
  if (kind === 'open') {
    const role = listed?.default_role;
    return {
      icon: 'building',
      line1: `Everyone in ${i.orgName}`,
      line2: `Through the ${drive.name} drive · guests aren't included`,
      roleText: isRole(role) ? ROLE_LABEL[role] : null,
      manageHref: null,
      listMembers: false,
    };
  }
  if (kind === 'personal') {
    if (listed?.is_mine) return { icon: 'user', line1: 'Only you', line2: 'Your drive', roleText: null, manageHref: null, listMembers: false };
    const owner = listed?.owner_name ?? null;
    return { icon: 'user', line1: owner ? `${owner}'s drive` : 'A personal drive', line2: null, roleText: null, manageHref: null, listMembers: false };
  }
  return {
    icon: 'lock',
    line1: `Members of ${drive.name}`,
    line2: 'Through the drive',
    roleText: null,
    manageHref: full ? `/drive/${encodeURIComponent(drive.id)}?tab=members` : null,
    listMembers: full,
  };
}

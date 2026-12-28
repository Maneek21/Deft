import { buySeatsHref, buySeatsHrefForRefusal } from './buy-seats';

export const BULK_INVITE_MAX_ADDRESSES = 50;
export const INVITE_VALIDATION_GUIDANCE = 'Try a different email address to invite this person.';

export type BulkInviteRole = 'admin' | 'member' | 'guest';

export type BulkInviteSeatStatus = {
  hosted: boolean;
  seats_in_use: number;
  seat_limit: number | null;
  growth_frozen: boolean;
  frozen_reason: string | null;
  buy_seats_url?: string | null;
};

export type BulkInviteParsedRow = {
  email: string;
  status: 'valid' | 'invalid';
  alreadyMember: boolean;
};

export type BulkInvitePlan = {
  rows: BulkInviteParsedRow[];
  valid: string[];
  invalid: string[];
  newValidCount: number;
  alreadyMemberCount: number;
  duplicateCount: number;
  totalUnique: number;
  overMaxAddresses: boolean;
};

export type BulkInviteBlockReason =
  | 'no_valid_addresses'
  | 'over_max_addresses'
  | 'seat_status_unavailable'
  | 'growth_frozen'
  | 'over_seat_limit';

export type BulkInviteSeatEvaluation = {
  allowed: boolean;
  blockedReason: BulkInviteBlockReason | null;
  hosted: boolean;
  seatsInUse: number | null;
  seatLimit: number | null;
  seatsNeeded: number;
  seatsLeft: number | null;
  seatsLeftAfter: number | null;
  overBy: number;
  buySeatsUrl: string | null;
};

export type BulkInviteRowStatus =
  | 'invited'
  | 'already_member'
  | 'already_invited'
  | 'seat_limit'
  | 'seat_frozen'
  | 'validation_error'
  | 'forbidden'
  | 'invalid'
  | 'created_link_recoverable'
  | 'uncertain'
  | 'failed';

export type BulkInviteRowResult = {
  email: string;
  status: BulkInviteRowStatus;
  code: string | null;
  message: string;
  inviteUrl: string | null;
  expiresAt: string | null;
  pendingInviteId: string | null;
  buySeatsUrl: string | null;
  /** Hosted workspaces: whether the link was handed over to be emailed. Absent where nobody emails it. */
  emailed?: boolean;
};

/** The answer to an invitation or a new link says `email` only where the hosting service emails them. */
export function emailedFrom(body: { email?: unknown } | null): { emailed?: boolean } {
  return body?.email === 'queued' || body?.email === 'not_sent' ? { emailed: body.email === 'queued' } : {};
}

export type BulkInviteSendResponse = {
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
};

export type PendingInviteRef = {
  id: string;
  email: string;
  expires_at: string | null;
  status: 'pending' | 'accepted' | 'expired';
  role?: string;
  /** Only the owner can send it again (sent for an open one). */
  owner_only?: boolean;
};

// Exact match to Zod v4 `z.string().email()` (`apps/api/src/routes/members.ts`).
const ZOD_EMAIL_RE =
  /^(?:[a-z0-9_'+\-]+\.)*[a-z0-9_'+\-]*[a-z0-9_+-]@(?:[a-z0-9][a-z0-9\-]*\.)+[a-z]{2,}$/;

export function isValidInviteEmail(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return ZOD_EMAIL_RE.test(normalized);
}

export function parseBulkInviteInput(
  raw: string,
  existingActiveEmails: Iterable<string> = [],
): BulkInvitePlan {
  const existing = new Set<string>();
  for (const email of existingActiveEmails) {
    const normalized = email.trim().toLowerCase();
    if (normalized) existing.add(normalized);
  }

  const tokens = raw
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const seen = new Set<string>();
  const rows: BulkInviteParsedRow[] = [];
  const valid: string[] = [];
  const invalid: string[] = [];
  let duplicateCount = 0;
  let alreadyMemberCount = 0;
  let newValidCount = 0;

  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(key);

    if (isValidInviteEmail(token)) {
      const alreadyMember = existing.has(key);
      rows.push({ email: token, status: 'valid', alreadyMember });
      valid.push(token);
      if (alreadyMember) {
        alreadyMemberCount += 1;
      } else {
        newValidCount += 1;
      }
    } else {
      rows.push({ email: token, status: 'invalid', alreadyMember: false });
      invalid.push(token);
    }
  }

  return {
    rows,
    valid,
    invalid,
    newValidCount,
    alreadyMemberCount,
    duplicateCount,
    totalUnique: rows.length,
    overMaxAddresses: rows.length > BULK_INVITE_MAX_ADDRESSES,
  };
}

export function evaluateBulkInviteSeats(
  plan: BulkInvitePlan,
  role: BulkInviteRole,
  seatStatus: BulkInviteSeatStatus | null,
): BulkInviteSeatEvaluation {
  const seatsNeeded = role === 'guest' ? 0 : plan.newValidCount;
  const buyUrl = seatStatus ? buySeatsHref(seatStatus.buy_seats_url) : null;

  if (plan.overMaxAddresses) {
    return {
      allowed: false,
      blockedReason: 'over_max_addresses',
      hosted: seatStatus?.hosted ?? false,
      seatsInUse: seatStatus?.seats_in_use ?? null,
      seatLimit: seatStatus?.seat_limit ?? null,
      seatsNeeded,
      seatsLeft:
        seatStatus?.hosted && seatStatus.seat_limit !== null
          ? Math.max(0, seatStatus.seat_limit - seatStatus.seats_in_use)
          : null,
      seatsLeftAfter: null,
      overBy: 0,
      buySeatsUrl: buyUrl,
    };
  }

  if (plan.valid.length === 0) {
    return {
      allowed: false,
      blockedReason: 'no_valid_addresses',
      hosted: seatStatus?.hosted ?? false,
      seatsInUse: seatStatus?.seats_in_use ?? null,
      seatLimit: seatStatus?.seat_limit ?? null,
      seatsNeeded,
      seatsLeft:
        seatStatus?.hosted && seatStatus.seat_limit !== null
          ? Math.max(0, seatStatus.seat_limit - seatStatus.seats_in_use)
          : null,
      seatsLeftAfter: null,
      overBy: 0,
      buySeatsUrl: buyUrl,
    };
  }

  if (!seatStatus) {
    return {
      allowed: false,
      blockedReason: 'seat_status_unavailable',
      hosted: false,
      seatsInUse: null,
      seatLimit: null,
      seatsNeeded,
      seatsLeft: null,
      seatsLeftAfter: null,
      overBy: 0,
      buySeatsUrl: null,
    };
  }

  const seatsLeft =
    seatStatus.hosted && seatStatus.seat_limit !== null
      ? Math.max(0, seatStatus.seat_limit - seatStatus.seats_in_use)
      : null;

  if (role === 'guest' || !seatStatus.hosted) {
    return {
      allowed: true,
      blockedReason: null,
      hosted: seatStatus.hosted,
      seatsInUse: seatStatus.seats_in_use,
      seatLimit: seatStatus.seat_limit,
      seatsNeeded,
      seatsLeft,
      seatsLeftAfter: seatsLeft,
      overBy: 0,
      buySeatsUrl: buyUrl,
    };
  }

  if (seatStatus.growth_frozen || seatStatus.seat_limit === null) {
    return {
      allowed: false,
      blockedReason: 'growth_frozen',
      hosted: true,
      seatsInUse: seatStatus.seats_in_use,
      seatLimit: seatStatus.seat_limit,
      seatsNeeded,
      seatsLeft: 0,
      seatsLeftAfter: 0,
      overBy: seatsNeeded,
      buySeatsUrl: null,
    };
  }

  const available = Math.max(0, seatStatus.seat_limit - seatStatus.seats_in_use);
  const overBy = Math.max(0, seatsNeeded - available);
  if (overBy > 0) {
    return {
      allowed: false,
      blockedReason: 'over_seat_limit',
      hosted: true,
      seatsInUse: seatStatus.seats_in_use,
      seatLimit: seatStatus.seat_limit,
      seatsNeeded,
      seatsLeft: available,
      seatsLeftAfter: 0,
      overBy,
      buySeatsUrl: buyUrl,
    };
  }

  return {
    allowed: true,
    blockedReason: null,
    hosted: true,
    seatsInUse: seatStatus.seats_in_use,
    seatLimit: seatStatus.seat_limit,
    seatsNeeded,
    seatsLeft: available,
    seatsLeftAfter: Math.max(0, available - seatsNeeded),
    overBy: 0,
    buySeatsUrl: buyUrl,
  };
}

export function classifyInviteError(
  httpStatus: number,
  body: Record<string, unknown> | null,
): Pick<BulkInviteRowResult, 'status' | 'code' | 'message' | 'buySeatsUrl'> {
  const code = typeof body?.code === 'string' ? body.code : null;
  const serverError = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : null;

  if (code === 'ALREADY_MEMBER') {
    return {
      status: 'already_member',
      code,
      message: serverError ?? 'User is already a member',
      buySeatsUrl: null,
    };
  }
  if (code === 'ALREADY_INVITED') {
    return { status: 'already_invited', code, message: serverError ?? 'Already invited, and not here yet.', buySeatsUrl: null };
  }
  if (code === 'SEAT_LIMIT_REACHED') {
    return {
      status: 'seat_limit',
      code,
      message: serverError ?? 'Seat limit reached',
      buySeatsUrl: buySeatsHrefForRefusal(body),
    };
  }
  if (code === 'SEAT_GROWTH_FROZEN') {
    return {
      status: 'seat_frozen',
      code,
      message: serverError ?? 'Adding people is paused while the seat limit is unconfirmed',
      buySeatsUrl: null,
    };
  }
  if (code === 'VALIDATION_ERROR') {
    return {
      status: 'validation_error',
      code,
      message: INVITE_VALIDATION_GUIDANCE,
      buySeatsUrl: null,
    };
  }
  if (code === 'FORBIDDEN' || httpStatus === 403) {
    return {
      status: 'forbidden',
      code: code ?? 'FORBIDDEN',
      message: serverError ?? 'Not allowed to invite this address',
      buySeatsUrl: null,
    };
  }
  if (httpStatus === 0 || httpStatus >= 500) {
    return {
      status: 'uncertain',
      code: code ?? (httpStatus === 0 ? 'NETWORK_ERROR' : 'INTERNAL_ERROR'),
      message:
        'Could not confirm whether this invite was created. Check Pending invites below or get a fresh link.',
      buySeatsUrl: null,
    };
  }

  return {
    status: 'failed',
    code,
    message: serverError ?? `Invite failed (HTTP ${httpStatus})`,
    buySeatsUrl: null,
  };
}

export function didPreflightChange(
  previousPlan: BulkInvitePlan,
  previousEvaluation: BulkInviteSeatEvaluation,
  nextPlan: BulkInvitePlan,
  nextEvaluation: BulkInviteSeatEvaluation,
): boolean {
  if (previousPlan.rows.length !== nextPlan.rows.length) return true;
  for (let i = 0; i < previousPlan.rows.length; i += 1) {
    const prev = previousPlan.rows[i]!;
    const next = nextPlan.rows[i]!;
    if (
      prev.email !== next.email ||
      prev.status !== next.status ||
      prev.alreadyMember !== next.alreadyMember
    ) {
      return true;
    }
  }
  return (
    previousPlan.newValidCount !== nextPlan.newValidCount ||
    previousPlan.alreadyMemberCount !== nextPlan.alreadyMemberCount ||
    previousEvaluation.allowed !== nextEvaluation.allowed ||
    previousEvaluation.blockedReason !== nextEvaluation.blockedReason ||
    previousEvaluation.seatsNeeded !== nextEvaluation.seatsNeeded ||
    previousEvaluation.seatsLeft !== nextEvaluation.seatsLeft ||
    previousEvaluation.seatLimit !== nextEvaluation.seatLimit
  );
}

export async function runBulkInvite(
  plan: BulkInvitePlan,
  role: BulkInviteRole,
  sendOne: (email: string, role: BulkInviteRole) => Promise<BulkInviteSendResponse>,
  onProgress?: (results: BulkInviteRowResult[]) => void,
): Promise<BulkInviteRowResult[]> {
  const results: BulkInviteRowResult[] = [];
  let seatStop: {
    status: 'seat_limit' | 'seat_frozen';
    code: string;
    message: string;
    buySeatsUrl: string | null;
  } | null = null;

  for (const row of plan.rows) {
    if (row.status === 'invalid') {
      results.push({
        email: row.email,
        status: 'invalid',
        code: 'INVALID_EMAIL',
        message: 'Invalid email address (not sent)',
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
        buySeatsUrl: null,
      });
      onProgress?.([...results]);
      continue;
    }

    if (row.alreadyMember) {
      results.push({
        email: row.email,
        status: 'already_member',
        code: 'ALREADY_MEMBER',
        message: 'Already an active member (not sent)',
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
        buySeatsUrl: null,
      });
      onProgress?.([...results]);
      continue;
    }

    if (seatStop) {
      results.push({
        email: row.email,
        status: seatStop.status,
        code: seatStop.code,
        message: seatStop.message,
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
        buySeatsUrl: seatStop.buySeatsUrl,
      });
      onProgress?.([...results]);
      continue;
    }

    try {
      const response = await sendOne(row.email, role);
      if (response.ok) {
        const inviteUrl =
          typeof response.body?.invite_url === 'string' && response.body.invite_url
            ? response.body.invite_url
            : null;
        const expiresAt =
          typeof response.body?.expires_at === 'string' && response.body.expires_at
            ? response.body.expires_at
            : null;
        if (inviteUrl) {
          results.push({
            email: row.email,
            status: 'invited',
            code: null,
            message: 'Invitation created',
            inviteUrl,
            expiresAt,
            pendingInviteId: null,
            buySeatsUrl: null,
            ...emailedFrom(response.body),
          });
        } else {
          results.push({
            email: row.email,
            status: 'uncertain',
            code: 'MISSING_INVITE_URL',
            message: 'Invite may have been created without returning a link. Check Pending invites below.',
            inviteUrl: null,
            expiresAt,
            pendingInviteId: null,
            buySeatsUrl: null,
          });
        }
      } else {
        const classified = classifyInviteError(response.status, response.body);
        results.push({
          email: row.email,
          ...classified,
          inviteUrl: null,
          expiresAt: null,
          // Only an answer that the address is invited names one, and only to who may send it again.
          pendingInviteId: typeof response.body?.invite_id === 'string' ? response.body.invite_id : null,
        });
        if (role !== 'guest' && (classified.status === 'seat_limit' || classified.status === 'seat_frozen')) {
          seatStop = {
            status: classified.status,
            code: classified.code ?? (classified.status === 'seat_limit' ? 'SEAT_LIMIT_REACHED' : 'SEAT_GROWTH_FROZEN'),
            message:
              classified.status === 'seat_limit'
                ? 'Not sent: workspace seat limit reached'
                : 'Not sent: adding people is paused',
            buySeatsUrl: classified.buySeatsUrl,
          };
        }
      }
    } catch {
      const classified = classifyInviteError(0, null);
      results.push({
        email: row.email,
        ...classified,
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
      });
    }

    onProgress?.([...results]);
  }

  return results;
}

/**
 * The newest open invitation to an address, if any, one that ran out too: whoever has one is no member yet, whatever the
 * plan calls them. `invites` is newest first.
 */
export function openInviteTo(email: string, invites: readonly PendingInviteRef[]): PendingInviteRef | undefined {
  const key = email.trim().toLowerCase();
  return invites.find((invite) => invite.status !== 'accepted' && invite.email.trim().toLowerCase() === key);
}

export function reconcileUncertainInvites(
  results: BulkInviteRowResult[],
  invites: PendingInviteRef[],
  viewerIsOwner = false,
): BulkInviteRowResult[] {
  /** Its id only for who can send it again. */
  const renewable = (invite: PendingInviteRef) => (viewerIsOwner || !(invite.owner_only ?? invite.role === 'admin') ? invite.id : null);
  const newestByEmail = new Map<string, PendingInviteRef>();
  const pendingByEmail = new Map<string, PendingInviteRef>();
  for (const invite of invites) {
    const key = invite.email.trim().toLowerCase();
    if (key && !newestByEmail.has(key)) newestByEmail.set(key, invite);
    if (invite.status !== 'pending') continue;
    if (key && !pendingByEmail.has(key)) {
      pendingByEmail.set(key, invite);
    }
  }

  return results.map((row) => {
    const open = row.status === 'already_member' ? openInviteTo(row.email, invites) : undefined;
    if (open) {
      return { ...row, status: 'already_invited', code: 'ALREADY_INVITED', message: 'Already invited, and not here yet.', pendingInviteId: renewable(open) };
    }
    const key = row.email.trim().toLowerCase();
    if (row.status === 'invited') {
      // Whoever has a password is in at once, so theirs is not a pending one; its id still tells what became of its email.
      const made = newestByEmail.get(key);
      return made ? { ...row, pendingInviteId: made.id, expiresAt: row.expiresAt ?? made.expires_at } : row;
    }

    const match = pendingByEmail.get(key);
    if (!match) return row;

    if (row.status === 'uncertain') {
      return {
        ...row,
        status: 'created_link_recoverable',
        message: renewable(match)
          ? 'Invite was created and saved in Pending invites. Use Get link to generate a fresh invite URL.'
          : 'Invite was created and saved in Pending invites. Only the owner can get a fresh link for it.',
        pendingInviteId: renewable(match),
        expiresAt: match.expires_at,
      };
    }

    return row;
  });
}

export function buildInviteMailtoHref(
  email: string,
  inviteUrl: string,
  workspaceName?: string,
): string | null {
  const cleanEmail = email.trim();
  if (!cleanEmail || !inviteUrl) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(inviteUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return null;
  }

  const label = workspaceName?.trim() ? `${workspaceName.trim()} on Deft` : 'Deft';
  const subject = `You're invited to join ${label}`;
  const body =
    `Hi,\n\n` +
    `You have been invited to join ${label}. Open this personal link to set your password and sign in (expires in 7 days):\n\n` +
    `${parsedUrl.toString()}\n`;

  return `mailto:${encodeURIComponent(cleanEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

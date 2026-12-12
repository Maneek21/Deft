// Only these exports can satisfy service imports from the two routes and socket.
// Keep a separate, unusable DB for socket queries (including call recipients).
import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';

export function unexpected() {
  writeSync(2, 'Unexpected access: service\n');
  process.exit(86);
}
export const fixture = {};
export const db = new Proxy({}, {
  get(_, key) {
    if (import.meta.url.endsWith('?socket') || !fixture.db?.[key]) unexpected();
    return fixture.db[key];
  },
});
export const webSessionEvents = new EventEmitter();
export function emitWebSessionRevocations(ids) {
  for (const id of ids) webSessionEvents.emit('revoked', id);
}
export const isPausedStart = () => false;
export const socketAllowedWebOrigins = () => [];
export const socketOriginAllowed = () => true;
export const requireOrgAdminOrOwner = async () => ({ role: 'owner' });
export const requireSpaceMembership = async () => true;
export const canSelfJoinPublicSpaces = async () => true;
export const peopleViewer = async () => ({}), personVisibleSql = () => 0;
export const lockMembership = async () => ({
  account: {}, membership: { id: 'member', role: 'member', is_active: true },
});
export const authorizeMembershipOperation = async () => null;
export const checkMembershipOperation = async () => null;
export const lockRoomAccessChange = async () => {};
export const recordMembershipChange = async () => {};
export const cancelPendingScheduledMessagesForSpace = async () => {};
export const closeLostRoomActionsInTx = async () => ['action'];
export const applyAccessLossInTx = async () => ({});
export const endDriveAccessOnDepartureInTx = async () => [{}];
export const finishLostRoomCancellations = () => fixture.finish('receipts');
export const finishAccessLoss = () => fixture.finish('documents');
export const finishDriveLosses = () => fixture.finish('drives');
export class MembershipGuardError extends Error {}
export class PrincipalCannotHoldAccessError extends Error {}
export default { decode: () => ({ user_id: 'target' }) };
export const postgresTextSchema = { min: () => ({}), nullable: () => ({ optional: () => ({}) }) };

// Opaque table identities for the fake query builder.
export const spaces = {}, spaceMembers = {}, orgMembers = {}, invites = {}, webSessions = {};
export const agentEmployees = {}, users = {}, messages = {}, agentChannelTokens = {}, mcpTokens = {};
export const apiKeys = {}, oauthGrants = {}, oauthAccessTokens = {}, oauthRefreshTokens = {};
export const projects = {}, tasks = {}, taskAssignees = {}, teamMembers = {}, teams = {};
export const userGroupMembers = {}, userGroups = {}, wikiPages = {}, documents = {}, drives = {};
export const eq = () => 0, and = eq, ne = eq, asc = eq, desc = eq, inArray = eq, isNull = eq;
export const sql = Object.assign(() => 0, { raw: eq });
export const readableSpaceSql = eq, visibleTaskSql = eq, canHoldDocumentAccessSql = eq;

// Unused imports must fail even inside best-effort handlers.
export {
  unexpected as createNotificationIfAllowed, unexpected as verifyWebAccess,
  unexpected as requireActiveOrgMembership, unexpected as getActiveOrgMembership,
  unexpected as canSeePerson, unexpected as visiblePersonIds, unexpected as taskAliasColumns,
  unexpected as PAUSED_ERROR, unexpected as roomReadMarker, unexpected as canReadSpace,
  unexpected as DEFTY_EMAIL, unexpected as withoutHiddenEmails, unexpected as emailFor,
  unexpected as parseSharedCursor, unexpected as spaceDocuments, unexpected as OrgMembershipError,
  unexpected as markChatMentionsSeen, unexpected as env, unexpected as visibleLiveMemberForOrg,
  unexpected as buySeatsUrlFor, unexpected as getSeatStatus, unexpected as reserveSeat,
  unexpected as withSeatRetry, unexpected as buildInviteUrl, unexpected as buildRecoveryUrl,
  unexpected as roleMustHaveSecondStep, unexpected as userTwoStep, unexpected as emitDocumentAccessChanged,
  unexpected as canHoldDocumentAccessLocked, unexpected as finishDriveHandover,
  unexpected as handOverPersonalDriveInTx, unexpected as personalDriveToHandOverInTx,
  unexpected as visibleProjectSql, unexpected as canSignIn, unexpected as isReservedAccountEmail,
  unexpected as visibleWikiPageCondition, unexpected as isProtectedMembership, unexpected as recordPrivilege,
};

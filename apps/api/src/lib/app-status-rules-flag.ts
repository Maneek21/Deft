// Switch for app-record status rules (when a record's status changes, set its
// owner or stamp today's date).
//
// Explicit DEFT_APP_STATUS_RULES_ENABLED overrides in every environment:
//   - 'true' | '1'  -> ON
//   - 'false' | '0' -> OFF
// When unset, defaults ON in development and test (NODE_ENV !== 'production')
// and OFF in production until the owner enables it.
//
// Off means: the rule routes answer 404, and stored rules are not applied to
// record updates. Nothing is deleted, so turning it back on restores them.

/** True when app-record status rules are enabled for this process. */
export function appStatusRulesEnabled(): boolean {
  const raw = process.env.DEFT_APP_STATUS_RULES_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return process.env.NODE_ENV !== 'production';
}

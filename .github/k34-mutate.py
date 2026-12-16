"""Throwaway mutation patches for the K34 checks (measure branch only).

M1: the counts memo ends on a write to the person's own items but not on an access change
    (it compares a fingerprint of the person's items instead of the database snapshot).
M2: the back-fill skip condition removed (the back-fill always runs).
M3: the back-fill skips whenever any quiet run was remembered, whatever was committed since.
M4: the rule key ignores the settings (a settings change keeps old counts).
M5: the app-run reconciled lookup without the person bound (back to the workspace's events).
M6: the recovery flag ignored (a standby's snapshot used as a state).
M7: the cursor built from the page's last row, kept by the re-read or not.
M8: the lookahead row not re-checked (the re-read gets the page only).
M9: the back-fill remembers the ending snapshot as quiet unconditionally.
M10: the rows hydration dropped and the lookahead go back through the resolving call.
"""
import io
import sys

mode = sys.argv[1]
path = {
    'M4': 'apps/api/src/lib/attention-read-memo.ts',
    'M5': 'apps/api/src/lib/app-run-maintenance-attention.ts',
    'M6': 'apps/api/src/lib/attention-read-memo.ts',
}.get(mode, 'apps/api/src/routes/attention.ts')
s = io.open(path, encoding='utf8').read()


def swap(old, new):
    global s
    assert s.count(old) == 1, (mode, old)
    s = s.replace(old, new)


REMEMBER = """    if (backfillState !== null && await attentionReadState(attentionRuleKey()) === backfillState) {
      rememberQuietBackfill(user.org_id, user.id, backfillState);
"""

if mode == 'M1':
    fingerprint = """async function personItemsFingerprint(executor: { execute: typeof db.execute }, orgId: string, userId: string) {
  const result = await executor.execute(sql`SELECT count(*)::text || ':' || coalesce(max(updated_at)::text, '') || ':' || coalesce(sum(version), 0)::text AS f
    FROM attention_items WHERE org_id = ${orgId} AND user_id = ${userId}`);
  return (result as unknown as { rows: Array<{ f: string }> }).rows[0]!.f;
}

async function readOpenCounts("""
    swap('async function readOpenCounts(', fingerprint)
    swap('memoizedAttentionCounts(orgId, userId, await attentionReadState(ruleKey))',
         'memoizedAttentionCounts(orgId, userId, await personItemsFingerprint(db, orgId, userId))')
    swap('state: await attentionReadState(countedKey, tx),', 'state: await personItemsFingerprint(tx, orgId, userId),')
elif mode == 'M2':
    swap('if (!backfillQuietAt(user.org_id, user.id, backfillState)) {', 'if (true) {')
elif mode == 'M3':
    swap('if (!backfillQuietAt(user.org_id, user.id, backfillState)) {',
         "if (!(backfillQuietAt(user.org_id, user.id, backfillState) || anyQuiet.has(`${user.org_id}:${user.id}`))) {")
    swap(REMEMBER, REMEMBER + "      anyQuiet.add(`${user.org_id}:${user.id}`);\n")
    swap("export const attentionRoutes = new Hono();", "export const attentionRoutes = new Hono();\nconst anyQuiet = new Set<string>();")
elif mode == 'M4':
    swap("return `sheets=${settings.sheets ? 1 : 0}`;", "return settings ? 'sheets' : '';")
elif mode == 'M5':
    swap('eq(attentionEvents.org_id, orgId), inArray(attentionEvents.user_id, recipients),', 'eq(attentionEvents.org_id, orgId),')
elif mode == 'M6':
    swap('return row.recovery === false ? row.snapshot : null;', 'return row.snapshot;')
elif mode == 'M7':
    swap('const lastKept = page.filter((row) => checked.has(row.id)).at(-1);', 'const lastKept = page.at(-1);')
elif mode == 'M8':
    swap('await filterVisibleAttentionItems(user.id, rows, { resolve })', 'await filterVisibleAttentionItems(user.id, page, { resolve })')
elif mode == 'M9':
    swap(REMEMBER, """    {
      rememberQuietBackfill(user.org_id, user.id, await attentionReadState(attentionRuleKey()));
""")
elif mode == 'M10':
    swap('await filterVisibleAttentionItems(user.id, rows, { resolve })', 'await filterVisibleAttentionItems(user.id, rows)')
else:
    raise SystemExit(f'unknown mode {mode}')

io.open(path, 'w', encoding='utf8', newline='\n').write(s)
print(f'{mode} applied')

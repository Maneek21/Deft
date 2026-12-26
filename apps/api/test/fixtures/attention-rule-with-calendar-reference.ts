/**
 * Release 170's Inbox rule (attention-rule-170-reference.ts) with the one rule
 * added since: a `calendar` item is for an active member of its workspace, and,
 * as every type with a rule, only where the scope names the type. What the
 * notices of an event need besides is in event-replies-db.test.ts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { attentionItems } from '@deft/db/schema';
import type { AttentionSourceScope } from '../../src/lib/attention.js';
import { visibleAttentionCondition as release170 } from './attention-rule-170-reference.js';

export function visibleAttentionCondition(userId: string, scope: AttentionSourceScope): SQL {
  const types = scope === 'all' ? ['calendar'] : 'types' in scope ? scope.types : scope;
  return sql`(${release170(userId, scope)} AND (${attentionItems.source_type} <> 'calendar' OR (${sql.raw(String(types.includes('calendar')))}
    AND EXISTS (SELECT 1 FROM org_members calendar_member WHERE calendar_member.org_id = ${attentionItems.org_id}
      AND calendar_member.user_id = ${userId} AND calendar_member.is_active))))`;
}

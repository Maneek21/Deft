-- Status rules for app records. Add-only.
-- When a record's status field changes to a chosen value, a rule sets the
-- record's owner (assign_to) or stamps today's date (set_date_today). Only
-- workspace owners and admins manage rules; the API applies a rule inside the
-- record update that triggered it (apps/api/src/lib/module-status-rules.ts).
-- A rule whose assignee's membership row is deleted keeps its row with no
-- assignee, so the admin sees it needs attention instead of losing it.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
CREATE TABLE module_status_rules (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  installation_id text NOT NULL,
  collection_key text NOT NULL,
  trigger_field_key text NOT NULL,
  to_value text NOT NULL,
  action text NOT NULL,
  target_field_key text NOT NULL,
  assignee_user_id text,
  only_if_empty boolean NOT NULL DEFAULT false,
  is_enabled boolean NOT NULL DEFAULT true,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT module_status_rules_org_installation_fk FOREIGN KEY (org_id, installation_id) REFERENCES module_installations (org_id, id) ON DELETE CASCADE,
  CONSTRAINT module_status_rules_org_assignee_fk FOREIGN KEY (org_id, assignee_user_id) REFERENCES org_members (org_id, user_id) ON DELETE SET NULL (assignee_user_id),
  CONSTRAINT module_status_rules_action_check CHECK (action IN ('assign_to', 'set_date_today')),
  CONSTRAINT module_status_rules_assignee_action_check CHECK (action = 'assign_to' OR assignee_user_id IS NULL),
  CONSTRAINT module_status_rules_keys_not_empty CHECK (length(btrim(collection_key)) > 0 AND length(btrim(trigger_field_key)) > 0 AND length(btrim(target_field_key)) > 0 AND length(to_value) > 0),
  CONSTRAINT module_status_rules_target_not_trigger CHECK (target_field_key <> trigger_field_key),
  CONSTRAINT module_status_rules_deleted_state_check CHECK ((is_deleted AND deleted_at IS NOT NULL) OR (NOT is_deleted AND deleted_at IS NULL))
);

-- The record-update lookup: the live rules of one record type.
CREATE INDEX module_status_rules_collection_idx ON module_status_rules (org_id, installation_id, collection_key) WHERE is_deleted = false;

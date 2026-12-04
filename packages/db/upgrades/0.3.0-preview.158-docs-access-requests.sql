-- Connected documents, sharing basics: requests for access to a document and
-- three notification labels. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.

-- A person's request for access to a document (B1; B3 grants and declines
-- it): the access asked for (role_requested, 'view' or 'edit') and where it
-- stands ('pending', then 'granted' or 'declined'). A decided request has
-- decided_at; decided_by names who decided, or nobody when the request was
-- closed without a decider (a requester who has left). A pending request
-- names no decider.
-- One pending request per person and document. A request is closed by its
-- status and never deleted, so there is no is_deleted. The document key is
-- org-qualified.
CREATE TABLE document_access_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  document_id text NOT NULL,
  requester_user_id text NOT NULL REFERENCES users(id),
  role_requested text NOT NULL DEFAULT 'view' CHECK (role_requested IN ('view', 'edit')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'granted', 'declined')),
  decided_by text REFERENCES users(id),
  decided_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_access_requests_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id),
  CONSTRAINT document_access_requests_decision_check CHECK ((status = 'pending') = (decided_at IS NULL)),
  CONSTRAINT document_access_requests_pending_decider_check CHECK (status <> 'pending' OR decided_by IS NULL)
);

-- One pending request per person and document.
CREATE UNIQUE INDEX document_access_requests_pending_key ON document_access_requests (org_id, document_id, requester_user_id)
  WHERE status = 'pending';

-- A person's requests, newest last.
CREATE INDEX document_access_requests_requester_idx ON document_access_requests (org_id, requester_user_id, created_at);

-- users are global, so the requester, and the decider when one is named,
-- must have an org_members row in the row's workspace, as
-- document_user_settings_member_check holds a person's setting. A trigger
-- rather than a foreign key to org_members, so membership rows stay free to
-- change; it runs only when the org, the requester or the decider is set, so
-- a departed person's request can still be read and closed.
CREATE FUNCTION document_access_request_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.requester_user_id) THEN
    RAISE EXCEPTION 'document_access_requests: user % is not in workspace %', NEW.requester_user_id, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.decided_by IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.decided_by) THEN
    RAISE EXCEPTION 'document_access_requests: user % is not in workspace %', NEW.decided_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_access_requests_member_check
  BEFORE INSERT OR UPDATE OF org_id, requester_user_id, decided_by ON document_access_requests
  FOR EACH ROW EXECUTE FUNCTION document_access_request_member_check();

-- A person suggested an edit to a document (Phase E), a person asked for
-- access to one (B3), and an agent's edit suggestion expired (B4). Nothing
-- in this file uses them.
ALTER TYPE notification_type ADD VALUE 'document_suggestion';
ALTER TYPE notification_type ADD VALUE 'document_access_request';
ALTER TYPE notification_type ADD VALUE 'document_suggestion_expired';

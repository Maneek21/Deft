-- Stars on files in drives: a person's starred drive files, shown with their
-- starred documents on Drive Home. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- doc_favorites holds starred documents and drives; its target_type CHECK
-- can't gain a third type without dropping it, so drive files get their own
-- table. A star gives no access: the API lists a starred file only while its
-- drive still lets the person view it. Deleting a file for good (or the trash
-- sweep) removes its stars with it.
CREATE TABLE drive_file_favorites (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  user_id text NOT NULL REFERENCES users(id),
  drive_file_id text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT drive_file_favorites_file_fk FOREIGN KEY (org_id, drive_file_id) REFERENCES drive_files (org_id, id) ON DELETE CASCADE,
  CONSTRAINT drive_file_favorites_user_file_key UNIQUE (user_id, drive_file_id)
);

-- The person must be in the star's workspace, as doc_favorites' user is
-- (doc_member_user_check). It runs only when the org or the user changes.
CREATE FUNCTION drive_file_favorite_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.user_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'drive_file_favorites: user % is not in workspace %', NEW.user_id, NEW.org_id
    USING ERRCODE = 'foreign_key_violation';
END;
$$;

CREATE TRIGGER drive_file_favorites_user_member_check
  BEFORE INSERT OR UPDATE OF org_id, user_id ON drive_file_favorites
  FOR EACH ROW EXECUTE FUNCTION drive_file_favorite_member_check();

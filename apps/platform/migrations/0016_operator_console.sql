CREATE TABLE momo_brand_template_heads (
  id uuid PRIMARY KEY,
  current_revision integer NOT NULL CHECK (current_revision > 0),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE momo_brand_template_revisions (
  template_id uuid NOT NULL REFERENCES momo_brand_template_heads(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK (revision > 0),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  brand jsonb NOT NULL CHECK (jsonb_typeof(brand) = 'object'),
  actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (template_id, revision)
);
ALTER TABLE momo_brand_template_heads ADD CONSTRAINT momo_brand_template_current_revision
  FOREIGN KEY(id,current_revision) REFERENCES momo_brand_template_revisions(template_id,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX momo_brand_template_created_idx ON momo_brand_template_heads(created_at DESC,id DESC);

CREATE FUNCTION momo_reject_brand_revision_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Brand template revisions are immutable' USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER momo_brand_template_revision_immutable BEFORE UPDATE OR DELETE ON momo_brand_template_revisions
  FOR EACH ROW EXECUTE FUNCTION momo_reject_brand_revision_change();

ALTER TABLE momo_console_operator_requests DROP CONSTRAINT momo_console_operator_scope;
ALTER TABLE momo_console_operator_requests ADD CONSTRAINT momo_console_operator_scope CHECK (scope IN (
  'software-plans','software-grants','slack-management',
  'brand-template.create','brand-template.revise','brand-template.archive','brand-template.apply'
));

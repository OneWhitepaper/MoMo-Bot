CREATE TABLE momo_software_plan_revisions (
  plan_key text NOT NULL CONSTRAINT momo_software_plan_key CHECK (plan_key ~ '^[a-z][a-z0-9-]{1,30}$'),
  revision bigint NOT NULL CONSTRAINT momo_software_plan_revision CHECK (revision BETWEEN 1 AND 9007199254740991),
  label text NOT NULL CONSTRAINT momo_software_plan_label CHECK (length(label) BETWEEN 1 AND 80 AND label = btrim(label)),
  features text[] NOT NULL CONSTRAINT momo_software_plan_features CHECK (
    cardinality(features) BETWEEN 1 AND 5 AND features = array_remove(ARRAY[
      CASE WHEN 'branding' = ANY(features) THEN 'branding' END,
      CASE WHEN 'budgets' = ANY(features) THEN 'budgets' END,
      CASE WHEN 'hostedAccess' = ANY(features) THEN 'hostedAccess' END,
      CASE WHEN 'managedModels' = ANY(features) THEN 'managedModels' END,
      CASE WHEN 'pricing' = ANY(features) THEN 'pricing' END
    ],NULL)
  ),
  max_grant_days integer NOT NULL CONSTRAINT momo_software_plan_max_grant_days CHECK (max_grant_days BETWEEN 1 AND 365),
  created_by text NOT NULL CONSTRAINT momo_software_plan_creator CHECK (length(created_by) BETWEEN 1 AND 256),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (plan_key,revision)
);

CREATE FUNCTION momo_reject_software_plan_revision_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Software plan revisions are immutable' USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER momo_software_plan_revision_immutable BEFORE UPDATE OR DELETE ON momo_software_plan_revisions
  FOR EACH ROW EXECUTE FUNCTION momo_reject_software_plan_revision_change();

CREATE TABLE momo_workspace_software_grants (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  plan_key text NOT NULL,
  plan_revision bigint NOT NULL,
  issued_by text NOT NULL CONSTRAINT momo_software_grant_issuer CHECK (length(issued_by) BETWEEN 1 AND 256),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CONSTRAINT momo_software_grant_expiry CHECK (expires_at > created_at),
  ended_at timestamptz,
  end_reason text CONSTRAINT momo_software_grant_end_reason CHECK (end_reason IN ('revoked','replaced')),
  ended_by text CONSTRAINT momo_software_grant_ender CHECK (length(ended_by) BETWEEN 1 AND 256),
  CONSTRAINT momo_software_grant_end CHECK (
    (ended_at IS NULL AND end_reason IS NULL AND ended_by IS NULL)
      OR (ended_at IS NOT NULL AND ended_at >= created_at AND end_reason IS NOT NULL AND (end_reason = 'revoked' OR ended_by IS NOT NULL))
  ),
  CONSTRAINT momo_software_grant_workspace FOREIGN KEY (workspace_id,organization_id) REFERENCES momo_workspaces (id,organization_id) ON DELETE RESTRICT,
  CONSTRAINT momo_software_grant_plan FOREIGN KEY (plan_key,plan_revision) REFERENCES momo_software_plan_revisions (plan_key,revision) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX momo_software_grant_unended_idx ON momo_workspace_software_grants (workspace_id) WHERE ended_at IS NULL;
CREATE INDEX momo_software_grant_history_idx ON momo_workspace_software_grants (workspace_id,created_at DESC,id DESC);

CREATE TABLE momo_workspace_software_grant_heads (
  workspace_id uuid PRIMARY KEY REFERENCES momo_workspaces (id) ON DELETE RESTRICT,
  revision bigint NOT NULL CONSTRAINT momo_software_grant_head_revision CHECK (revision BETWEEN 1 AND 9007199254740991)
);

CREATE TABLE momo_console_operator_requests (
  actor_id text NOT NULL CONSTRAINT momo_console_operator_actor CHECK (length(actor_id) BETWEEN 1 AND 256),
  scope text NOT NULL CONSTRAINT momo_console_operator_scope CHECK (scope IN ('software-plans','software-grants','slack-management')),
  request_id uuid NOT NULL,
  resource_id text NOT NULL CONSTRAINT momo_console_operator_resource CHECK (length(resource_id) BETWEEN 1 AND 128),
  request_digest text NOT NULL CONSTRAINT momo_console_operator_digest CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  result_json text CONSTRAINT momo_console_operator_result CHECK (octet_length(result_json) <= 8192 AND jsonb_typeof(result_json::jsonb) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (actor_id,scope,request_id)
);

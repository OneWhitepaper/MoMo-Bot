CREATE TABLE momo_cloud_homes (
  machine_id text PRIMARY KEY CHECK (machine_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$'),
  binding_id uuid NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('home','team')),
  public_origin text NOT NULL UNIQUE CHECK (public_origin ~ '^https://[a-z0-9][a-z0-9.-]*(:[1-9][0-9]{0,4})?$'
    AND COALESCE(substring(public_origin FROM ':([0-9]{1,5})$')::integer <= 65535,true) AND public_origin !~ ':443$'),
  owner_user_id text REFERENCES "user" (id) ON DELETE RESTRICT,
  organization_id uuid REFERENCES momo_organizations (id) ON DELETE RESTRICT,
  team_id text CHECK (team_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  billing_account_id uuid NOT NULL REFERENCES momo_billing_accounts (id) ON DELETE RESTRICT,
  machine_token_hash text NOT NULL UNIQUE CHECK (machine_token_hash ~ '^[0-9a-f]{64}$'),
  bootstrap_secret text NOT NULL CHECK (length(bootstrap_secret) > 0),
  bootstrap_secret_hash text NOT NULL CHECK (bootstrap_secret_hash ~ '^[0-9a-f]{64}$'),
  signing_operation_id uuid NOT NULL UNIQUE,
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  access_epoch integer NOT NULL DEFAULT 1 CHECK (access_epoch > 0),
  model_epoch integer NOT NULL DEFAULT 1 CHECK (model_epoch > 0),
  last_rotation_from_generation integer CHECK (last_rotation_from_generation > 0),
  model_lease_expires_at timestamptz,
  last_seen_at timestamptz,
  machine_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (binding_id,billing_account_id),
  CHECK ((role = 'home' AND owner_user_id IS NOT NULL AND organization_id IS NULL AND team_id IS NULL)
    OR (role = 'team' AND owner_user_id IS NULL AND organization_id IS NOT NULL AND team_id IS NOT NULL AND team_id <> organization_id::text))
);
CREATE INDEX momo_cloud_homes_org_idx ON momo_cloud_homes (organization_id,binding_id) WHERE revoked_at IS NULL;
CREATE FUNCTION momo_cloud_home_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.machine_id,NEW.binding_id,NEW.role,NEW.public_origin,NEW.owner_user_id,NEW.organization_id,NEW.team_id,NEW.billing_account_id)
    IS DISTINCT FROM ROW(OLD.machine_id,OLD.binding_id,OLD.role,OLD.public_origin,OLD.owner_user_id,OLD.organization_id,OLD.team_id,OLD.billing_account_id)
    OR (OLD.revoked_at IS NOT NULL AND NEW IS DISTINCT FROM OLD)
  THEN RAISE EXCEPTION 'cloud home identity is immutable' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_cloud_home_identity_immutable BEFORE UPDATE ON momo_cloud_homes
  FOR EACH ROW EXECUTE FUNCTION momo_cloud_home_identity_immutable();

CREATE TABLE momo_cloud_home_assignments (
  binding_id uuid PRIMARY KEY REFERENCES momo_cloud_homes (binding_id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK (revision > 0),
  catalog jsonb NOT NULL CHECK (momo_model_catalog_valid(catalog,false)),
  credential_quota integer NOT NULL CHECK (credential_quota > 0),
  credential_ttl_seconds integer NOT NULL CHECK (credential_ttl_seconds BETWEEN 300 AND 86400),
  cleared_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE momo_runtime_credentials ALTER COLUMN organization_id DROP NOT NULL,
  ADD COLUMN cloud_home_binding_id uuid,
  ADD COLUMN cloud_home_generation integer,
  ADD COLUMN cloud_home_model_epoch integer,
  DROP CONSTRAINT momo_runtime_credentials_check,
  ADD CONSTRAINT momo_runtime_credential_subject CHECK (
    (organization_id IS NOT NULL AND num_nonnulls(device_id,binding_id) = 1
      AND num_nonnulls(cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch) = 0) OR
    (organization_id IS NULL AND num_nonnulls(device_id,binding_id) = 0
      AND cloud_home_binding_id IS NOT NULL AND cloud_home_generation IS NOT NULL AND cloud_home_generation > 0
      AND cloud_home_model_epoch IS NOT NULL AND cloud_home_model_epoch > 0)
  ),
  ADD FOREIGN KEY (cloud_home_binding_id,account_id) REFERENCES momo_cloud_homes (binding_id,billing_account_id),
  ADD UNIQUE (id,cloud_home_binding_id);
CREATE UNIQUE INDEX momo_runtime_credentials_cloud_active_idx ON momo_runtime_credentials (cloud_home_binding_id)
  WHERE cloud_home_binding_id IS NOT NULL AND status IN ('pending','delivered','ready','revoking');

ALTER TABLE momo_model_bearers ALTER COLUMN organization_id DROP NOT NULL,
  ADD COLUMN cloud_home_binding_id uuid REFERENCES momo_cloud_homes (binding_id),
  ADD COLUMN cloud_home_generation integer,
  ADD COLUMN cloud_home_model_epoch integer,
  DROP CONSTRAINT momo_model_bearers_check,
  DROP CONSTRAINT momo_workspace_bearer_authority,
  ADD CONSTRAINT momo_model_bearer_subject CHECK (
    (organization_id IS NOT NULL AND num_nonnulls(cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch) = 0 AND
      ((purpose = 'desktop_gateway' AND device_id IS NOT NULL AND binding_id IS NULL) OR
       (purpose = 'workspace_gateway' AND device_id IS NULL AND binding_id IS NOT NULL))) OR
    (purpose = 'cloud_home_gateway' AND organization_id IS NULL AND device_id IS NULL AND binding_id IS NULL
      AND cloud_home_binding_id IS NOT NULL AND cloud_home_generation IS NOT NULL AND cloud_home_generation > 0
      AND cloud_home_model_epoch IS NOT NULL AND cloud_home_model_epoch > 0)
  ),
  ADD CONSTRAINT momo_workspace_bearer_authority CHECK (
    (purpose = 'desktop_gateway' AND num_nonnulls(authority_expires_at,authorization_version,assignment_id,assignment_revision,credential_id) = 0) OR
    (purpose = 'workspace_gateway' AND (revoked_at IS NOT NULL OR num_nonnulls(authority_expires_at,authorization_version,assignment_id,assignment_revision,credential_id) = 5)) OR
    (purpose = 'cloud_home_gateway' AND authority_expires_at IS NULL AND authorization_version IS NULL AND assignment_id IS NULL
      AND assignment_revision IS NOT NULL AND credential_id IS NOT NULL)
  ),
  ADD FOREIGN KEY (credential_id,cloud_home_binding_id) REFERENCES momo_runtime_credentials (id,cloud_home_binding_id);
CREATE UNIQUE INDEX momo_cloud_home_bearer_active_idx ON momo_model_bearers (cloud_home_binding_id)
  WHERE purpose = 'cloud_home_gateway' AND revoked_at IS NULL;

CREATE TABLE momo_cloud_home_audit (
  id uuid PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES momo_cloud_homes (binding_id),
  database_role text NOT NULL DEFAULT current_user,
  actor_user_id text REFERENCES "user" (id) ON DELETE RESTRICT,
  event text NOT NULL CHECK (event IN ('registered','rotated','revoked','models_set','models_cleared','member_changed')),
  generation integer NOT NULL CHECK (generation > 0),
  model_epoch integer NOT NULL CHECK (model_epoch > 0),
  assignment_revision integer CHECK (assignment_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE momo_membership_authorization_version AS integer;
ALTER TABLE momo_memberships
  ADD COLUMN authorization_version integer NOT NULL DEFAULT nextval('momo_membership_authorization_version') CHECK (authorization_version > 0);
ALTER SEQUENCE momo_membership_authorization_version OWNED BY momo_memberships.authorization_version;

ALTER TABLE momo_workspaces ADD UNIQUE (id, organization_id);
ALTER TABLE momo_billing_accounts ADD UNIQUE (id, organization_id);

CREATE TABLE momo_desktop_devices (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES momo_organizations (id),
  user_id text NOT NULL REFERENCES "user" (id),
  platform text NOT NULL CHECK (platform IN ('darwin', 'win32', 'linux')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  credential_hash text NOT NULL UNIQUE CHECK (credential_hash ~ '^[0-9a-f]{64}$'),
  credential_expires_at timestamptz NOT NULL,
  authorization_version integer NOT NULL CHECK (authorization_version > 0),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE INDEX momo_desktop_devices_member_idx ON momo_desktop_devices (organization_id, user_id);

CREATE TABLE momo_runtime_bindings (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  origin text NOT NULL CHECK (
    origin ~ '^(https://([a-z0-9][a-z0-9.-]*|\[[0-9a-f:]+\])|http://(localhost|127\.0\.0\.1|\[::1\]))(:[1-9][0-9]{0,4})?$'
    AND COALESCE(substring(origin FROM ':([0-9]{1,5})$')::integer <= 65535, true)
    AND origin !~ '(^https:.*:443$|^http:.*:80$)'
  ),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  authorization_version integer NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, organization_id) REFERENCES momo_workspaces (id, organization_id),
  UNIQUE (id, organization_id)
);
CREATE UNIQUE INDEX momo_runtime_bindings_active_idx ON momo_runtime_bindings (workspace_id) WHERE revoked_at IS NULL;

CREATE FUNCTION momo_model_catalog_valid(catalog jsonb, desktop boolean) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  provider text;
BEGIN
  IF jsonb_typeof(catalog) <> 'object' OR (catalog - ARRAY['anthropic', 'openai', 'openrouter']) <> '{}'::jsonb THEN
    RETURN false;
  END IF;
  FOREACH provider IN ARRAY ARRAY['anthropic', 'openai', 'openrouter'] LOOP
    IF jsonb_typeof(catalog -> provider) IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    IF jsonb_array_length(catalog -> provider) > 50 OR EXISTS (
      SELECT FROM jsonb_array_elements(catalog -> provider) AS entry(model)
      WHERE jsonb_typeof(model) <> 'string' OR octet_length(model #>> '{}') NOT BETWEEN 1 AND 255
        OR model #>> '{}' ~ '^[[:space:]]|[[:space:]]$|[[:cntrl:],*]'
        OR (desktop AND (model #>> '{}' COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,199}$' OR model #>> '{}' LIKE '%::%'))
    ) OR EXISTS (
      SELECT FROM jsonb_array_elements(catalog -> provider) AS entry(model) GROUP BY model HAVING count(*) > 1
    ) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN (SELECT count(DISTINCT model) <= 50 FROM jsonb_each(catalog) AS providers(provider, models)
          CROSS JOIN LATERAL jsonb_array_elements(models) AS entry(model));
END;
$$;

CREATE TABLE momo_model_assignments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES momo_organizations (id),
  workspace_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  catalog jsonb NOT NULL CHECK (momo_model_catalog_valid(catalog, workspace_id IS NULL)),
  credential_quota integer NOT NULL CHECK (credential_quota > 0),
  credential_ttl_seconds integer NOT NULL CHECK (credential_ttl_seconds BETWEEN 300 AND 86400),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, organization_id) REFERENCES momo_workspaces (id, organization_id)
);
CREATE UNIQUE INDEX momo_model_assignments_org_idx ON momo_model_assignments (organization_id) WHERE workspace_id IS NULL;
CREATE UNIQUE INDEX momo_model_assignments_workspace_idx ON momo_model_assignments (workspace_id) WHERE workspace_id IS NOT NULL;

CREATE TABLE momo_model_bearers (
  id uuid PRIMARY KEY,
  purpose text NOT NULL,
  organization_id uuid NOT NULL,
  device_id uuid,
  binding_id uuid,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  sealed_value text NOT NULL CHECK (length(sealed_value) > 0),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (device_id, organization_id) REFERENCES momo_desktop_devices (id, organization_id),
  FOREIGN KEY (binding_id, organization_id) REFERENCES momo_runtime_bindings (id, organization_id),
  CHECK ((purpose = 'desktop_gateway' AND device_id IS NOT NULL AND binding_id IS NULL)
      OR (purpose = 'workspace_gateway' AND device_id IS NULL AND binding_id IS NOT NULL))
);
CREATE INDEX momo_model_bearers_device_idx ON momo_model_bearers (device_id) WHERE device_id IS NOT NULL;
CREATE INDEX momo_model_bearers_binding_idx ON momo_model_bearers (binding_id) WHERE binding_id IS NOT NULL;

CREATE TABLE momo_runtime_credentials (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  device_id uuid,
  binding_id uuid,
  assignment_revision integer NOT NULL CHECK (assignment_revision > 0),
  authorization_version integer NOT NULL CHECK (authorization_version > 0),
  operation_id uuid NOT NULL UNIQUE,
  gateway_key_id text UNIQUE CHECK (gateway_key_id ~ '^[1-9][0-9]*$'),
  sealed_key text CHECK (length(sealed_key) > 0),
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'delivered', 'ready', 'revoking', 'revoked', 'failed')),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, organization_id) REFERENCES momo_billing_accounts (id, organization_id),
  FOREIGN KEY (device_id, organization_id) REFERENCES momo_desktop_devices (id, organization_id),
  FOREIGN KEY (binding_id, organization_id) REFERENCES momo_runtime_bindings (id, organization_id),
  CHECK (num_nonnulls(device_id, binding_id) = 1),
  CHECK (status NOT IN ('delivered', 'ready') OR (gateway_key_id IS NOT NULL AND sealed_key IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK (status <> 'revoked' OR sealed_key IS NULL),
  CHECK (status <> 'failed' OR (gateway_key_id IS NULL AND sealed_key IS NULL))
);
CREATE UNIQUE INDEX momo_runtime_credentials_device_active_idx ON momo_runtime_credentials (device_id)
  WHERE device_id IS NOT NULL AND status IN ('pending', 'delivered', 'ready', 'revoking');
CREATE UNIQUE INDEX momo_runtime_credentials_binding_active_idx ON momo_runtime_credentials (binding_id)
  WHERE binding_id IS NOT NULL AND status IN ('pending', 'delivered', 'ready', 'revoking');

CREATE TABLE momo_runtime_jobs (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('provision', 'rotate', 'revoke')),
  credential_id uuid NOT NULL REFERENCES momo_runtime_credentials (id),
  dedupe_key text NOT NULL UNIQUE,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  lease_until timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX momo_runtime_jobs_pending_idx ON momo_runtime_jobs (next_attempt_at, id) WHERE completed_at IS NULL;

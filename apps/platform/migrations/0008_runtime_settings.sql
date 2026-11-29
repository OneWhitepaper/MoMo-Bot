CREATE TABLE momo_runtime_desired_settings (
  workspace_id uuid PRIMARY KEY REFERENCES momo_workspaces (id) ON DELETE CASCADE,
  settings_revision bigint NOT NULL CHECK (settings_revision BETWEEN 1 AND 9007199254740991),
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE momo_runtime_snapshot_heads (
  workspace_id uuid PRIMARY KEY REFERENCES momo_workspaces (id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  input_ids jsonb NOT NULL CHECK (jsonb_typeof(input_ids) = 'object')
);

CREATE TABLE momo_runtime_settings_observations (
  binding_id uuid PRIMARY KEY REFERENCES momo_runtime_bindings (id) ON DELETE CASCADE,
  last_issued_at_ms bigint NOT NULL CHECK (last_issued_at_ms BETWEEN 1 AND 9007199254740991),
  last_seen_at timestamptz NOT NULL
);

CREATE TABLE momo_runtime_applied_settings (
  binding_id uuid PRIMARY KEY REFERENCES momo_runtime_bindings (id) ON DELETE CASCADE,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  snapshot_revision bigint NOT NULL CHECK (snapshot_revision BETWEEN 1 AND 9007199254740991),
  settings_revision bigint NOT NULL CHECK (settings_revision BETWEEN 0 AND 9007199254740991),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms BETWEEN 1 AND 9007199254740991),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms BETWEEN issued_at_ms + 1 AND issued_at_ms + 60000),
  installed jsonb NOT NULL CHECK (jsonb_typeof(installed) = 'object'),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL
);

CREATE SEQUENCE momo_workspace_member_authorization_version AS integer;
CREATE TABLE momo_workspace_members (
  workspace_id uuid NOT NULL REFERENCES momo_workspaces (id),
  user_id text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  authorization_version integer NOT NULL DEFAULT nextval('momo_workspace_member_authorization_version') CHECK (authorization_version > 0),
  member_version integer NOT NULL DEFAULT nextval('momo_workspace_member_authorization_version') CHECK (member_version > 0),
  PRIMARY KEY (workspace_id, user_id)
);
ALTER SEQUENCE momo_workspace_member_authorization_version OWNED BY momo_workspace_members.authorization_version;

ALTER TABLE momo_audit_events ADD COLUMN operator_id text CHECK (length(operator_id) BETWEEN 1 AND 256);

CREATE TABLE momo_product_entitlement_sources (
  kind text NOT NULL CHECK (kind IN ('direct_operator', 'software_plan')),
  id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES momo_workspaces (id),
  revoked_at timestamptz,
  PRIMARY KEY (kind, id),
  UNIQUE (kind, id, workspace_id),
  CHECK (kind <> 'direct_operator' OR id = workspace_id)
);

CREATE TABLE momo_product_entitlements (
  workspace_id uuid NOT NULL,
  source_kind text NOT NULL,
  source_id uuid NOT NULL,
  feature text NOT NULL CHECK (feature IN ('branding', 'budgets', 'pricing', 'hostedAccess', 'managedModels')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  operator_id text NOT NULL CHECK (length(operator_id) BETWEEN 1 AND 256),
  PRIMARY KEY (workspace_id, source_kind, source_id, feature),
  FOREIGN KEY (source_kind, source_id, workspace_id) REFERENCES momo_product_entitlement_sources (kind, id, workspace_id)
);
CREATE INDEX momo_product_entitlements_live_idx ON momo_product_entitlements (workspace_id, feature, expires_at DESC) WHERE revoked_at IS NULL;

ALTER TABLE momo_runtime_bindings ADD UNIQUE (id, workspace_id);
CREATE TABLE momo_handoff_requests (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (length(state) BETWEEN 32 AND 128),
  challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  code_id uuid,
  UNIQUE (id, code_id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'revoked')),
  user_id text,
  account_session_id text,
  member_version integer CHECK (member_version > 0),
  role text CHECK (role IN ('admin', 'member')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (binding_id, workspace_id) REFERENCES momo_runtime_bindings (id, workspace_id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  CHECK (status <> 'approved' OR num_nonnulls(user_id, account_session_id, member_version, role, code_id) = 5)
);
CREATE INDEX momo_handoff_requests_source_idx ON momo_handoff_requests (source_hash, created_at);
CREATE INDEX momo_handoff_requests_active_expiry_idx ON momo_handoff_requests (expires_at, id) WHERE status = 'pending';
CREATE INDEX momo_handoff_requests_pending_idx ON momo_handoff_requests (source_hash, expires_at) WHERE status = 'pending';
CREATE INDEX momo_handoff_requests_workspace_idx ON momo_handoff_requests (workspace_id, expires_at, id) WHERE status IN ('pending', 'approved');
CREATE INDEX momo_handoff_requests_unreferenced_idx ON momo_handoff_requests (expires_at, id) WHERE code_id IS NULL;

CREATE TABLE momo_handoff_reviews (
  request_id uuid PRIMARY KEY REFERENCES momo_handoff_requests (id) ON DELETE CASCADE,
  proof_hash text NOT NULL UNIQUE CHECK (proof_hash ~ '^[0-9a-f]{64}$'),
  user_id text NOT NULL,
  account_session_id text NOT NULL,
  email text NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  origin text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  workspace_member_version integer NOT NULL CHECK (workspace_member_version > 0),
  workspace_authorization_version integer NOT NULL CHECK (workspace_authorization_version > 0),
  organization_authorization_version integer NOT NULL CHECK (organization_authorization_version > 0),
  reviewed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > reviewed_at AND expires_at <= reviewed_at + interval '120 seconds')
);

CREATE TABLE momo_handoff_codes (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL UNIQUE,
  UNIQUE (id, request_id),
  FOREIGN KEY (request_id, id) REFERENCES momo_handoff_requests (id, code_id),
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  user_id text NOT NULL,
  account_session_id text NOT NULL,
  member_version integer NOT NULL CHECK (member_version > 0),
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  authority_expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (binding_id, workspace_id) REFERENCES momo_runtime_bindings (id, workspace_id),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '60 seconds')
);
ALTER TABLE momo_handoff_requests ADD FOREIGN KEY (code_id, id) REFERENCES momo_handoff_codes (id, request_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX momo_handoff_codes_workspace_idx ON momo_handoff_codes (workspace_id, LEAST(expires_at, authority_expires_at), id)
  WHERE revoked_at IS NULL AND consumed_at IS NULL;

CREATE TABLE momo_workspace_grants (
  id uuid PRIMARY KEY,
  code_id uuid NOT NULL UNIQUE REFERENCES momo_handoff_codes (id),
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  user_id text NOT NULL,
  account_session_id text NOT NULL,
  member_version integer NOT NULL CHECK (member_version > 0),
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  authority_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (binding_id, workspace_id) REFERENCES momo_runtime_bindings (id, workspace_id),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '720 hours')
);
CREATE INDEX momo_workspace_grants_workspace_idx ON momo_workspace_grants (workspace_id, LEAST(expires_at, authority_expires_at), id) WHERE revoked_at IS NULL;
CREATE INDEX momo_workspace_grants_console_idx ON momo_workspace_grants (workspace_id, binding_id, user_id, account_session_id, issued_at DESC, id DESC);

ALTER TABLE momo_runtime_credentials ADD COLUMN authority_expires_at timestamptz,
  ADD CONSTRAINT momo_workspace_native_authority CHECK (
    (binding_id IS NULL AND authority_expires_at IS NULL) OR
    (binding_id IS NOT NULL AND (authority_expires_at IS NOT NULL OR status IN ('revoking', 'revoked', 'failed')))
  );
ALTER TABLE momo_runtime_credentials ADD UNIQUE (id, binding_id, organization_id);
ALTER TABLE momo_model_assignments ADD UNIQUE (id, organization_id);
ALTER TABLE momo_model_bearers ADD COLUMN authority_expires_at timestamptz,
  ADD COLUMN authorization_version integer CHECK (authorization_version > 0),
  ADD COLUMN assignment_id uuid,
  ADD COLUMN assignment_revision integer CHECK (assignment_revision > 0),
  ADD COLUMN credential_id uuid,
  ADD FOREIGN KEY (assignment_id, organization_id) REFERENCES momo_model_assignments (id, organization_id),
  ADD FOREIGN KEY (credential_id, binding_id, organization_id) REFERENCES momo_runtime_credentials (id, binding_id, organization_id),
  ADD CONSTRAINT momo_workspace_bearer_authority CHECK (
    (purpose = 'desktop_gateway' AND num_nonnulls(authority_expires_at, authorization_version, assignment_id, assignment_revision, credential_id) = 0) OR
    (purpose = 'workspace_gateway' AND (revoked_at IS NOT NULL OR num_nonnulls(authority_expires_at, authorization_version, assignment_id, assignment_revision, credential_id) = 5))
  );
CREATE UNIQUE INDEX momo_workspace_bearer_active_idx ON momo_model_bearers (binding_id) WHERE purpose = 'workspace_gateway' AND revoked_at IS NULL;
CREATE INDEX momo_workspace_bearer_expiry_idx ON momo_model_bearers (LEAST(expires_at, authority_expires_at), id) WHERE purpose = 'workspace_gateway' AND revoked_at IS NULL;
CREATE INDEX momo_workspace_native_expiry_idx ON momo_runtime_credentials (LEAST(expires_at, authority_expires_at), id) WHERE binding_id IS NOT NULL AND status IN ('pending', 'delivered', 'ready');

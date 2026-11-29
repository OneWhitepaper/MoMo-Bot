CREATE TABLE momo_workspace_console_probes (
  ticket_hash text PRIMARY KEY CHECK (ticket_hash ~ '^[0-9a-f]{64}$'),
  nonce text NOT NULL UNIQUE CHECK (nonce ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  actor_id text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  account_session_id text NOT NULL,
  purpose jsonb NOT NULL CHECK (jsonb_typeof(purpose) = 'object' AND octet_length(purpose::text) <= 2048),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  FOREIGN KEY (workspace_id, organization_id) REFERENCES momo_workspaces (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (binding_id, workspace_id) REFERENCES momo_runtime_bindings (id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (binding_id, organization_id) REFERENCES momo_runtime_bindings (id, organization_id) ON DELETE CASCADE,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '15 seconds')
);
CREATE INDEX momo_workspace_console_probes_expiry_idx ON momo_workspace_console_probes (expires_at);
CREATE INDEX momo_workspace_console_probes_outstanding_idx ON momo_workspace_console_probes (binding_id, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE momo_workspace_console_probe_issues (
  id uuid PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES momo_runtime_bindings (id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL
);
CREATE INDEX momo_workspace_console_probe_issues_actor_idx ON momo_workspace_console_probe_issues (actor_id, issued_at);
CREATE INDEX momo_workspace_console_probe_issues_binding_idx ON momo_workspace_console_probe_issues (binding_id, issued_at);
CREATE INDEX momo_workspace_console_probe_issues_expiry_idx ON momo_workspace_console_probe_issues (issued_at);

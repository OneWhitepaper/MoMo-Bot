CREATE TABLE momo_workspace_slack_management (
  id uuid NOT NULL UNIQUE,
  workspace_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  bot_id text NOT NULL CHECK (bot_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  state text NOT NULL CHECK (state IN ('setup_requested','configured','recorded_connected','recorded_disconnected','unconfigured')),
  target_id text CHECK (target_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by text REFERENCES "user" (id) ON DELETE SET NULL,
  PRIMARY KEY (workspace_id, binding_id, bot_id),
  FOREIGN KEY (workspace_id, organization_id) REFERENCES momo_workspaces (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (binding_id, workspace_id) REFERENCES momo_runtime_bindings (id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (binding_id, organization_id) REFERENCES momo_runtime_bindings (id, organization_id) ON DELETE CASCADE,
  CHECK ((target_id IS NOT NULL) = (state IN ('configured','recorded_connected','recorded_disconnected')))
);
CREATE INDEX momo_workspace_slack_management_page_idx ON momo_workspace_slack_management (recorded_at DESC, id DESC);
CREATE INDEX momo_workspace_slack_management_requests_idx ON momo_workspace_slack_management (recorded_at DESC, id DESC) WHERE state = 'setup_requested';

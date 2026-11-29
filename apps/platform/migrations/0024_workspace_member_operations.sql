CREATE TABLE momo_workspace_member_operations (
  request_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES momo_organizations (id),
  workspace_id uuid NOT NULL REFERENCES momo_workspaces (id),
  user_id text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 256 AND user_id COLLATE "C" ~ '^[A-Za-z0-9_-]+$'),
  actor_user_id text NOT NULL,
  method text NOT NULL CHECK (method IN ('PATCH', 'DELETE')),
  expected_role text CHECK (expected_role IN ('admin', 'member')),
  role text CHECK (role IN ('admin', 'member')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((method = 'DELETE') = (role IS NULL))
);

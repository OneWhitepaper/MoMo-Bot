CREATE TABLE momo_platform_operators (
  user_id text PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);

CREATE TABLE momo_model_recharge_commands (
  operation_id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES momo_billing_accounts(id) ON DELETE RESTRICT,
  creator_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  expected_wallet_id text NOT NULL CHECK (expected_wallet_id ~ '^[1-9][0-9]{0,18}$'),
  quote_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','checking','mapped','rejected','cancelled')),
  receipt_id uuid,
  result_code text,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'mapped') = (receipt_id IS NOT NULL)),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK ((state IN ('rejected','cancelled')) = (result_code IS NOT NULL))
);
CREATE INDEX momo_model_recharge_recent ON momo_model_recharge_commands(account_id,created_at DESC);
CREATE INDEX momo_model_recharge_due ON momo_model_recharge_commands(next_attempt_at,operation_id) WHERE state IN ('queued','checking');

CREATE TABLE momo_recharge_operators (
  user_id text PRIMARY KEY REFERENCES momo_platform_operators(user_id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);

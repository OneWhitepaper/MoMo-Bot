CREATE TABLE momo_recharge_case_commands (
  operation_id uuid PRIMARY KEY,
  actor_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES momo_billing_accounts(id) ON DELETE RESTRICT,
  expected_wallet_id text NOT NULL CHECK (expected_wallet_id ~ '^[1-9][0-9]{0,18}$'),
  receipt_id uuid NOT NULL,
  case_id uuid,
  action text NOT NULL CHECK (action IN ('open_case','submit_evidence','approve_evidence','propose_write_off','retry_recovery','approve_write_off','requery')),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applied','rejected')),
  result_json text CHECK (octet_length(result_json) <= 2048),
  result_code text,
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  CHECK ((state = 'applied') = (result_json IS NOT NULL)),
  CHECK ((state = 'rejected') = (result_code IS NOT NULL)),
  CHECK ((state <> 'pending') = (completed_at IS NOT NULL)),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX momo_recharge_case_commands_actor ON momo_recharge_case_commands(actor_id,created_at DESC,operation_id DESC);
CREATE INDEX momo_recharge_case_commands_receipt ON momo_recharge_case_commands(account_id,receipt_id,created_at DESC);

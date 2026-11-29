CREATE TABLE momo_billing_accounts (
  id uuid PRIMARY KEY,
  owner_user_id text UNIQUE REFERENCES "user" (id) ON DELETE RESTRICT,
  organization_id uuid UNIQUE REFERENCES momo_organizations (id) ON DELETE RESTRICT,
  CHECK (num_nonnulls(owner_user_id, organization_id) = 1)
);

INSERT INTO momo_billing_accounts (id, organization_id) SELECT gen_random_uuid(), id FROM momo_organizations;

CREATE TABLE momo_gateway_bindings (
  account_id uuid PRIMARY KEY REFERENCES momo_billing_accounts (id) ON DELETE RESTRICT,
  wallet_id text NOT NULL UNIQUE CHECK (wallet_id ~ '^[1-9][0-9]*$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE momo_gateway_operations (
  id uuid PRIMARY KEY,
  gateway_operation_id uuid NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES momo_billing_accounts (id) ON DELETE RESTRICT,
  creator_user_id text NOT NULL REFERENCES "user" (id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('activate', 'create_key')),
  desired jsonb,
  key_id uuid UNIQUE,
  gateway_key_id text UNIQUE CHECK (gateway_key_id ~ '^[1-9][0-9]*$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  error_code text,
  attempted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  delivery_unavailable_at timestamptz,
  revocation_requested_at timestamptz,
  revoked_at timestamptz,
  CHECK ((kind = 'activate' AND desired IS NULL AND key_id IS NULL AND gateway_key_id IS NULL) OR
    (kind = 'create_key' AND desired IS NOT NULL AND key_id IS NOT NULL)),
  CHECK (status <> 'succeeded' OR kind <> 'create_key' OR gateway_key_id IS NOT NULL),
  CHECK (revoked_at IS NULL OR (revocation_requested_at IS NOT NULL AND gateway_key_id IS NOT NULL))
);

CREATE UNIQUE INDEX momo_gateway_activation_idx ON momo_gateway_operations (account_id) WHERE kind = 'activate';
CREATE INDEX momo_gateway_operations_owner_idx ON momo_gateway_operations (account_id, creator_user_id, created_at DESC);
CREATE INDEX momo_gateway_pending_idx ON momo_gateway_operations (next_attempt_at, id)
  WHERE status = 'pending' OR (revocation_requested_at IS NOT NULL AND revoked_at IS NULL AND gateway_key_id IS NOT NULL);

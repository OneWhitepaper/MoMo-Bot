CREATE TABLE momo_desktop_enrollments (
  id uuid PRIMARY KEY,
  user_code_hash text NOT NULL UNIQUE CHECK (user_code_hash ~ '^[0-9a-f]{64}$'),
  device_code_hash text NOT NULL UNIQUE CHECK (device_code_hash ~ '^[0-9a-f]{64}$'),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  platform text NOT NULL CHECK (platform IN ('darwin', 'win32', 'linux')),
  device_name text NOT NULL CHECK (length(device_name) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied', 'issued', 'closed')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  poll_after timestamptz,
  poll_interval integer NOT NULL DEFAULT 5 CHECK (poll_interval BETWEEN 5 AND 60 AND poll_interval % 5 = 0),
  user_id text REFERENCES "user" (id),
  organization_id uuid REFERENCES momo_organizations (id),
  authorization_version integer CHECK (authorization_version > 0),
  device_id uuid UNIQUE,
  delivery_until timestamptz,
  sealed_delivery text,
  FOREIGN KEY (device_id, organization_id) REFERENCES momo_desktop_devices (id, organization_id),
  CHECK (expires_at > created_at),
  CHECK ((state = 'issued') = (sealed_delivery IS NOT NULL)),
  CHECK ((state = 'issued') = (delivery_until IS NOT NULL)),
  CHECK (state <> 'issued' OR device_id IS NOT NULL),
  CHECK (state NOT IN ('approved', 'issued') OR (user_id IS NOT NULL AND organization_id IS NOT NULL AND authorization_version IS NOT NULL))
);
CREATE INDEX momo_desktop_enrollments_start_idx ON momo_desktop_enrollments (source_hash, created_at);
CREATE INDEX momo_desktop_enrollments_pending_idx ON momo_desktop_enrollments (source_hash, expires_at) WHERE state IN ('pending', 'approved');
CREATE INDEX momo_desktop_enrollments_expiry_idx ON momo_desktop_enrollments (expires_at, id) WHERE state <> 'issued';
CREATE INDEX momo_desktop_enrollments_delivery_idx ON momo_desktop_enrollments (delivery_until, id) WHERE state = 'issued';
CREATE INDEX momo_desktop_model_bearer_renewal_idx ON momo_model_bearers (device_id, expires_at DESC)
  WHERE purpose = 'desktop_gateway' AND revoked_at IS NULL;
CREATE INDEX momo_desktop_model_bearer_cleanup_idx ON momo_model_bearers (LEAST(expires_at, revoked_at), id)
  WHERE purpose = 'desktop_gateway';

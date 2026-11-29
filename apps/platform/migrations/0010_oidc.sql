CREATE TABLE momo_oidc_approvals (
  provider_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES momo_organizations (id) ON DELETE CASCADE,
  issuer text COLLATE "C" NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
  digest char(64) NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  epoch integer NOT NULL CHECK (epoch > 0),
  enabled boolean NOT NULL,
  updated_by text NOT NULL REFERENCES "user" (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, organization_id),
  UNIQUE (provider_id, organization_id, issuer)
);
CREATE UNIQUE INDEX momo_oidc_enabled_organization_idx ON momo_oidc_approvals (organization_id) WHERE enabled;

CREATE TABLE momo_oidc_identities (
  issuer text COLLATE "C" NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
  subject text COLLATE "C" NOT NULL CHECK (subject ~ '^[ -~]{1,255}$'),
  user_id text NOT NULL REFERENCES "user" (id) ON DELETE RESTRICT CHECK (length(user_id) BETWEEN 1 AND 256),
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject),
  UNIQUE (issuer, subject, user_id)
);

CREATE FUNCTION momo_oidc_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'OIDC identity reservation is immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER momo_oidc_identity_immutable BEFORE UPDATE OR DELETE ON momo_oidc_identities
  FOR EACH ROW EXECUTE FUNCTION momo_oidc_identity_immutable();

CREATE TABLE momo_oidc_links (
  id uuid PRIMARY KEY,
  provider_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  issuer text COLLATE "C" NOT NULL,
  subject text COLLATE "C" NOT NULL,
  user_id text NOT NULL,
  epoch integer NOT NULL CHECK (epoch > 0),
  linked_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, organization_id, issuer) REFERENCES momo_oidc_approvals (provider_id, organization_id, issuer) ON DELETE CASCADE,
  FOREIGN KEY (issuer, subject, user_id) REFERENCES momo_oidc_identities (issuer, subject, user_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES momo_memberships (organization_id, user_id) ON DELETE CASCADE,
  UNIQUE (organization_id, user_id),
  UNIQUE (provider_id, issuer, subject),
  UNIQUE (id, user_id)
);

ALTER TABLE momo_memberships ADD COLUMN oidc_unlinked_at timestamptz NOT NULL DEFAULT '-infinity';

CREATE TABLE momo_oidc_flows (
  state_hash char(64) PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  cookie_hash char(64) NOT NULL CHECK (cookie_hash ~ '^[0-9a-f]{64}$'),
  source_hash char(64) NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  provider_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  epoch integer NOT NULL CHECK (epoch > 0),
  revision char(64) NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  intent text NOT NULL CHECK (intent IN ('login', 'link')),
  otp_user_id text CHECK (length(otp_user_id) BETWEEN 1 AND 256),
  otp_session_id text CHECK (length(otp_session_id) BETWEEN 1 AND 256),
  otp_created_at timestamptz,
  otp_membership_version integer CHECK (otp_membership_version > 0),
  return_path text NOT NULL CHECK (length(return_path) BETWEEN 1 AND 128),
  sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 29 AND 512),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, organization_id) REFERENCES momo_oidc_approvals (provider_id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, otp_user_id) REFERENCES momo_memberships (organization_id, user_id) ON DELETE CASCADE,
  CHECK (CASE intent WHEN 'link' THEN otp_user_id IS NOT NULL AND otp_session_id IS NOT NULL AND otp_created_at IS NOT NULL AND otp_membership_version IS NOT NULL
    ELSE otp_user_id IS NULL AND otp_session_id IS NULL AND otp_created_at IS NULL AND otp_membership_version IS NULL END),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '300 seconds')
);
CREATE INDEX momo_oidc_flow_expiry_idx ON momo_oidc_flows (expires_at);
CREATE INDEX momo_oidc_flow_source_expiry_idx ON momo_oidc_flows (source_hash, expires_at);
CREATE INDEX momo_oidc_flow_provider_idx ON momo_oidc_flows (provider_id);
CREATE INDEX momo_oidc_flow_otp_member_idx ON momo_oidc_flows (organization_id, otp_user_id) WHERE intent = 'link';

ALTER TABLE "session" ADD COLUMN "oidcLinkId" uuid, ADD COLUMN "oidcEpoch" integer CHECK ("oidcEpoch" > 0),
  ADD CONSTRAINT momo_oidc_session_metadata CHECK (("oidcLinkId" IS NULL) = ("oidcEpoch" IS NULL)),
  ADD CONSTRAINT momo_oidc_session_link FOREIGN KEY ("oidcLinkId", "userId") REFERENCES momo_oidc_links (id, user_id) ON DELETE CASCADE;
CREATE INDEX momo_oidc_session_link_idx ON "session" ("oidcLinkId") WHERE "oidcLinkId" IS NOT NULL;

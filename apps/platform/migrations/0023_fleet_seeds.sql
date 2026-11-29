CREATE TABLE momo_fleet_seeds (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE,
  host_id uuid NOT NULL,
  generation uuid NOT NULL,
  claim_id uuid NOT NULL,
  credential_revision integer NOT NULL CHECK (credential_revision > 0),
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  input_digest text NOT NULL CHECK (input_digest COLLATE "C" ~ '^[0-9a-f]{64}$'),
  snapshot_revision bigint NOT NULL CHECK (snapshot_revision BETWEEN 1 AND 9007199254740991),
  sealed_token text CHECK (length(sealed_token) BETWEEN 28 AND 1024),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','acknowledged','expired','revoked')),
  expires_at timestamptz NOT NULL,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state='pending') = (sealed_token IS NOT NULL)),
  CHECK ((state='acknowledged') = (acknowledged_at IS NOT NULL)),
  FOREIGN KEY (job_id,host_id,generation) REFERENCES momo_fleet_jobs(id,host_id,host_generation) ON DELETE RESTRICT,
  FOREIGN KEY (host_id,generation,claim_id) REFERENCES momo_fleet_claims(host_id,generation,claim_id) ON DELETE RESTRICT,
  FOREIGN KEY (job_id,workspace_id) REFERENCES momo_fleet_job_targets(job_id,workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (binding_id,workspace_id) REFERENCES momo_runtime_bindings(id,workspace_id) ON DELETE RESTRICT
);
CREATE INDEX momo_fleet_seeds_expiry ON momo_fleet_seeds(expires_at,id) WHERE state='pending';

CREATE FUNCTION momo_guard_fleet_seed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.state<>'pending' OR
    (NEW.id,NEW.job_id,NEW.host_id,NEW.generation,NEW.claim_id,NEW.credential_revision,NEW.workspace_id,NEW.binding_id,
      NEW.binding_version,NEW.input_digest,NEW.snapshot_revision,NEW.created_at) IS DISTINCT FROM
    (OLD.id,OLD.job_id,OLD.host_id,OLD.generation,OLD.claim_id,OLD.credential_revision,OLD.workspace_id,OLD.binding_id,
      OLD.binding_version,OLD.input_digest,OLD.snapshot_revision,OLD.created_at) OR NEW.expires_at>OLD.expires_at THEN
    RAISE EXCEPTION 'Fleet seed identity and terminal destruction are immutable' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_seed_identity BEFORE UPDATE OR DELETE ON momo_fleet_seeds
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_seed();

CREATE TABLE momo_fleet_pending_observations (
  source_job_id uuid PRIMARY KEY,
  host_id uuid NOT NULL,
  generation uuid NOT NULL,
  claim_id uuid NOT NULL,
  credential_revision integer NOT NULL CHECK (credential_revision > 0),
  workspace_id uuid NOT NULL,
  input_digest text NOT NULL CHECK (input_digest COLLATE "C" ~ '^[0-9a-f]{64}$'),
  command_digest text NOT NULL CHECK (command_digest COLLATE "C" ~ '^[0-9a-f]{64}$'),
  base_revision bigint NOT NULL CHECK (base_revision = 1),
  base_sha256 text NOT NULL CHECK (base_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  claim_revision bigint NOT NULL CHECK (claim_revision = 2),
  claim_sha256 text NOT NULL CHECK (claim_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  source_publication_sha256 text NOT NULL CHECK (source_publication_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  observation_sha256 text NOT NULL UNIQUE CHECK (observation_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (source_job_id,host_id,generation) REFERENCES momo_fleet_jobs(id,host_id,host_generation) ON DELETE RESTRICT,
  FOREIGN KEY (host_id,generation,claim_id) REFERENCES momo_fleet_claims(host_id,generation,claim_id) ON DELETE RESTRICT,
  FOREIGN KEY (source_job_id,workspace_id) REFERENCES momo_fleet_job_targets(job_id,workspace_id) ON DELETE RESTRICT
);

CREATE FUNCTION momo_guard_fleet_pending_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Fleet pending observations are immutable' USING ERRCODE='check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM momo_fleet_jobs j JOIN momo_fleet_claims c
      ON c.job_id=j.id AND c.host_id=j.host_id AND c.generation=j.host_generation
    JOIN momo_fleet_hosts h ON h.id=j.host_id AND h.generation=j.host_generation
    WHERE j.id=NEW.source_job_id AND j.host_id=NEW.host_id AND j.host_generation=NEW.generation
      AND j.action='provision' AND j.source_job_id IS NULL AND j.target_count=1 AND j.expected_revision=NEW.base_revision
      AND j.input_digest=NEW.input_digest AND j.status='recovering' AND j.phase<>'host_confirmed'
      AND j.lease_owner=NEW.claim_id AND j.lease_expires_at<=clock_timestamp()
      AND c.claim_id=NEW.claim_id AND c.state='granted' AND c.credential_revision=NEW.credential_revision
      AND h.credential_revision=NEW.credential_revision AND h.revoked_at IS NULL
      AND h.registry_revision=NEW.claim_revision AND h.recovery_job_id=NEW.source_job_id
  ) THEN
    RAISE EXCEPTION 'Fleet pending observation source is not the expired granted provision' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_pending_observation_identity BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_pending_observations
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_pending_observation();

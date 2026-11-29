CREATE TABLE momo_fleet_recovery_seed_materials (
  seed_id uuid PRIMARY KEY REFERENCES momo_fleet_seeds(id) ON DELETE RESTRICT,
  source_job_id uuid NOT NULL REFERENCES momo_fleet_pending_observations(source_job_id) ON DELETE RESTRICT,
  source_observation_sha256 text NOT NULL REFERENCES momo_fleet_pending_observations(observation_sha256) ON DELETE RESTRICT,
  metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata)='object' AND octet_length(metadata::text)<=4096),
  material_sha256 text NOT NULL UNIQUE CHECK (material_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$')
);

CREATE FUNCTION momo_guard_fleet_recovery_seed_material() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Fleet recovery seed materials are immutable' USING ERRCODE='check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM momo_fleet_seeds s JOIN momo_fleet_jobs j ON j.id=s.job_id
    JOIN momo_fleet_pending_observations o ON o.source_job_id=j.source_job_id
    WHERE s.id=NEW.seed_id AND j.action='recover' AND j.source_job_id=NEW.source_job_id
      AND o.observation_sha256=NEW.source_observation_sha256
      AND NEW.metadata->>'jobId'=j.id::text AND NEW.metadata->>'claimId'=s.claim_id::text
      AND NEW.metadata->>'inputDigest'=s.input_digest AND NEW.metadata->>'hostId'=s.host_id::text
      AND NEW.metadata->>'generation'=s.generation::text
      AND NEW.metadata->'credentialRevision'=to_jsonb(s.credential_revision)
      AND NEW.metadata->>'sourceOperationId'=NEW.source_job_id::text
      AND NEW.metadata->>'sourceObservationSha256'=NEW.source_observation_sha256
      AND NEW.metadata#>>'{provision,credentialRef}'=s.id::text
      AND NEW.metadata#>>'{provision,bindingId}'=s.binding_id::text
      AND NEW.metadata#>>'{provision,workspaceId}'=s.workspace_id::text
      AND NEW.metadata#>'{provision,revision}'=to_jsonb(s.snapshot_revision)
  ) THEN
    RAISE EXCEPTION 'Fleet recovery seed material identity conflict' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_recovery_seed_material_identity BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_recovery_seed_materials
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_recovery_seed_material();

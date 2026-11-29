CREATE TABLE momo_fleet_claims (
  host_id uuid NOT NULL,
  generation uuid NOT NULL,
  claim_id uuid NOT NULL,
  credential_revision integer NOT NULL CHECK (credential_revision > 0),
  job_id uuid NOT NULL,
  replaced_job_id uuid,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','granted','rejected')),
  rejection text CHECK (rejection COLLATE "C" ~ '^[a-z][a-z0-9_]{0,63}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (host_id, generation, claim_id),
  CHECK ((state = 'rejected') = (rejection IS NOT NULL)),
  CHECK (job_id IS DISTINCT FROM replaced_job_id),
  FOREIGN KEY (job_id, host_id, generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT,
  FOREIGN KEY (replaced_job_id, host_id, generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX momo_fleet_one_pending_claim ON momo_fleet_claims(host_id) WHERE state='pending';
CREATE UNIQUE INDEX momo_fleet_one_granted_claim ON momo_fleet_claims(job_id) WHERE state='granted';

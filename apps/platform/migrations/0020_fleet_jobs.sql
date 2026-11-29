ALTER TABLE momo_workspaces
  DROP CONSTRAINT momo_workspaces_status_check,
  ADD CONSTRAINT momo_workspaces_status_check CHECK (status IN ('registered', 'provisioning', 'running', 'suspended', 'error', 'retained', 'deleted')),
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT momo_workspaces_deleted_at_check CHECK ((status = 'deleted') = (deleted_at IS NOT NULL));

CREATE INDEX momo_workspaces_deleted_idx ON momo_workspaces (organization_id, deleted_at DESC, id DESC) WHERE status = 'deleted';

CREATE TABLE momo_fleet_hosts (
  id uuid PRIMARY KEY,
  generation uuid NOT NULL,
  registry_revision bigint NOT NULL DEFAULT 1 CHECK (registry_revision BETWEEN 1 AND 9007199254740991),
  recovery_job_id uuid,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  domain text NOT NULL UNIQUE CHECK (length(domain) BETWEEN 4 AND 253 AND domain COLLATE "C" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'),
  architecture text NOT NULL CHECK (architecture IN ('arm64', 'x64')),
  credential_hash text NOT NULL UNIQUE CHECK (credential_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  credential_revision integer NOT NULL DEFAULT 1 CHECK (credential_revision > 0),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION momo_fleet_reservation_valid(value jsonb, workspace uuid, workspace_slug text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  IF jsonb_typeof(value) <> 'object' OR NOT (value ?& ARRAY['workspaceId','slug','unixUser','uid','gid','home','dataDir','port','webhookPort'])
    OR value - ARRAY['workspaceId','slug','unixUser','uid','gid','home','dataDir','port','webhookPort'] <> '{}'::jsonb
    OR jsonb_typeof(value->'uid') <> 'number' OR jsonb_typeof(value->'gid') <> 'number'
    OR jsonb_typeof(value->'port') <> 'number' OR jsonb_typeof(value->'webhookPort') <> 'number' THEN
    RETURN false;
  END IF;
  RETURN value->'workspaceId' = to_jsonb(workspace) AND value->'slug' = to_jsonb(workspace_slug)
    AND value->'unixUser' = to_jsonb('omb-' || workspace_slug)
    AND value->'home' = to_jsonb('/var/lib/openmausbot/' || workspace_slug)
    AND value->'dataDir' = to_jsonb('/var/lib/openmausbot/' || workspace_slug || '/.openmausbot')
    AND (value->>'uid')::numeric = trunc((value->>'uid')::numeric) AND (value->>'uid')::numeric BETWEEN 1 AND 4294967294
    AND (value->>'gid')::numeric = trunc((value->>'gid')::numeric) AND (value->>'gid')::numeric BETWEEN 1 AND 4294967294
    AND (value->>'port')::numeric = trunc((value->>'port')::numeric) AND (value->>'port')::numeric BETWEEN 1024 AND 65535
    AND (value->>'webhookPort')::numeric = trunc((value->>'webhookPort')::numeric) AND (value->>'webhookPort')::numeric BETWEEN 1024 AND 65535
    AND value->'port' <> value->'webhookPort';
END;
$$;

CREATE TABLE momo_fleet_assignments (
  workspace_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  host_id uuid NOT NULL REFERENCES momo_fleet_hosts(id) ON DELETE RESTRICT,
  slug text NOT NULL CHECK (slug COLLATE "C" ~ '^[a-z][a-z0-9-]{1,30}$'),
  reservation jsonb CHECK (momo_fleet_reservation_valid(reservation, workspace_id, slug)),
  deleted_at timestamptz CHECK (deleted_at IS NULL OR reservation IS NOT NULL),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workspace_id, organization_id, host_id),
  UNIQUE (host_id, slug),
  FOREIGN KEY (workspace_id, organization_id) REFERENCES momo_workspaces(id, organization_id) ON DELETE RESTRICT
);

CREATE FUNCTION momo_guard_fleet_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual_slug text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT slug INTO actual_slug FROM momo_workspaces
      WHERE id=NEW.workspace_id AND organization_id=NEW.organization_id FOR SHARE;
    IF FOUND AND actual_slug <> NEW.slug THEN
      RAISE EXCEPTION 'Fleet assignment slug must match its workspace' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Fleet assignments retain workspace identity' USING ERRCODE='check_violation';
  END IF;
  IF (NEW.workspace_id, NEW.organization_id, NEW.host_id, NEW.slug, NEW.created_at) IS DISTINCT FROM
     (OLD.workspace_id, OLD.organization_id, OLD.host_id, OLD.slug, OLD.created_at)
     OR OLD.reservation IS NOT NULL AND NEW.reservation IS DISTINCT FROM OLD.reservation
     OR OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'Fleet assignment identity is immutable' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_assignment_identity BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_assignments
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_assignment();

CREATE FUNCTION momo_guard_fleet_workspace_slug() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.slug IS DISTINCT FROM OLD.slug AND EXISTS(SELECT 1 FROM momo_fleet_assignments WHERE workspace_id=OLD.id) THEN
    RAISE EXCEPTION 'Assigned workspace slug is immutable' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_workspace_slug BEFORE UPDATE OF slug ON momo_workspaces
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_workspace_slug();

CREATE TABLE momo_fleet_jobs (
  id uuid PRIMARY KEY,
  host_id uuid NOT NULL REFERENCES momo_fleet_hosts(id) ON DELETE RESTRICT,
  host_generation uuid NOT NULL,
  actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('provision','suspend','resume','retain','purge','upgrade','recover','rollback')),
  expected_revision bigint NOT NULL CHECK (expected_revision BETWEEN 1 AND 9007199254740991),
  input_digest text NOT NULL CHECK (input_digest COLLATE "C" ~ '^[0-9a-f]{64}$'),
  input_payload jsonb NOT NULL CHECK (jsonb_typeof(input_payload)='object' AND octet_length(input_payload::text) <= 262144),
  source_job_id uuid,
  target_count integer NOT NULL CHECK (target_count BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','recovering','succeeded','failed','cancelled')),
  current_workspace_id uuid,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lease_owner uuid,
  lease_expires_at timestamptz,
  phase text NOT NULL DEFAULT 'queued' CHECK (phase COLLATE "C" ~ '^[a-z][a-z0-9_]{0,63}$'),
  checkpoint jsonb CHECK (jsonb_typeof(checkpoint)='object' AND octet_length(checkpoint::text) <= 65536),
  error_code text CHECK (error_code COLLATE "C" ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT momo_fleet_request_once UNIQUE (actor_user_id, request_id),
  UNIQUE (id, host_id, host_generation),
  CONSTRAINT momo_fleet_source_shape CHECK ((action IN ('recover','rollback')) = (source_job_id IS NOT NULL) AND id IS DISTINCT FROM source_job_id),
  CONSTRAINT momo_fleet_single_target CHECK (action IN ('upgrade','recover','rollback') OR target_count = 1),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK (status <> 'queued' OR (current_workspace_id IS NULL AND attempt_count=0 AND lease_owner IS NULL AND phase='queued' AND checkpoint IS NULL AND error_code IS NULL)),
  FOREIGN KEY (source_job_id, host_id, host_generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX momo_fleet_one_active_host_job ON momo_fleet_jobs(host_id) WHERE status IN ('running','recovering');
CREATE INDEX momo_fleet_jobs_host_idx ON momo_fleet_jobs(host_id, created_at, id);
ALTER TABLE momo_fleet_hosts ADD CONSTRAINT momo_fleet_current_recovery_job
  FOREIGN KEY (recovery_job_id, id, generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT;

CREATE FUNCTION momo_guard_fleet_job() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_generation uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT generation INTO current_generation FROM momo_fleet_hosts WHERE id=NEW.host_id FOR SHARE;
    IF NOT FOUND OR current_generation IS DISTINCT FROM NEW.host_generation THEN
      RAISE EXCEPTION 'Fleet job host generation does not match' USING ERRCODE='foreign_key_violation';
    END IF;
    IF NEW.status <> 'queued' THEN
      RAISE EXCEPTION 'Fleet jobs start queued' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Fleet jobs retain their operation history' USING ERRCODE='check_violation';
  END IF;
  IF (NEW.id, NEW.host_id, NEW.host_generation, NEW.actor_user_id, NEW.request_id, NEW.action, NEW.expected_revision,
      NEW.input_digest, NEW.input_payload, NEW.source_job_id, NEW.target_count, NEW.created_at) IS DISTINCT FROM
     (OLD.id, OLD.host_id, OLD.host_generation, OLD.actor_user_id, OLD.request_id, OLD.action, OLD.expected_revision,
      OLD.input_digest, OLD.input_payload, OLD.source_job_id, OLD.target_count, OLD.created_at) THEN
    RAISE EXCEPTION 'Fleet job input is immutable' USING ERRCODE='check_violation';
  END IF;
  IF OLD.status <> 'queued' AND NEW.status = 'queued' THEN
    RAISE EXCEPTION 'A fleet job cannot return to queued' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_job_identity BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_jobs
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_job();

CREATE TABLE momo_fleet_job_targets (
  job_id uuid NOT NULL,
  host_id uuid NOT NULL,
  host_generation uuid NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 999),
  PRIMARY KEY (job_id, workspace_id),
  UNIQUE (job_id, position),
  FOREIGN KEY (job_id, host_id, host_generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, organization_id, host_id) REFERENCES momo_fleet_assignments(workspace_id, organization_id, host_id) ON DELETE RESTRICT
);
ALTER TABLE momo_fleet_jobs ADD CONSTRAINT momo_fleet_job_current_target
  FOREIGN KEY (id, current_workspace_id) REFERENCES momo_fleet_job_targets(job_id, workspace_id) ON DELETE RESTRICT;

CREATE FUNCTION momo_guard_fleet_job_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected_target text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Fleet job targets are immutable' USING ERRCODE='check_violation';
  END IF;
  SELECT input_payload->'workspaceIds'->>NEW.position INTO expected_target FROM momo_fleet_jobs WHERE id=NEW.job_id;
  IF FOUND AND expected_target IS DISTINCT FROM NEW.workspace_id::text THEN
    RAISE EXCEPTION 'Fleet job target is outside the registered request scope' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_job_target_identity BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_job_targets
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_job_target();

CREATE TABLE momo_fleet_outbox (
  job_id uuid PRIMARY KEY REFERENCES momo_fleet_jobs(id) ON DELETE RESTRICT,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX momo_fleet_outbox_available_idx ON momo_fleet_outbox(available_at, job_id);

CREATE FUNCTION momo_check_fleet_job_registration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM momo_fleet_outbox WHERE job_id=NEW.id)
    OR NEW.target_count <> (SELECT count(*) FROM momo_fleet_job_targets WHERE job_id=NEW.id)
    OR (CASE WHEN jsonb_typeof(NEW.input_payload->'workspaceIds')='array'
        THEN jsonb_array_length(NEW.input_payload->'workspaceIds') <> NEW.target_count ELSE true END) THEN
    RAISE EXCEPTION 'Fleet job registration requires all targets and an outbox entry' USING ERRCODE='check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER momo_fleet_job_registration AFTER INSERT ON momo_fleet_jobs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION momo_check_fleet_job_registration();

CREATE TABLE momo_fleet_events (
  host_id uuid NOT NULL,
  generation uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  job_id uuid NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text) <= 65536),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (host_id, generation, sequence),
  FOREIGN KEY (job_id, host_id, generation) REFERENCES momo_fleet_jobs(id, host_id, host_generation) ON DELETE RESTRICT
);
CREATE INDEX momo_fleet_events_job_idx ON momo_fleet_events(job_id, sequence);

CREATE FUNCTION momo_guard_fleet_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_generation uuid;
  job_status text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Fleet events are immutable' USING ERRCODE='check_violation';
  END IF;
  SELECT generation INTO current_generation FROM momo_fleet_hosts WHERE id=NEW.host_id FOR UPDATE;
  IF NOT FOUND OR current_generation IS DISTINCT FROM NEW.generation THEN
    RAISE EXCEPTION 'Fleet event host generation does not match' USING ERRCODE='foreign_key_violation';
  END IF;
  SELECT status INTO job_status FROM momo_fleet_jobs
    WHERE id=NEW.job_id AND host_id=NEW.host_id AND host_generation=NEW.generation FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fleet event does not belong to this host and generation' USING ERRCODE='foreign_key_violation';
  END IF;
  IF job_status = 'queued' THEN
    RAISE EXCEPTION 'A queued fleet job cannot report execution' USING ERRCODE='check_violation';
  END IF;
  IF EXISTS(SELECT 1 FROM momo_fleet_events WHERE host_id=NEW.host_id AND generation=NEW.generation AND sequence=NEW.sequence) THEN
    RETURN NEW;
  END IF;
  IF EXISTS(SELECT 1 FROM momo_fleet_events WHERE host_id=NEW.host_id AND generation=NEW.generation AND sequence>NEW.sequence) THEN
    RAISE EXCEPTION 'Fleet events must advance the host sequence' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_fleet_event_sequence BEFORE INSERT OR UPDATE OR DELETE ON momo_fleet_events
  FOR EACH ROW EXECUTE FUNCTION momo_guard_fleet_event();

CREATE FUNCTION momo_runtime_create_request_valid(request jsonb, credential uuid, account uuid, operation uuid, expiry timestamptz) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  IF jsonb_typeof(request) <> 'object' OR octet_length(request::text) > 32768
    OR request - ARRAY['accountId','operationId','creatorId','name','models','quota','expiresAt','replacesKeyId'] <> '{}'::jsonb
    OR request ->> 'accountId' IS DISTINCT FROM account::text
    OR request ->> 'operationId' IS DISTINCT FROM operation::text
    OR request ->> 'creatorId' IS DISTINCT FROM 'runtime:' || credential::text
    OR request ->> 'name' IS DISTINCT FROM 'runtime-' || credential::text
    OR jsonb_typeof(request -> 'models') IS DISTINCT FROM 'array'
    OR jsonb_typeof(request -> 'quota') IS DISTINCT FROM 'string'
    OR request ->> 'quota' !~ '^[1-9][0-9]{0,9}$'
    OR jsonb_typeof(request -> 'expiresAt') IS DISTINCT FROM 'number'
    OR request ->> 'expiresAt' !~ '^[1-9][0-9]{0,11}$'
  THEN RETURN false; END IF;
  IF (request ->> 'quota')::bigint > 2147483647 OR (request ->> 'expiresAt')::bigint > 253402300799
    OR (request ->> 'expiresAt')::bigint <> extract(epoch FROM expiry)
    OR jsonb_array_length(request -> 'models') NOT BETWEEN 1 AND 50
    OR EXISTS (SELECT FROM jsonb_array_elements(request -> 'models') AS entry(model)
      WHERE jsonb_typeof(model) <> 'string' OR octet_length(model #>> '{}') NOT BETWEEN 1 AND 255
        OR model #>> '{}' ~ '^[[:space:]]|[[:space:]]$|[[:cntrl:],*]')
    OR EXISTS (SELECT FROM jsonb_array_elements(request -> 'models') AS entry(model) GROUP BY model HAVING count(*) > 1)
    OR (request ? 'replacesKeyId' AND (jsonb_typeof(request -> 'replacesKeyId') <> 'string' OR request ->> 'replacesKeyId' !~ '^[1-9][0-9]*$'))
  THEN RETURN false; END IF;
  RETURN true;
END;
$$;
ALTER TABLE momo_runtime_credentials ADD COLUMN create_request jsonb,
  ADD CONSTRAINT momo_runtime_create_request CHECK (create_request IS NULL OR momo_runtime_create_request_valid(create_request,id,account_id,operation_id,expires_at));
CREATE FUNCTION momo_runtime_create_request_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.create_request IS DISTINCT FROM OLD.create_request THEN RAISE EXCEPTION 'runtime create request is immutable' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER momo_runtime_create_request_immutable BEFORE UPDATE OF create_request ON momo_runtime_credentials
  FOR EACH ROW EXECUTE FUNCTION momo_runtime_create_request_immutable();
CREATE INDEX momo_runtime_credential_device_history_idx ON momo_runtime_credentials (device_id,created_at DESC,id DESC) WHERE device_id IS NOT NULL AND status = 'revoked';
CREATE INDEX momo_runtime_credential_binding_history_idx ON momo_runtime_credentials (binding_id,created_at DESC,id DESC) WHERE binding_id IS NOT NULL AND status = 'revoked';
CREATE INDEX momo_runtime_jobs_credential_idx ON momo_runtime_jobs (credential_id,kind,created_at DESC);

# Fleet runtime seed delivery

This flow prepares a C1 runtime binding for a claimed `provision` or `resume`
operation. It qualifies platform preparation and private credential delivery.
It does not install a Linux runtime, enable hosted authentication, activate a
workspace, or open production Fleet dispatch. Dispatch remains disabled by
default.

Run the actual HTTP and PostgreSQL fixture with Node 24:

```sh
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-seeds-http.test.ts \
  apps/platform/test/fleet-dispatch-http.test.ts
```

The fixture owns each temporary database container and platform listener and
records their exact cleanup. It never connects to the desktop app or normal
workspace data. The [source and evidence manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-seed-delivery/verification.json)
binds the retained HTTP result to the checked source files.
The [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-seed-delivery/independent-review.md)
confirmed the frozen source hashes and absence of all six owned database
containers and listeners, with no blocking issue within this platform scope.

## Host contract

The [shared contract](../../packages/platform-contracts/src/fleet-seeds.ts)
defines `POST /api/platform/v1/internal/fleet/jobs/:jobId/seed`. Authentication
uses the active `momo_fleet_host_` credential. Cookies, Origin headers,
duplicate authorization headers, noncanonical request targets, unknown JSON
fields and payloads over 2 KiB are refused.

Delivery requires `{kind: "deliver", claimId, inputDigest, workspaceId}`. Its
response is `{status: "delivered", provision, token, expiresAt}`. `provision`
contains `bindingId`, the stable UUID `workspaceId`, the separate verified
`workspaceSlug`, `publicOrigin`, `credentialRef` and snapshot `revision`.
Origin comes only from the assignment slug and registered host domain.

The same leased host can replay the exact delivery after a committed response
is lost. Concurrent exact retries return the same binding, token, reference,
revision and deadline. The platform stores the token only as AES-GCM ciphertext
bound to the host generation, credential revision, job, claim, workspace,
binding, registration digest and deadline. User-facing jobs and audit records
contain no token.

Installation acknowledgement requires `{kind: "ack", claimId, inputDigest,
workspaceId, credentialRef, bindingId}`. It destroys the encrypted delivery and
returns `{status: "acknowledged", credentialRef}`. An exact acknowledgement
replay returns the same result; delivery after acknowledgement returns
`409 fleet_seed_consumed`. Acknowledgement never sets the workspace to running
or asserts host/runtime readiness.

## Acceptance boundaries

The isolated fixtures cover both registered provision and suspended resume,
cross-host and cross-workspace refusal, incorrect claim/digest/binding,
committed delivery and acknowledgement response loss, concurrent retry,
ciphertext absence from job/audit output, and irreversible terminal seed state.
A forced seed insertion failure rolls back lifecycle, binding, audit and
snapshot materialization together. The exact request succeeds after repair.
A real PostgreSQL binding lock proves preparation waits for tenant authority
before taking the Fleet host lock.

Seeds expire after at most 90 seconds and never outlive the current job lease.
An expiry response is emitted after the transaction commits token revocation
and ciphertext destruction. The fixture confirms refusal through the actual
`runtime/self` HTTP route. The bounded cleanup sweep handles at most 100
pending seeds each pass and runs every 30 seconds; it also clears revoked
operators, hosts, host generations, credential revisions and superseded
bindings. It preserves a different replacement binding. Controlled fixture
database deadlines exercise expiry without waiting on the wall clock.
Tampered ciphertext is destroyed and its binding revoked.

These results leave workspaces in `provisioning`. Host installation,
credential-file permissions, C2 authentication, model/human readiness,
activation and lifecycle finalization require their separate qualifications.

## Host HTTPS client

`createFleetPlatformClient` exposes `deliverSeed(jobId, input)` and
`acknowledgeSeed(jobId, input)`. Both validate canonical UUIDs and exact request
fields, construct the fixed machine path from the validated job ID and reuse
the bounded HTTPS transport. Delivery validates the separate workspace UUID
and slug, exact public origin, binding, reference, revision and runtime-only
token. Acknowledgement accepts only the matching reference and cannot return
credentials. The client preserves stable request bytes and leaves exact retry
to its coordinator.

```sh
pnpm exec vitest run server/fleet-platform-seeds.test.ts \
  server/fleet-platform-client.test.ts
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-seed-client-http.test.ts
```

The [client manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-seed-client/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-seed-client/independent-review.md)
bind 58 client checks and the actual TLS/PostgreSQL workflow to their source.
Delivery and acknowledgement responses were dropped after their platform
transactions committed; exact retries kept one binding and the original token.
After acknowledgement, ciphertext was absent and further delivery was refused.
Both owned fixture containers, four listeners, two processes and two TLS
directories were independently confirmed cleaned.

The TLS fixture uses Undici 8.11.2 fetch and its matching Agent with a local
test CA. Its first attempt mixed Node's built-in fetch and that Agent and failed
before the claim; the failure remains recorded. Product default fetch was not
changed. The successful fixture includes no actual host credential installation
or connector consumption and never promotes the workspace from `provisioning`.

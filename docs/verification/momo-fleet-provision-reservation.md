# First Fleet provision reservation

The host can durably reserve the first workspace from a committed empty
registry while retaining its actual native owner lock. This closes metadata
allocation and publication only. It does not create a Unix account, install a
runtime, activate a release, establish hosted readiness, or enable production
dispatch.

## Platform metadata and command

The server adds `createdAt = momo_fleet_jobs.created_at` to the delivered
`provision` object. The value is stable across delivery retries. The original
registration input still rejects caller-supplied slug and creation time.

`createFleetProvisionCommand(grant, deliveredSeed, expectedHost)` validates
ordinary owned data, the complete registration digest, host and generation,
the provision action and release, workspace UUID, separate assignment slug,
exact HTTPS origin, credential reference, snapshot revision, and canonical
creation time. `expectedHost` must come from the held session's measured
`identity()` result. The executor must obtain the delivery directly from
`deliverSeed(grant.jobId, {claimId, inputDigest, workspaceId})`; platform
transaction checks bind that request to its leased job. The returned metadata
does not independently attest the job or authenticate the token.

`seedSha256` hashes `momo.fleet.provisioning.v1\n` followed by compact JSON
with these keys in order: `bindingId`, `workspaceId`, `workspaceSlug`,
`publicOrigin`, `credentialRef`, `revision`, `createdAt`. It detects public
metadata drift. The token is excluded and the hash never proves successful
installation or token authenticity. The host command records no token.

The actual TLS/PostgreSQL provision flow returned the exact database job time,
replayed delivery and acknowledgement after committed responses were dropped,
and reconstructed the host command with the fixed assignment origin. The
workspace remained `provisioning`; acknowledgement erased delivery ciphertext.
The HTTP suite also retained resume, expiry, replacement-binding, rollback,
and tenant-authority-lock coverage.

## Held reservation and failure behavior

`session.claim(command)` publishes prepared job, claimed registry and claimed
job under one native lock. The allocation retains the platform UUID, uses the
verified slug for fixed account and directory names, and allocates one UID/GID
and two ports. Every active status and every tombstone participates in
collision checks. Counters advance monotonically and exhausted ranges refuse.
The new row is `provisioning`, `accountCreated: false`, has no current or
previous release, and retains both recovery and active-job pointers.

`session.reservationFor(operationId)` measures the held store and returns a
copied matching reservation plus base/claim vertices and command digest. It
does not grant operating-system execution authority. Exact operation replay
does not allocate or rewrite files; changed metadata conflicts. Ordinary
reentry refuses unresolved publications. The history qualification presently
accepts a provision based at genesis with prepared/claimed metadata only;
provision finalization and subsequent provision episodes remain unqualified.

The isolated Linux arm64/Node 24.19.0 fixture used the actual native owner on
its disposable overlay. It proved competing-child lock refusal, durable
private reservation files, exact replay without inode changes, changed-seed
refusal, and normal-reentry refusal. Three injected failures occurred after
real durable prepared-job, registry, and claimed-job replacements. Each
retained its observed bytes and refused normal reentry. No workspace home or
Unix account was created. Both owned containers were removed.

```sh
pnpm exec vitest run server/fleet-provision-command.test.ts \
  server/fleet-provision-reservation.test.ts
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-seeds-http.test.ts \
  apps/platform/test/fleet-seed-client-http.test.ts
node --experimental-strip-types scripts/platform-runtime/fleet-provision-reservation-fixture.ts \
  run <immutable-inputs.json> <new-evidence-directory>
```

The [candidate manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-provision-reservation/verification.json)
records source hashes, results and cleanup. Older fresh-host, seed and owner
manifests remain evidence for their own candidates. The
[independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-provision-reservation/independent-review.md)
accepted this scope and its supplemental raw checks. This does not close Fleet
lifecycle acceptance.

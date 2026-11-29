# Pending first-provision recovery prerequisites

These are separately frozen prerequisites, accepted on 2026-11-23. They do
not establish a complete interrupted-workspace recovery. The actual initial
cold-prepare workflow has its own [source and evidence](momo-fleet-prepare-integration.md).
Never run these mutations against a live platform, host or user workspace.

## Platform observation and recovery admission

The current machine identity can submit an immutable observation for the
expired, recovering first provision. Admission binds the original
registration/claim, public seed metadata, host generation and credential
revision, source publication digest and the revision 1→2 vertices. The
observation advances only the platform registry revision; it does not
acknowledge a seed, complete a job or start a workspace.

The operator registration and machine claim both check the locked target
workspace remains `provisioning`. `running`, `suspended`, `retained` and
`error` each refuse a new recovery grant. Exact historical registration
replay still returns its original child. Claim uses the existing single
active task model: delegation retires the original active source before
granting its child.

The [original handoff](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/HANDOFF.md)
identifies the original candidate and its real PostgreSQL/HTTP/HTTPS results.
The [fix1 review](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/fix1/independent-review.md)
accepted the lifecycle guard. Its two red reproductions, 12 green tests,
eight before/after state pairs, typecheck/lint and exact fixture cleanup
were independently checked. The old compatibility matrix was reused at
its original digest.

For a new isolated run, from the repository root:

```sh
MOMO_FLEET_PENDING_OBSERVATION_EVIDENCE=/absolute/new/evidence-directory /usr/local/bin/node --experimental-strip-types --test --test-concurrency=1 apps/platform/test/fleet-pending-observation.test.ts
```

This fixture generates its own synthetic identities and publications. It
does not demonstrate product acquisition of a held native measurement.

## Held-owner metadata publication

`adoptFleetPendingProvisionSession` accepts an already-held native owner,
the installation's public genesis identity and a strictly validated original
claim context. It is a low-level capability, not a systemd authority factory.
It measures the exact original source, binds an observation, and publishes
only the single direct recovery child. Reserved UID/GID, home, data path,
ports, release-null state and counters stay unchanged. Ordinary closed-store
adoption continues to refuse unresolved state.

The permitted retry cuts are prepared child/revision 2, prepared child/revision
3 and claimed child/revision 3. Reconstruction from the committed genesis,
original command and frozen source must match every vertex and byte; another
child or descendant is refused. Both this adopter and the standalone
publication helper require the source journal to equal the record produced
by its actual claim and allowed checkpoints. Zero, started or confirmed
checkpoints require `running` with no error; unknown requires
`recovering/effect_unknown`. `operator_required` cannot advance.

The [original report](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-store/report.md)
retains its 236 checks and eight native publication scenarios. The
[fix1 review](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-store/fix1/independent-review.md)
accepted the three-file correction, 108 focused checks and 16 targeted Linux
arm64 native cases. Twelve refusals preserved file bytes/inodes and released
the owner for real lock reacquisition; four eligible states remained
readable. The exact new container was removed. These versioned records are
separate qualifications.

## New recovery material and background cleanup

The new typed recovery seed has its own metadata domain and material digest.
It binds the new granted claim to the frozen source observation while
preserving the original workspace slug, public origin and creation time.
The old provision command and its public seed digest remain unchanged.
Recovery ACK still refuses at this preparation stage.

The [recover-seed fix1 review](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/recover-seed/fix1/independent-review.md)
closed background cleanup of source lease-owner, new binding version/origin
and original binding origin drift. Four real PostgreSQL red/green cases kept
the seed and lease live without redelivery; each green sweep revoked one
seed, erased ciphertext and changed its bearer response to 401. Healthy and
unrelated replacement bindings survived. The earlier issuance/client and
ordinary seed matrices retain their separate original attribution.

This is background revocation. A bearer may remain usable after drift until
cleanup runs. The timer attempts a bounded sweep every 30 seconds; that
interval does not guarantee a maximum invalidation latency under load or
lock contention.

## Private material reconciliation

The private helper's [fix2 review](../../.superpowers/sdd/2026-11-23-momo-fleet-recovery-private-assets/fix2/independent-review.md)
accepted its scoped same-boot process-interruption behavior. An existing
account or group requires the staging prefix established before creation.
Malformed token bytes require operator inspection and remain unchanged.
The helper preserves the reserved GID while taking a tenant home under root
control, until it has validated credential provenance. A forced process exit
cannot turn an invalid tenant-owned credential mixture into an accepted
root-owned retry. Two fresh processes refused that mixture; valid complete
old/new and reachable root-owned intermediate states resumed.

The reviewer reconstructed the deployed bundles and checked the raw Linux
results and exact VM cleanup. This does not establish reboot or power-loss
durability, recover provenance already erased by an older helper, or qualify
the native/platform/HTTPS combination. The helper does not start a runtime,
acknowledge a seed or change lifecycle. The later combined run found that its
targeted `systemctl show` inspection loads and unloads the masked instance,
triggering the native authority monitor. A non-autoloading inspection fix and
its scoped review remain required before the next combined qualification.

## Remaining workflow

The pure recovery command's new public-material binding and its two Minor
corrections have an accepted [scoped review](../../.superpowers/sdd/2026-11-23-momo-fleet-recovery-command/fix1/independent-review.md).
Context fix2 independently closed the cleanup-name deletion window by
retaining a permanent same-inode witness link; the new reader and writer
must be fixed together. Its nine new Linux cases do not inherit the original
single-link protocol's matrix. Console fix1 independently closed the
organization-switch refresh gate and fixture identity findings; that browser
result covers registration/retry only. Old-installation re-open has a separately accepted
[fix1 review](../../.superpowers/sdd/2026-11-23-momo-fleet-existing-installation-fix1/independent-review.md)
for its frozen same-boot read-only admission candidate only.

The current combined workflow is still in development. It must demonstrate
the initial product context writer, real OS interruption, admitted recovery
worker and held observation, console registration, new seed delivery,
recover-child reopening and private-file reconciliation in one frozen
candidate. A [version-2 context feature](../../.superpowers/sdd/2026-11-23-momo-fleet-source-token-commitment/HANDOFF.md)
adds a nonsecret commitment to the original token bytes so an old credential
can be verified before replacement. Its focused checks do not qualify the
combined workflow; its independent review remains part of that candidate.

There is no seed ACK, service activation, terminal host publication or tenant
`running` qualification here. A site file configured for 503 does not prove
an actual HTTP response.

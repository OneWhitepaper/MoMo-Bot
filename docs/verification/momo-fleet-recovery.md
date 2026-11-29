# MoMo coordinated recovery with detached Fleet files

Actual first-provision cold preparation and interruption now have separate
[systemd worker evidence](momo-fleet-prepare-integration.md). Existing-service
reattachment, source-bound pending observation, and held recovery-child
publication are being implemented separately. None is a demonstrated active
Linux recovery result yet; the detached fixture below retains its original
qualification boundary.

The [coordinated fixture](../../scripts/platform-release/coordinated-recovery-fixture.ts) captures five components while its local admission gate is closed: the platform PostgreSQL database, New API SQLite wallet, portable workspace, separately encrypted private material, and a detached synthetic Fleet directory. The earlier [private material rehearsal](momo-private-material-recovery.md) remains separate evidence.

## Reproduce

Use Node 24 on macOS, the local Docker socket with the recorded PostgreSQL 16 image, the accepted M5 test executable, the frozen v4 npm candidate, and the [qualified local Fleet release descriptor](momo-linux-offline.md#fleet-离线发行本地验收). Supply reviewed digests independently of the files. The descriptor is read as data; the fixture neither fetches nor runs the described Linux bundle.

```sh
node --experimental-strip-types --test scripts/platform-release/fleet-recovery.node-test.ts

MOMO_VERIFY_RECOVERY_CANDIDATE=/absolute/path/to/frozen/npm \
MOMO_VERIFY_RECOVERY_TREE=REVIEWED_RUNTIME_TREE_SHA256 \
MOMO_VERIFY_RECOVERY_ENTRY=REVIEWED_RUNTIME_ENTRY_SHA256 \
MOMO_VERIFY_PRICING_GATEWAY_BINARY=/absolute/path/to/composed-gateway-fixture \
MOMO_VERIFY_RECOVERY_FLEET_RELEASE=/absolute/path/to/fleet-release.json \
MOMO_VERIFY_RECOVERY_FLEET_RELEASE_SHA256=REVIEWED_DESCRIPTOR_FILE_SHA256 \
  node --experimental-strip-types --test scripts/platform-release/coordinated-recovery.node-test.ts
```

## Observations

The fixture seeds its own Fleet files before cutover: a revision-1 registry imported from a synthetic legacy registry and embedded in a committed bootstrap, a revision-3 retained registry with the same reservation, a matching committed retention journal, the pinned release descriptor, and one binary file in the retained workspace directory. The 14 journal checkpoints describe synthetic observations. No host action produces them. The pinned descriptor is a separate archived file; it is not a claim that a release is installed or selected in the registry.

The Fleet archive is bound to the same backup set ID, quiescence operation, and watermark as the other components. The fixture rejects unexpected source entries, missing or altered archive bytes, and a different cutover. The source directory is removed before restore. A fresh private directory is restored from the archive, and the real bootstrap, registry, publication, and retention readers validate the reconstructed history. A separate read verifies the bytes, reservation fields and release descriptor against the original receipt. These checks finish while both user and model admission remain closed. A later admitted model call adds one new native debit without altering the original debit.

Before `pg_restore` can run, the coordinator verifies the PostgreSQL archive's length and SHA-256 against the frozen cutover receipt. It supplies the verified buffer as standard input to `pg_restore`. The negative control flips one byte while preserving the length: it must dispatch zero restores, leave the fresh destination with zero public tables, and return HTTP 503 for runtime and model requests. The original archive then runs one restore while admission remains closed. `report.json` records the two digests, dispatch counts and admission results.

The coordinator independently measures the five components at source capture and after restore. It reads the ordered platform migration receipts from PostgreSQL and verifies them against the SQL files at both points. It compares the portable workspace settings, monthly usage files, and persisted spend warning, as well as the pinned runtime artifact. It also verifies the New API test binary and SQLite schema, the detached Fleet reservation, journal and release descriptor, and the encrypted private material. `backup-witnesses.json` records the two sets of digests and their comparison without including settings or credentials.

Four controls change a platform migration receipt inside a transaction that is rolled back, or change an isolated copy of the workspace archive, configuration, or alerts file. The restored fixture gate must refuse every mismatch. Platform access stays denied, runtime and model calls return HTTP 503, and those model requests never reach the synthetic upstream. Matching observations mean the fixture can proceed to revocation reconciliation. The witness comparison itself always reports closed admission and lists the production gates it did not check.

Once the five source archives are fixed, the fixture removes one organization member and revokes one installation through the platform service methods. It signs the two committed audit records and holds the journal outside the archive, tied to the verified PostgreSQL digest, backup set, authority, epoch, and expected head. After restore, the old member and installation records are initially active. A valid signature with the earlier head is refused, leaves the restored database unchanged, and keeps platform, runtime, and model admission closed. The full journal applies two changes while the gate is closed; repeating it applies zero changes and preserves all public table and sequence digests. After admission opens, the platform methods give 404 for the removed member and 401 for the revoked installation. The owner and another installation remain usable. The same New API wallet still shows the original 32 quota points and reaches 64 only after one new admitted model call.

Retain `cutover.json`, `backup-witnesses.json`, `revocation-replay.json`, `report.json`, `cleanup.json`, and the test log from the printed evidence directory. The reports store digests, counts, and synthetic identities. The private parent, archives and signed journal are removed after the exact owned processes and database containers have exited. See the [November 23 run](evidence/momo-release-2026-11-23/coordinated-revocations.json) for the pinned inputs and the observed results.

This fixture covers detached file recovery. Active Linux Fleet recovery still needs verification of host reservations, release installation and rollback, and recovery of operations interrupted between a host effect and its receipt. Hosted enrollment and payment interruption are outside this cutover. Production admission requires the full backup manifest and reviewed schema and release compatibility policy, a measured pending-operation inventory across the services, and a current authenticated revocation authority for replay. The measured subset in this recipe cannot qualify those gates or authorize removal of the restricted directory.

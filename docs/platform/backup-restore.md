# MoMo backup and restore qualification

Status: local fixtures verify quiesced platform database restore, New API model wallet restore, and a [five-component rehearsal](../verification/momo-fleet-recovery.md) that also replays post-backup member and installation revocations before opening fixture admission. A production restore procedure remains pending; the fixtures use synthetic data.

The fixture takes no source path, database URL or journal input. It requires the local Docker socket and a cached PostgreSQL 16 image. It creates separate disposable PostgreSQL instances, a private archive directory and synthetic accounts. It removes a member and revokes an installation through the actual HTTP API before stopping HTTP admission and draining transactions. Table digests and `pg_dump` use the same exported repeatable-read snapshot. Sequence state and the separate migration manifest are captured while the source remains quiesced; they are not transaction-snapshot guarantees for live writers.

```sh
node --experimental-strip-types --test scripts/platform-release/recovery-revocations.node-test.ts scripts/platform-release/recovery.node-test.ts
```

Two fresh databases independently restore the same private custom archive. All 53 public table and 2 sequence digests match the snapshot before replay and after the migration compatibility gate. Both restores retain the pre-backup revocations. An anonymous runtime-self request returns 404; the fixture does not infer broader runtime availability from that request.

For the later revocations, the source removes another member and revokes another installation through HTTP after the backup. A synthetic authority produces an Ed25519 signed record from the corresponding committed audit rows. The fixture keeps it outside the archive and binds it to the archive digest, backup set, authority, epoch and separately held expected watermark. The restore refuses journals with a stale checkpoint, a mismatched membership version or an incorrect installation owner even with a valid signature. None changes restored public data or calls `listen()`. The fixture checks the exact local container, restore database and a fresh marker before invoking the existing platform revocation functions.

Each restore applies two revocations. A second replay in the same restored database makes no changes; all public table and sequence digests match the first replay. Only then does the fixture start the platform HTTP listener. It observes 404 for the removed member, 401 for the revoked installation credential and 200 for the unaffected account and installation. The evidence files include the archive and journal digests, checkpoint, outcome per restore, and cleanup of the three exact containers and private archive directory.

The schema gate refuses unknown future migrations, missing historical receipts and changed migration checksums before HTTP admission. Compatible initialization/upgrades and current-schema restarts remain supported. Actual main-process verification starts cleanly against the compatible database, then refuses the same database after insertion of a synthetic future migration.

A deployable restore needs a durable revocation authority independent of the database being restored, an authenticated current checkpoint, durable replay receipts, and a deployment-wide admission gate. An auditor cannot infer freshness from a signature alone. The fixture owns its signer and targets, submits the normal platform transactions separately, and does not exercise process interruption or concurrent production writers. It covers organization member removal and the platform installation endpoint; desktop-device, workspace-grant and native-key recovery remain open. The coordinated rehearsal uses detached Fleet files; active host recovery and worker reconciliation still need their own acceptance. Keep production model and host-job admission closed until those gates pass.

## Independent New API model wallet restore

Run this on macOS with Node 24 and the accepted local M5 New API test executable. The fixture checks the SHA-256, then runs its own private copy. It accepts no database path, channel URL or live credentials.

```sh
MOMO_VERIFY_PRICING_GATEWAY_BINARY=/absolute/path/to/composed-gateway-fixture \
  node --test scripts/platform-release/native-wallet-restore.node-test.mjs
```

The fixture funds one synthetic wallet through the native admin API and routes models to the existing fake provider on loopback. It does not configure payment credentials or forward payment routes. After the native API settles the two source requests, the fixture closes its request listener, observes the exact source child exit and confirms its ports are closed. A held read transaction leaves newer commits in the SQLite write-ahead log (WAL). The main-file-only control loses both debits. SQLite's backup API reads those commits after the writer exits; the copied database passes `integrity_check` and is packaged as a stand-alone file without journal sidecars.

The original data directory is removed before a new native process opens a restored copy. Its database and native API agree on both original request IDs, consumer records, quota balances and total usage. The same synthetic model key handles exactly one new request. Values are internal test quota, not currency.

| Checkpoint | Individual debits | Wallet used | Wallet remaining |
| --- | ---: | ---: | ---: |
| Original and restored | 32, 29 | 61 | 999,939 |
| After one new model request | 32, 29, 617 | 678 | 999,322 |

This covers one already-settled SQLite model wallet under the pinned binary. It does not qualify real payments, recharge recovery, an interrupted settlement, MySQL or PostgreSQL wallet restore, or a combined backup with the other services. Reports record digests and fixture observations; the temporary wallet, credentials and archive are removed.

## Offline backup-set contract

`scripts/platform-release/backup-set.ts` adds an offline declaration check for five components: platform database, native financial database, runtime state, Fleet state and separately encrypted/restricted private material. It compares their common set/quiescence identity, source/artifact/schema compatibility tuples, archive digest/size witnesses, runtime configuration/usage/alerts, Fleet reservations/journal/release, original pending-operation inventory and revocation authority epoch/watermark. Platform migration receipts and native schema compatibility remain separate. New API remains the declared financial authority.

```sh
node --experimental-strip-types --test scripts/platform-release/backup-set.node-test.ts
```

The 24 focused cases and independent narrow TypeScript/lint checks passed. The function reads already-loaded documents and performs no file, database, network, process or replay action. Policy and observations are caller-supplied and unauthenticated; archive bytes and actual quiescence are not inspected. A caller's old witness cannot prove freshness.

Every result is `admission: "closed"`. Missing/incompatible components, unequal archive/state witnesses, stale or absent revocation authority and unresolved original operations return `operator_required`; a complete compatible set with no pending operations is only `ready_for_reconciliation`. No result opens HTTP/model/job admission. The platform fixture exercises the same watermark boundary with a signed synthetic journal. Neither local fixture produces a complete coordinated backup set or qualifies a production restore.

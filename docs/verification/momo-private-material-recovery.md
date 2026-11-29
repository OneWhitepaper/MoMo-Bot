# MoMo private material recovery fixture

This fixture verifies selected private material as part of the same closed cutover as the platform PostgreSQL, native New API SQLite and portable workspace archives. It generates its own secrets, creates fresh loopback services and accepts no live source path or credential. Keep the original three-component and this historical four-component rehearsal as separate evidence. Use the [current coordinated recipe](momo-fleet-recovery.md) to re-run with the detached Fleet files and the same private-material checks.

Run the isolated archive checks with Node 24:

```sh
node --experimental-strip-types --test scripts/platform-migration/private-material.node-test.ts
```

The private archive uses AES-256-GCM with a fresh nonce and a random 32-byte key kept in a separate owner-only directory. Authentication binds the backup set, quiescence operation, watermark, compatibility digests, key reference and exact item inventory. Restore requires the independently held key and the expected archive SHA-256 and size. It does not release private material until all checks pass. The component receipt contains an archive digest, count and digest of an opaque key reference; the reference is not derived from the key. The caller must supply the authorized scope and independently held receipt. A successful decrypt cannot establish a production cutover or a current revocation watermark.

The workspace archive still excludes model connections. Once the source services and homes are gone, the coordinator reads the separate private archive and uses the recovered settings to start the new native process, verify the original platform session, preload the fresh runtime's model connection and unlock its portable archive. A different platform signing key cannot verify that session. The fixture rejects a missing private archive, a different backup set or cutover watermark and altered ciphertext before starting destination services. Changing the reported ciphertext digest does not make a tampered archive pass authentication. Once reconciliation succeeds, a new model turn adds one new native debit and leaves the restored debit unchanged.

The fixture reports its evidence directory. Keep `cutover.json`, `report.json`, `cleanup.json` and the test output. The coordinator removes its private archive and key directory, stops only its recorded child processes and removes only its owned PostgreSQL containers. None of these private files belongs in release artifacts. The four-component rehearsal did not exercise Fleet state, hosted enrollment, managed credential rotation, later revocation replay or a production key custodian.

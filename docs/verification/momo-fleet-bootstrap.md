# Fleet bootstrap and private release staging

These checks cover initial registry creation, Fleet host credentials in PostgreSQL, and ordinary-user staging and installation of offline Linux arm64 artifacts. They do not create host services, publish a release, or dispatch workspace jobs.

Run from the project root with Node 24, installed dependencies, and a running local Docker engine for the PostgreSQL fixture:

```sh
node --experimental-strip-types --test server/fleet-empty-bootstrap.test.ts server/fleet-bootstrap.test.ts
node --experimental-strip-types --test apps/platform/test/fleet-host-bootstrap.test.ts
pnpm exec vitest run server/fleet-offline-release.test.ts server/fleet-release.test.ts server/fleet-registry.test.ts
```

The PostgreSQL test uses the checked-in fixture to create and migrate a fresh loopback database in a disposable container with tmpfs storage. The child CLI runs with a temporary home and private URL and token files. The fixture generates a revision-one registry, uses its domain, host ID and generation to enroll, and confirms concurrent rotation and revocation against the same database. Uppercase domains are rejected for new registries; parsing existing registry bytes retains their original spelling.

For an unconfirmed commit, keep any token file in its private directory. Match the host ID, generation and expected revision in `momo_fleet_hosts`. After enrollment or rotation, also make sure `revoked_at` is null and the SHA-256 of the token, excluding its final newline, matches `credential_hash`. Compare the digest privately; do not print the token. A competing rotation can advance to the same revision with a different token. After an unconfirmed revoke, confirm the matching row has a recorded revocation timestamp. The test simulates a missing acknowledgement both when the transaction did not commit and when it did. It checks that a parent-directory close failure before commit removes an owned token, and that failure to establish the token's identity reports any retained file separately.

The offline stager captures its archive and staging paths at entry. Before creating a stage, it checks the pinned archive digest, requires both `metadata.fleetRecipeSha256` and `package.json`'s `momoFleetSource`, and derives the Fleet identity with the same helper as the offline builder. The derived identity must match both `metadata.fleet` and the pinned release record, including the order of `readableSchemas`. A missing field yields `embedded_identity_missing`; a malformed or conflicting identity yields `embedded_identity_mismatch`. Tests recompute the synthetic file and archive digests for missing and mismatched identity cases, and assert that staging never starts. The stager verifies the copied file inventory before returning the inert private stage. If the first permission update fails, it removes the directory once it can confirm its identity; if identity or cleanup cannot be confirmed, its error identifies the directory that may remain. The fixture never executes bundled programs. The earlier manifest-only v4 derivative established compatibility of the tar/PAX format and large file inventory; it is ineligible under the current identity contract.

On November 23, 2026, an ordinary user staged the unmodified Linux arm64 Fleet replay archive against the separate resolve release record: 94,060,623 bytes, SHA-256 `89df62cd3b24edfcd2bf7aa83159f595abc69e578da6b8aeb5a2d30c52c2d990`, with 2,718 verified files. The copied Node and server entrypoints matched their digests. No installation receipt or activation permission was issued; the temporary stage was removed and the archive digest was unchanged.

To reproduce a stage under the current verifier, use the offline `--fleet` replay archive and the matching `fleet-release.json` emitted only after its target qualification. The older archive above does not meet the current build provenance checks. Run as the ordinary owner of the archive, from the repository root:

```sh
MOMO_FLEET_ARCHIVE=/absolute/path/to/replay/momobot-0.1.174-linux-arm64.tar.gz
MOMO_FLEET_RECORD=/absolute/path/to/target/fleet-release.json
node --input-type=module - "$MOMO_FLEET_ARCHIVE" "$MOMO_FLEET_RECORD" <<'JS'
import { mkdtemp, readFile, readdir, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageFleetOfflineRelease } from './server/fleet-offline-release.ts';

const [archive, record] = process.argv.slice(2);
const archivePath = await realpath(archive);
const release = JSON.parse(await readFile(record, 'utf8'));
const stageParent = await realpath(await mkdtemp(join(tmpdir(), 'momo-fleet-stage-')));
try {
  const stage = await stageFleetOfflineRelease({ archivePath, release, architecture: 'arm64', stageParent });
  const { kind, activationAllowed, manifestSha256 } = stage;
  await stage.dispose();
  console.log({ kind, activationAllowed, manifestSha256 });
} finally {
  if ((await readdir(stageParent)).length === 0) await rmdir(stageParent);
}
JS
```

November 23, 2026 results: 18 bootstrap and codec tests, 104 staging/release/registry tests, five PostgreSQL fixture results, and scoped TypeScript and lint checks passed. The PostgreSQL fixture was removed and separately confirmed absent by ID. Privileged installation, admission, launch, dispatch, activation and upgrade/rollback still require their own evidence.

## Private Fleet installation and retry

The ordinary-user installer is a Task 3 prerequisite for a private release store. Give `installPrivateFleetRelease` the issued stage and a separate, canonical `0700` `releasesDir` owned by the same ordinary user. It copies and syncs the files and directories, verifies the copy and then publishes a single receipt at `<version>-<archive SHA-256>/.fleet-installation.json`. The receipt points to the completed directory in that slot. The installer does not emit `.installed.json`, select a workspace release, execute any package code or start a service.

After the stage has been removed, `reopenPrivateFleetInstallation({ releasesDir, release, manifestSha256 })` verifies the receipt, its candidate and the entire file inventory against the independently retained release record and manifest digest. Concurrent installation attempts return the same committed bundle. A receipt with conflicting identity or content is left in place and refused. If the process stopped before publishing a receipt, a later attempt leaves the unreferenced candidate untouched and starts a new copy. If it stopped after publication, retry verifies and syncs the original receipt without copying again. The caller owns cleanup of the private fixture and any unreferenced candidates.

To exercise the installation using the same qualified artifact, set `MOMO_FLEET_ARCHIVE` and `MOMO_FLEET_RECORD` as above, and point `MOMO_FLEET_TARGET` to that target run's `summary.json`. This recipe creates and cleans only its own temporary filesystem root. The reopen runs as a separate process after the stage is gone:

```sh
MOMO_FLEET_TARGET=/absolute/path/to/target/summary.json
node --input-type=module - "$MOMO_FLEET_ARCHIVE" "$MOMO_FLEET_RECORD" "$MOMO_FLEET_TARGET" <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPrivateFleetRelease } from './server/fleet-offline-install.ts';
import { stageFleetOfflineRelease } from './server/fleet-offline-release.ts';

const [archive, record, summary] = process.argv.slice(2);
const archivePath = await realpath(archive);
const release = JSON.parse(await readFile(record, 'utf8'));
const target = JSON.parse(await readFile(summary, 'utf8'));
assert.equal(target.qualification, 'qualified_local');
assert.equal(target.deliverySha256, release.sha256);
const manifestSha256 = target.target.manifest.sha256;
const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-fleet-private-install-')));
const stageParent = join(root, 'stages'), releasesDir = join(root, 'releases');
try {
  await mkdir(stageParent, { mode: 0o700 }); await mkdir(releasesDir, { mode: 0o700 });
  const stage = await stageFleetOfflineRelease({ archivePath, release, architecture: 'arm64', stageParent });
  assert.equal(stage.manifestSha256, manifestSha256);
  const installed = await installPrivateFleetRelease({ stage, releasesDir });
  assert.equal(installed.activationAllowed, false); assert.equal(installed.reused, false);
  await stage.dispose();
  await assert.rejects(lstat(stage.directory), { code: 'ENOENT' });
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { reopenPrivateFleetInstallation } from './server/fleet-offline-install.ts';
    console.log(JSON.stringify(await reopenPrivateFleetInstallation(JSON.parse(process.argv[1]))));
  `, JSON.stringify({ releasesDir, release, manifestSha256 })], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
  const reopened = JSON.parse(output);
  assert.deepEqual(reopened, { ...installed, reused: true });
  const manifest = JSON.parse(await readFile(join(reopened.bundlePath, 'manifest.json'), 'utf8'));
  await assert.rejects(lstat(join(reopened.bundlePath, '.installed.json')), { code: 'ENOENT' });
  console.log({ kind: reopened.kind, activationAllowed: reopened.activationAllowed, reused: reopened.reused,
    archiveSha256: release.sha256, manifestSha256, verifiedFiles: manifest.files.length });
} finally {
  await rm(root, { recursive: true });
  await assert.rejects(lstat(root), { code: 'ENOENT' });
}
JS
```

Run the smaller filesystem fixtures, including child-process interruption immediately before and after receipt publication:

```sh
pnpm exec vitest run server/fleet-offline-release.test.ts -t 'private Fleet offline installation'
```

On November 23, 2026, the documented staging and install/reopen recipes passed using the qualified Linux arm64 replay archive. The archive's SHA-256 was `8b71ba8e0d74d75256408f7246a1eccaa3f17cd6bcae94ac90a44c2f3690d68d`; the independently recorded manifest digest was `4e5f82c99c2f06c27ae8299f63f8a42adc52a861663a0a5483c3421e4f7d92a4`. A separate ordinary-user process reopened the same committed copy, verified 2,719 files and returned `activationAllowed: false`. The fixture directory was removed and the archive digest was unchanged.

Run the tests as an ordinary user. They use newly allocated temporary directories and verify copies with synthetic app and native files. This exercise covers process interruption on the test filesystem; it does not establish power-loss recovery on a Fleet host or the privileged `/opt/momo/releases` writer. The shared verifier now also requires producer build provenance, the exact archived lock and the expected Linux native slot, so the earlier `89df62cd…` artifact is historical evidence and cannot pass the current contract.

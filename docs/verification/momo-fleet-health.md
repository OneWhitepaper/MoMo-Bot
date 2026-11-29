# Fleet release health verifier

`checkFleetHealth` reads a purpose-limited credential from an explicit local file. It accepts a private, single-link regular file owned by the runner, with exact `0400` or `0600` permissions. The credential is a `momo_fleet_health_` token and its only destination is `GET /api/health` at the selected IPv4 loopback port. The probe uses one deadline across both requests and their bodies. It follows no redirects, accepts only bounded JSON, and does not send cookies or the credential to `/api/health/hosted`.

HTTP 200 passes only when the first response has the expected workspace UUID, slug, binding UUID, release version, source commit, build ID and artifact digest. The second response must report portal membership and the exact hosted v1 contract for that slug on the same TCP connection. The public response `{"app":"openmausbot"}` is insufficient. The caller must separately establish that the selected listener belongs to the restarted Linux unit and that the expected release identity comes from verified installed bytes. This verifier does not establish either fact from a remote response.

```sh
pnpm exec vitest run server/fleet-health.test.ts
```

The fixture starts a real Node HTTP listener on an ephemeral `127.0.0.1` port and records both request paths, whether the expected synthetic token was presented, and the client socket identity. It asserts fail-closed behavior for the wrong release, workspace or binding, a dropped connection, a stale hosted contract, a stalled body, oversized or ambiguous JSON, and a shared or linked credential file. Each test closes its connections and deletes its temporary credential directory. No service on the user’s machine, platform workspace or provider is used.

The [run manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-health/verification.json) binds this result. The responder in this fixture emits synthetic data. Production routing, root-owned installed-release and credential provisioning, exact unit/port ownership, and C2/C3 readiness are still required before Fleet may open a route or mark a workspace running.

## Runtime diagnostic response

The runtime now reads `MOMO_FLEET_HEALTH_FILE` at boot. The file must be an
absolute path to a bounded, single-link regular file owned by the runtime's
effective UID, with mode 0400 or 0600. Its compact JSON has exactly
`{version:1,workspaceId,workspaceSlug,bindingId,release:{version,sourceCommit,buildId,artifactSha256},token}`.
The three workspace/binding fields must match the loaded runtime connection.
The token is a separate `momo_fleet_health_` credential. The host checker reads
its own root-owned raw-token copy; that copy and this runtime configuration
must contain the same token. The runtime removes the file path from its
process environment after loading it. A restart is required to rotate it.

Only that bearer on `GET /api/health` receives the exact diagnostic identity
and `Cache-Control: no-store`. A wrong health credential receives 401. Normal
health replies and authorization of all other API routes retain their existing
behavior. This diagnostic response reports launch configuration; the caller
must separately verify the installed bytes and actual systemd listener. It
does not enable hosted access or satisfy `/api/health/hosted` readiness.

```sh
pnpm exec vitest run server/fleet-runtime-health.test.ts server/fleet-health.test.ts
pnpm exec vitest run server/fleet-runtime-health.e2e.test.ts
```

On November 23, 2026, the actual source runtime in an isolated temporary home
returned its exact synthetic launch identity, rejected a wrong credential,
preserved the app-only public reply, and refused configuration API access with
the diagnostic bearer. Hosted readiness remained 503 and the complete checker
returned false. The process, private home and its two listeners were cleaned.
The [source and process evidence](../../.superpowers/sdd/2026-11-23-momo-fleet-runtime-health/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-runtime-health/independent-review.md)
are accepted for this diagnostic scope. The previously qualified Linux archive
predates this change; it does not provide build evidence for the new response.

## Packaged Linux diagnostic response

The unpublished arm64 runtime now has an independently accepted package
qualification for the diagnostic endpoint. The exact tuple is:

| Identity | Value |
| --- | --- |
| Linux archive SHA-256 | `80a5e837d877a522f9ec3f4d29ae95a8b9df0db4ec0bb3c362ee1f9d2d5dc6a2` |
| Installed manifest SHA-256 | `150cb73325917097cc69c5f275c6489543c4c256963a0c1ecd492413087df157` |
| Generated source fixture | `60cd65664763fc22c0e8d9dcff9d474d2eebe4ab` |
| Version | `0.1.174` |
| Build | `linux-arm64-1cb31ccc22b0399663cd8b7084935219e15e6c26788abf4c02de285d9c923b8f` |

The generated Git revision is disposable build-fixture provenance outside
the user's checkout, not a published or upstream commit. The
[original report](../../.superpowers/sdd/2026-11-23-momo-fleet-diagnostic-runtime/report.md)
and [first independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-diagnostic-runtime-review/final-review.md)
record real ordinary installation and a separate packaged diagnostic run.
Docker inspected network-none containment on the created, never-started
container before its first instruction. The installed Node process's PID,
UID, executable, entry hash, network namespace and actual loopback listener
inode match the raw diagnostic HTTP evidence. Correct-purpose identity is
200/no-store; wrong bearer is401; config reads and writes are403. Hosted
readiness stays503 and the complete checker stays false.

The initial build had two provenance findings: unnecessary registry use
despite cached dependencies, and an incomplete copied-store link inventory.
Those historical findings remain. The separate
[fix1 offline build](../../.superpowers/sdd/2026-11-23-momo-fleet-diagnostic-runtime/fix1/report.md)
rebuilt the exact retained source under OS network denial with complete
file/type/link inventories. Only locked dependency contents were staged;
no input link was copied and every generated link resolves inside the owned
source. All eight cached target dependencies were independently checked
against the earlier fixed cache and lock. Normal network-none replay
produced byte-identical npm and Linux archives and the same installed
manifest, so the original actual target records apply to the same bytes.
No additional target execution is claimed.

The [original reviewer's fix1 acceptance](../../.superpowers/sdd/2026-11-23-momo-fleet-diagnostic-runtime-review/fix1-review.md),
SHA-256 `a477afff60af38f186af630c47757ccb817f08cc5706012c6a0ae8393b51b062`,
verifies the corrected provenance, exact-byte evidence linkage and cleanup.
All five exact containers and both private build roots are removed. The
report, retained scripts and per-stage execution records provide reproduction
inputs; use fresh owned output paths and retain the network restrictions.

This package qualification does not prove root-owned installation, native
systemd first-start, worker recovery, hosted login/readiness, seed ACK,
activation, public ingress, lifecycle completion or marker clearing. A
first-start candidate must separately bind this exact artifact and its
qualification records to the held owner and actual unit/process/socket.

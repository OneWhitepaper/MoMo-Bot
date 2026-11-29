# Fleet per-workspace release selection

`planFleetUpgrade` includes the expected old and selected systemd drop-in for each workspace. The path is `/etc/systemd/system/openmausbot@<slug>.service.d/90-momo-release.conf`. The drop-in replaces the inherited `ExecStart` with the MoMo release's bundled Node and CLI entrypoint under `/opt/momo/releases/<version>-<archive SHA-256>`. The CLI receives the existing workspace environment and explicit `serve` arguments. Each path and the workspace slug are literal. The previous and selected release records must both match the approved repository and target architecture.

A reader can compare bytes against the plan: `previous`, `selected`, `unchanged` when both are identical, or `conflict`. A missing file is a conflict. Matching bytes establish the observed desired configuration only. A future host worker still needs to validate the installed files, the actual unit configuration under its durable claim, and the running process before confirming a release. The planner writes no files and starts no services.

```sh
pnpm exec vitest run server/fleet-release-selection.test.ts server/fleet-upgrade.test.ts server/fleet-release.test.ts
```

On November 23, 2026, an isolated Linux arm64 fixture exercised publication of these bytes into an owned tmpfs layout. It used the fixed image `sha256:c133efe216ffb6e785ed9a8be55a29fcb86775e8008ae0a9f0ed6af4f175bb03` and the unchanged qualified MoMo archive with SHA-256 `8b71ba8e0d74d75256408f7246a1eccaa3f17cd6bcae94ac90a44c2f3690d68d`. The new selection named the bundled Node and packaged CLI. Both matched their entries in the independently pinned manifest. The previous release was a synthetic selection record.

The fixture started with two absent files, created two separate root-owned mode-0644 previous selections, and replaced only alpha's file after syncing the new file and then its containing directory. A new process read alpha as `selected` and beta as `previous`; beta's inode, digest, owner and mode were unchanged. The fixture had no network, capabilities, host service mounts, or published ports. The exact container exited successfully, the allocator confirmed absence by ID and name, and the owned input directory was removed. See the [fixture report](../../.superpowers/sdd/2026-11-23-momo-fleet-release-selection/linux-976Vfb/report.json), [cleanup](../../.superpowers/sdd/2026-11-23-momo-fleet-release-selection/linux-976Vfb/cleanup.json) and [targeted regression evidence](../../.superpowers/sdd/2026-11-23-momo-fleet-release-selection/verification.json).

To reproduce with the retained local candidate, exact image and local Docker endpoint recorded by that run, invoke `node .superpowers/sdd/2026-11-23-momo-fleet-release-selection/run-fixture.ts` from the checkout. The runner records a new isolated result and uses the existing exact-ID fixture allocator. It does not run the bundle or systemd. This is per-instance configuration evidence on tmpfs; it does not qualify a privileged writer, real unit precedence, persistent host storage, service restart, hosted health, rollback or fleet dispatch.

## Actual systemd selection

On November 23, 2026, a new Ubuntu 24.04.5 arm64 Lima VM ran systemd 255 as PID 1. The VM used a separate Lima home, a pinned base image, no host mounts, and no published workspace ports. The fixture rendered the repository’s actual unit template, environment files and per-workspace selection drop-ins. It installed the same qualified MoMo 0.1.174 archive into two paths. Both copies passed verification of all 2,719 payload files. The previous path was a synthetic alias for testing selection. Each workspace ran under its own UID and inside a test-only private network namespace. The fixture provided a no-op fence dependency to isolate the selection test.

`systemd-analyze verify` passed for both units. After replacing alpha’s drop-in and running `daemon-reload`, systemd reported the new launch command while the old alpha process was still running. Restarting alpha launched the bundled Node and CLI from the selected path with the expanded workspace arguments. Its server child answered HTTP 200. Beta retained its original executable path, process IDs, systemd invocation, start timestamp and drop-in file. Its server child continued answering HTTP 200. The fixture then stopped both units. Both test VMs and their directories were deleted, and their local SSH ports were confirmed closed. [Observed actions and state](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/vm-i8h4mzvr/events.json) · [Cleanup](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/vm-i8h4mzvr/cleanup.json) · [Evidence digests](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/verification.json)

The first attempt compared systemd’s diagnostic `ExecStart` timestamps before and after `daemon-reload`. The rerun checked the configured command and the process and invocation identities separately. [First attempt](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/vm-fgd0d9kq/events.json) · [First VM cleanup](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/vm-fgd0d9kq/cleanup.json)

To reproduce in the same checkout with the retained Lima tool, base image and archive, run the three commands below. Use the `fixture` profile printed by the boot command as `MOMO_FLEET_PROFILE`.

```sh
python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/boot-fixture.py
python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/run-fixture.py "$MOMO_FLEET_PROFILE"
python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-selection/cleanup-fixture.py "$MOMO_FLEET_PROFILE"
```

This verifies the generated selection and a single manual service restart. Host writer integration, upgrades between distinct releases, authenticated hosted health, rollout and rollback, nftables and Caddy isolation, and the A06/A15 acceptance checks remain open.

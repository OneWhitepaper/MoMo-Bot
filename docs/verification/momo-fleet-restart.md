# Fleet listener and interrupted restart

On November 23, 2026 a fresh Ubuntu 24.04.5 arm64 guest ran systemd 255 as PID 1. The guest had no host mounts, forwarded credentials or published workspace ports. The previous selection fixture's unit renderer and verified 2,719-file archive were reused. Both paths held the same archive (`8b71ba8e0d74d75256408f7246a1eccaa3f17cd6bcae94ac90a44c2f3690d68d`). Each unit ran under its own UID and private network namespace; the fence was a fixture stub.

The probe found each exact IPv4 loopback listener in the server process's network namespace, then matched its kernel socket inode to the server child's open descriptor. It checked the CLI and server processes' cgroup and `INVOCATION_ID` against the systemd unit and held both process descriptors throughout an HTTP request. The HTTP body reported the same server PID. The process descriptors, invocation and listener inode still matched after the request. When asked to verify the new alpha listener against the old invocation, the probe refused.

The fixture synced a private restart intent before launching `systemctl restart openmausbot@alpha.service`. A test-only `ExecStop` gate kept the accepted job in `deactivating` while the harness killed and reaped the exact `systemctl` client. A separate recovery process read the original intent, observed the still-running job, and waited for the selected alpha process and owned listener. It never submitted a second restart. The alpha CLI/server PIDs changed from 1002/1021 to 1228/1237; its listener inode changed from 8816 to 9160. Beta kept the same PIDs, invocation, listener inode and release drop-in. The journal contained only the old and new alpha invocations. After the check, the harness stopped the exact units and removed the VM and its state directory; local SSH port 61164 no longer accepted connections.

See the [ordered guest events](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/vm-r6lh98cw/events.json), [frozen run evidence](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/verification.json) and [cleanup receipt](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/vm-r6lh98cw/cleanup.json).

To reproduce with the [retained selection fixture inputs](momo-fleet-release-selection.md#actual-systemd-selection), use the same fixed Lima binary, base image and local archive. Set `MOMO_FLEET_PROFILE` to the `fixture` path printed by the first command. The harness checks the instance's ownership before guest setup and teardown.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/fixture.py boot
PYTHONDONTWRITEBYTECODE=1 python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/fixture.py run "$MOMO_FLEET_PROFILE"
PYTHONDONTWRITEBYTECODE=1 python3 .superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/fixture.py cleanup "$MOMO_FLEET_PROFILE"
```

This qualifies the Linux observation method and one interrupted restart under the fixture conditions. The recovery process used its own synced intent and the public health route; the production journal writer, host fencing, authenticated hosted readiness, releases with different bytes, real multi-instance rollback and A06/A15 remain separate gates.

The disconnected classifier in `server/fleet-restart.ts` applies the same decision boundary to observations supplied by a trusted host reader. A stable, exact pending restart returns `observe_again`. Once the selected listener belongs to the new invocation, it returns `verify_health`; the caller still needs the authenticated [health probe](momo-fleet-health.md). A boot change, old invocation with no pending job, selection conflict or mismatched listener returns `operator_required`. The classifier does not call systemd or authorize a retry. The production caller must bound observation and collect identity on the connection used for the authenticated probe.

```sh
pnpm exec vitest run server/fleet-restart.test.ts
```

The [offline replay](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-restart/classifier-replay.json) records these three decisions using values transcribed from the guest witness. It does not run the TypeScript classifier inside systemd or exercise its production integration.

# MoMo Fleet systemd parent admission

This candidate admits a fixed root service on an empty Linux arm64 host and
opens the original native store in its actual product worker. It is independent
of the accepted fresh-host candidate. It does not enable Fleet CLI, dispatch,
provision, C2, production deployment, service restart recovery, or retirement of
an existing installation.

## Product roles

`deploy/fleet/momo-fleet-parent.service` starts the fixed native launcher. The
launcher requires PID 1 as its parent and executes Node 24.19.0 at
`/usr/local/bin/node` with only `LANG=C`, preserving the service MainPID. The
parent entry is `/opt/openmausbot/fleet/server/fleet-systemd/parent.ts`.

`openFleetSystemdInstallation()` in
`server/fleet-systemd/installation.ts` takes no arguments. It reads the sealed,
root-owned `/etc/momo-fleet-bootstrap/request.json`, whose fields are exactly
`domain`, `nextPort`, and `nextUid`. The new native installation role connects
directly to `/run/systemd/private`, checks `SO_PEERCRED` for root PID 1, subscribes
before enumerating jobs, and checks the fixed unit, fragment, absence of drop-ins,
ExecStart, MainPID, InvocationID, cgroup, loaded legacy units, queued jobs, and
legacy files. Existing store, install intent, lock, legacy process, unit or job
requires retirement before this role can publish an installation.

Before publication the role masks `openmausbot-fleet.service` and
`openmausbot@.service`. During normal shutdown it retains the exclusive
installation flock, directory descriptors and manager connection until the
parent joins its worker and sends the helper's close request.
The subscription detects short lived legacy events even after their jobs have
left the queue. Unexpected manager configuration or unit changes, helper loss,
and directory rebinding seal admission and cause worker shutdown. A manager stop
or restart job for this exact parent permits a bounded join while retaining the
installation lock. On a monitor fault, the helper exits and releases its
installation flock before the parent joins the worker. The existing installation
records still refuse a fresh admission, and the worker retains its native store
lock until it closes or exits. Daemon reload conservatively seals an active installation.
An empty job listing is an observation, not a lock on the manager queue. Trusted
root administration remains trusted.

`openFleetSystemdWorkerSession()` in
`server/fleet-systemd/worker-session.ts` takes no arguments and accepts no caller
context. It checks its actual kernel parent, the live installation helper, the
manager identity independently, sealed product bytes, durable installation
records and ancestry, then adopts the original native owner into the original
session object. Its initial read is a real session read. The current eligibility
is empty committed genesis with the same living parent. Reopening after registry
mutation is outside this qualification.

The product worker is `server/fleet-systemd/fleet-owned-worker.ts`. Its supervisor
and protocol are byte-for-byte copies of the original files in the same product
slot, preserving the supervisor's fixed sibling worker rule. These are explicit
product mappings, not a fixture worker replacement. The worker performs
open/read/close and the protocol's normal drain. The parent supports a joined
same-parent successor through SIGUSR1.

## Isolated verification

The source and execution receipts are retained under:

`.superpowers/sdd/2026-11-23-momo-fleet-systemd-parent-admission/`

The dedicated Lima 2.3.0 VM used a copied, digest-checked Ubuntu Noble arm64 image,
`plain: true`, no mounts, no proxy propagation, no forwarded agent, no port
forwards, and its own Lima home/cache. Before mutation the guest checked its
fixture owner marker, hostname, root identity, systemd PID 1, and absence of
host filesystem mounts. The retained Node ELF and owner binary were copied into
this guest. The actual product parent and worker were never replaced by fixture
implementations.

`linux-run-12` passed 16 observations but did not retain every guest subprocess
output. `linux-run-13` repeats the same product candidate with command receipt
collection and script digest verification. Its 16 observations cover:

- Actual PID 1 parent to worker, with native store held; same-parent successor
  only after the predecessor drained and joined; normal stop and lock release.
- Refusal of existing installation, stale store, missing bootstrap input, legacy
  process, drop-in, loaded legacy unit, and queued legacy job without a worker.
- Sealing after helper loss, a short lived legacy unit event, manager reload, or
  ancestry rebind, with worker/helper absent and store released.
- Refusal of a successor after its InvocationID record is changed, with that
  changed record left untouched.

The first parent was PID 3720; its workers were 3774 and 3794. The manager peer
was PID 1, unit `momo-fleet-parent.service`, InvocationID
`387bb8dc8b8c455fa26cf0e865e9f2cb`, cgroup
`/system.slice/momo-fleet-parent.service`. Raw journal records retain helper PIDs,
all native/session lifecycle events and refusal outcomes.

The final run contains `source/`, `source-sha256.json`, binary manifests,
`docker-commands.json`, `commands.json`, `guest-commands.json`, complete stdout
and stderr files, static check receipts, `events.json`, and `result.json`.
The compilation used `-Wall -Wextra -Werror`. Targeted TypeScript, oxlint and
four Vitest files passed (eight tests). Empty logs are retained as files.

`vm-cleanup-commands.json`, `guest-cleanup-proof.json`, and `vm-cleanup.json`
record exact cleanup: all four fixture unit MainPIDs were zero, fixed product
processes were absent, owned VM `fleet-05ecf185` was stopped and deleted, its
instance directory was absent, SSH port 57621 was closed, and its exclusive
fixture root was removed. Every compiler container has an exact-ID removal
receipt. The user's live app and data were not used.

The original supervisor, owner loader and retained native owner binary are
unchanged. This branch uses the reservation extension's session bytes recorded
in its source manifest; it does not claim those bytes equal the earlier fresh
candidate's session. `review-package.json` separates this task's new files,
shared frozen dependencies, product staging mappings, commands, and cleanup.

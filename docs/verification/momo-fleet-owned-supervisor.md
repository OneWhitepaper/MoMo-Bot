# MoMo Fleet owned worker supervision

`server/fleet-owned-supervisor.ts` holds its actual spawned `ChildProcess` in
module scope. It starts the fixed sibling `fleet-owned-worker` entrypoint,
accepts no caller arguments, passes no inherited environment, and sends only
`shutdown` over its private IPC channel. Concurrent starts share the current
start; repeated shutdowns share the current stop. A start during shutdown waits
for that stop. The predecessor must have exited, emitted `close`, disconnected
IPC, and closed both captured output pipes before another child starts.

`drained` is an observation, never retirement authority. Shutdown asks the exact
child to stop, then uses that same child handle for bounded TERM/KILL escalation
while its exit remains unobserved. It never signals a supplied PID, a process
group, a stored PID, or a discovered process. Startup timeout, invalid IPC,
unexpected process/IPC failure and an unconfirmed join seal restart admission.
Late pipe closure cannot clear a join failure. No commands or jobs are queued
or replayed by this module.

The product worker still calls `openFleetStoreSession()` and reports
`retirement_required`. It does not call the native owner loader or adopt a
session. This module supplies one owned-child lifetime boundary; it does not
retire an existing legacy writer, qualify a durable initial installation or
parent link, admit an old queue, or enable the production supplier. It is not
wired into the CLI, socket agent, Fleet capability or npm/bundle entry list.

## Disposable Linux verification

The launcher reuses the exact previously qualified Linux arm64 owner artifact
and Node 24.19.0 image. It freezes the relevant source graph and mounts it read
only into a new allocator-owned container with a writable disposable overlay.
It has no network, host ports, shared PID namespace, writable host mount,
privilege, added capability or Docker socket. Only the container overlay
contains the fixed `/var/lib/openmausbot` and `/etc/openmausbot` store paths.

```sh
node scripts/platform-runtime/fleet-owned-supervisor-fixture.ts run \
  /absolute/input.json /absolute/new-evidence-directory
node scripts/platform-runtime/fleet-owned-supervisor-fixture.ts recover \
  /absolute/existing-evidence-directory
```

Inputs are `dockerPath`, `dockerEndpoint`, `runtimeImage`, `architecture` and
`ownerArtifact`. The image must be an exact local `sha256:` ID. Recovery
reconciles only exact allocator-owned resources and runs no scenarios.

The November 23, 2026 run in
`.superpowers/sdd/2026-11-23-momo-fleet-owned-supervisor/linux-run-5/` passed nine
scenarios, ten Node tests including their parent. The original product worker
refused and left the entire store unchanged with no successor. In the remaining
scenarios an explicitly recorded fixture worker replaced the fixed worker
entrypoint only inside the disposable copied tree. That worker used the actual
native owner and session against the synthetic committed store.

The handoff records show the predecessor released its native lock and remained
alive while the supervisor withheld its successor. Only after exact process,
IPC and output-pipe join did the next worker open the same store, adopt a new
session, and read the same native registry bytes. Additional cases covered a
shutdown during startup, an ignored TERM followed by exact-child KILL, a hard
SIGKILL crash, lost IPC, a silent startup, inherited output pipes that outlived
the parent, repeated drain notifications, and invalid IPC. None replayed work.
The fixed store bytes, identities and permissions remained unchanged.

The product worker, fixture worker source and effective replacement each have
separate hashes in the observations. The replacement is never staged into a
package slot. This evidence proves the product supervisor with fixture children
and the real native/session boundary, plus the unchanged product refusal. It
does not prove the product worker can write, legacy retirement, installation
admission, OS lifecycle operations, E2 or A06. The production supplier and the
other Fleet gates remain closed.

The first two runs retain their failures. One exposed Node's output-pipe event
ordering and led to joining all required closure observations independently.
The next two runs passed their smaller frozen scenarios. All five containers
have exact-ID absence receipts. Source hashes, final observations, cleanup
and targeted compiler/lint checks are in the sibling `verification.json`.


The [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-owned-supervisor/independent-review.md)
accepted this limited supervisor contract and implementation. It matched the
26 staged hashes and both launcher/helper hashes, checked the original nine
observations and all five exact container removals, and added three small
Darwin error-boundary checks. Those supplemental checks are separate from the
Linux native/session result. A later root server typecheck passed after the
worker draft diagnostic was repaired; the review and original logs remain
unchanged.

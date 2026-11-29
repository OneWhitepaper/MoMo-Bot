# MoMo Fleet fresh-host installation and admission

The fixed root entrypoint `server/fleet-fresh-parent.ts` creates an empty Fleet
store through a separate installer native role, starts the unchanged owned
supervisor, and owns the actual product worker until exact child join. The
worker opens the reviewed owner addon only after the new internal
`openFleetFreshWorkerSession()` verifies its installation and real parent.
`openFleetStoreSession()` remains closed. No CLI, socket, capability, lifecycle
operation, command or job dispatch is enabled.

## Installation authority

The product source graph must already be staged root-owned with sealed files
at `/opt/openmausbot/fleet/`. The fixed Node executable is
`/usr/local/bin/node`, version 24.19.0, and must also be sealed. The dedicated
root installer accepts only JSON with `domain`, `nextPort` and `nextUid` on
stdin and no additional arguments, environment configuration, IPC or supplied
paths/PIDs. Staging these trusted artifacts is the root provisioner's trust
boundary; it is not authenticated by an unprivileged installation request.
The installation records the exact source graph, native manifests/binaries and
Node binary digest. The independent installer role uses
`server/native/fleet-install/linux-arm64-gnu/`; it is not staged by ordinary
bundling or npm assembly. This candidate supports Linux arm64 only.

The native installer exclusively creates and flocks
`/var/lib/.momo-fleet-install.lock`, retains descriptors for the fixed ancestry,
and publishes a prepared installation journal before creating the store. It
holds the new `host.lock` while publishing prepared bootstrap, genesis
registry, committed bootstrap, installation record and active-parent record,
then the committed installation journal. Files and created/publication
ancestors are fsynced and read back against their descriptor identities. A
partial installation, stale fence or any unexplained prior namespace refuses
reentry. There is no automatic removal or recovery of uncertain installation.

The durable ancestry contains `/`, `/etc`, `/var`, `/var/lib`,
`/etc/openmausbot`, `/var/lib/openmausbot`, its `.fleet` and `.fleet/jobs`,
the installation fence and `.fleet/host.lock`. The worker rereads all ten
identities and requires matching committed journal, installation, active
parent, empty bootstrap/registry and sealed artifact pins. Its actual kernel
parent must have the fixed parent command line/executable, recorded start time
and boot identity. It requires a connected real Node IPC channel and takes no
authority parameters. It opens/adopts the native owner and reads an absent
operation before reporting ready. Shutdown closes the session before drained
and real process exit; the reviewed supervisor joins all process, IPC and pipe
closure observations before starting the successor.

This is a new empty-host path. An existing config/store/runtime namespace,
legacy unit or installation record returns `retirement_required`. The current
candidate also refuses an existing `/run/systemd` or system bus socket, so
normal systemd-managed hosts remain outside its admission. Process inspection
observes known legacy entrypoints only. Neither namespace absence nor the
installation flock establishes retirement of arbitrary root programs or
queued unknown writers. Existing-host takeover, service-manager/queue
qualification, parent crash recovery, installations of nonempty stores,
upgrades and production dispatch remain separate work. Even a cleanly stopped
parent's durable active record cannot authorize a new parent; only exact
successors of that still-owned parent are admitted.

## Disposable Linux verification

```sh
node scripts/platform-runtime/fleet-fresh-install-fixture.ts run \
  /absolute/input.json /absolute/new-evidence-directory
node scripts/platform-runtime/fleet-fresh-install-fixture.ts recover \
  /absolute/existing-evidence-directory
```

Inputs pin local compiler/runtime image IDs, Docker binary/endpoint,
architecture and the already-qualified owner artifact. Compilation uses a
read-only compiler container with only its fresh output writable. The runtime
has an isolated writable overlay, read-only frozen source mount, private PID
and IPC boundaries, no network, no privileges/capabilities and no writable
host data mount. Both exact container IDs are journaled and their absence
verified after cleanup. Recovery only reconciles allocator-owned resources.

The November 23, 2026 frozen `linux-run-6` passed 18 scenarios, 19 Node tests,
using the actual unchanged-in-fixture product worker. It proved fresh
publication, native store open/read/close, unchanged store identities/bytes and
exact same-parent successor; refusal for prior empty namespaces, fence,
journal, legacy unit/control namespace and systemd controller; caller trust
fields; missing installation and a different real parent; missing/stale/
mismatched installed records, uncommitted journal, unsealed worker and wrong
owner role; and parent crash refusal. A zero file-size process limit caused a
real native write interruption and left a fence that sealed retries. No test
accepted a supplied lifecycle postcondition or substituted a fixture worker.

Evidence and exact hashes are in
`.superpowers/sdd/2026-11-23-momo-fleet-fresh-host-admission/verification.json`.
Earlier runs retain their results: run 1 proves the installation contract
before worker admission; run 2 is the expected actual-worker red test; run 3
is the first actual worker success; run 4 exposed an extra environment field
from the fixture's shell limit wrapper; run 5 fixes that fixture wrapper and
passes its smaller final set. All twelve exact container resources were
removed. The previous supervisor evidence remains evidence for its separately
frozen worker candidate; its source snapshot is retained unchanged.

The [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-fresh-host-admission/independent-review.md)
accepted the specification and quality within this scope. It checked the
frozen/current source hashes, actual worker observations, exact join order,
container isolation and fresh absence of all twelve container IDs. Targeted
type and lint checks passed. No normal systemd host, lifecycle or dispatch
acceptance is implied.

# MoMo Fleet store owner

`server/fleet-store-session.ts` owns an existing committed Fleet store for one
native lock interval. It validates the bootstrap and closed publication graph,
synchronizes the fixed files and their ancestors, and keeps the same
`host.lock` descriptor locked until close. Claim writes a prepared journal,
claimed registry and claimed journal in that order. Retention completion derives
its final registry from the session's original base and complete stored
checkpoints, then writes finalizing, final registry and committed publication.

`openFleetStoreSession()` remains unavailable with `retirement_required`.
Caller arguments return `arguments_not_supported`. Neither the native loader
nor `adoptFleetStoreSession` supplies predecessor retirement, install admission,
supervisor authority or production readiness. The CLI, socket agent and Fleet
capability remain disabled. Ordinary adoption refuses unresolved publication
graphs; crash recovery and other action finalizers remain open.

The owner addon is separate from the read-only inspector. It uses the same fixed
Linux paths and descriptor-bound checks, validates expected bytes before each
replacement, synchronizes each temporary file and publication directory, and
reads the committed bytes back. A failed store, CAS or I/O operation poisons the
native owner; malformed invocations rejected before store admission have no
effect. A failed write or changed session observation closes the TypeScript
session. Unknown temporary files and namespace drift refuse admission.

## Explicit build and packaging

The direct builder accepts `--kind owner` with explicit local compiler/header
inputs and fresh output. The default kind remains `readonly`. Owner manifests
use `kind: "momo.fleet-store.owner"` and select `fleet-store-owner.node`.
No dependency lookup or download occurs in this build path.

```sh
node scripts/build-fleet-store-native.mjs --kind owner \
  --compiler /absolute/compiler --headers /absolute/node-headers \
  --output /absolute/fresh-output --architecture arm64
node scripts/bundle-server.mjs \
  --fleet-owner-native-input /absolute/frozen-output \
  --fleet-owner-native-target linux-arm64-gnu
node scripts/build-npm-package.mjs
```

The final literal slot is
`dist-server/native/fleet-store-owner/linux-arm64-gnu/`. The x64 counterpart
requires its own explicit build and qualification. Bundle and npm assembly
revalidate sealed files, exact manifest fields, target and binary digest.
Ordinary bundling removes a previously staged owner slot. Explicit staging does
not enable the production supplier. The runtime loader requires sealed
root-owned artifacts and trusted ancestors; a development checkout owned by the
current macOS user is not a runtime installation.

## Disposable Linux verification

The launcher uses exact already-present compiler/runtime image IDs from a local
input file. Its `compilerInputs` is an explicit directory containing `node` and
`headers/`. It freezes only the relevant source graph, builds in a read-only
compiler container with one fresh output bind, then runs the product owner in a
separate writable disposable Linux overlay. The runtime has no network,
privileges, added capabilities, host data, Docker socket, shared PID namespace
or writable host bind. Its `/fixture` bind is read-only. A writable root overlay
is intentional so fixed files persist across session close within that owned
container. The launcher validates actual container isolation before start and
records exact container IDs before cleanup through the shared allocation
journal. The source snapshot and build output remain as evidence.

```sh
node scripts/platform-runtime/fleet-store-owner-fixture.ts run \
  /absolute/input.json /absolute/new-evidence-directory
node scripts/platform-runtime/fleet-store-owner-fixture.ts recover \
  /absolute/existing-evidence-directory
```

Input fields are `dockerPath`, `dockerEndpoint`, `compilerImage`, `runtimeImage`,
`architecture` and `compilerInputs`. Images must use full `sha256:` IDs and paths
must be canonical. Recovery only reconciles the exact allocator-owned resources
from that evidence directory; it does not execute new scenarios.

The November 23, 2026 frozen arm64 run under Node 24.19.0 passed six scenarios
(seven Node tests including the parent): missing layout creates no files;
another real child cannot acquire the held lock; an unchanged empty committed
store reopens; two tenant retentions publish complete graphs and preserve their
reservations; stale comparisons poison admission; unresolved prepared data
survives close and refuses ordinary reentry; namespace replacement and selected
file symlinks refuse. Compile and runtime containers were removed with exact-ID
absence receipts. Evidence is retained in
`.superpowers/sdd/2026-11-23-momo-fleet-production-store/linux-run-1/`.

The [source and execution manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-production-store/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-production-store/independent-review.md)
record the frozen source graph, binary, packaging checks and exact-resource
cleanup. The review found no blocking issue within this storage scope.

A separate isolated packaging run verified explicit owner staging, npm copying,
wrong kind/architecture, duplicate manifest fields, writable artifact refusal,
closed packaged supplier and stale-slot removal. Its renderer was a synthetic
packaging placeholder, so it establishes no frontend qualification. The first
two packaging attempts omitted source dependencies from their isolated copies;
their failures are retained and were corrected only in the fixture copy list.
After independent review, the exact successful temporary packaging directory
was removed; its [identity and cleanup receipt](../../.superpowers/sdd/2026-11-23-momo-fleet-production-store/packaging-scratch-cleanup.json)
is retained alongside the source snapshots and execution evidence.

These retention checkpoints are synthetic. This verifies store publication,
locking and reopen behavior; it does not verify service stopping, OS account
management, access revocation or other lifecycle postconditions. No acquired
lock proves predecessor process termination. No directory synchronization proves
the original installation procedure, universal power-loss durability or complete
Fleet qualification. C2, payment P1, G5 and enterprise removal remain gated.

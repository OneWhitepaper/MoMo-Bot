# MoMo Fleet store observation

Status on 2026-11-22: scoped independent source reviews passed for the inspector, closed ingress, explicit native packaging and fixture sources. Portable classification/refusal coverage contains 91 unique passing assertions: 45 retained ingress assertions plus 32 store and 14 CLI assertions. A standalone noEmit typecheck passed for 16 project files with 247 frozen declaration inputs. The initial admitted Linux arm64 diagnostic passed missing-layout and missing-lock, then failed the empty-store case with `snapshot_changed`. Its three exact containers were removed. After the independently reviewed procfs correction, all31 selected Linux arm64 diagnostic cases passed. Wider primitive, writer and lifecycle qualification remain open. Existing accepted registry, journal, publication, history and bootstrap codec results remain separate.

Build evidence is retained at `/private/tmp/momo-fleet-native-build-2snqp6jb`. Cached Linux arm64 Node 26.12.1 headers and Debian GCC 12.2 produced the 78,920-byte N-API 8 addon with SHA256 `6c0cde81cedebe2ba2aede975be3f7e94f702bbae660fa42b52aedb2581410fe`. The actual server bundler staged that artifact from a frozen source copy. The first incomplete-copy build failed on missing imports; that failure remains recorded. A separate static review confirmed source/header/binary/package hashes and the saved exact-ID cleanup receipts for four build containers. This does not prove Node 24 execution, addon loading or full npm release assembly.

The original allocation HOLD has been repaired and independently reviewed. Fifteen portable assertions and a real-daemon delayed response/lost response/process-exit/removal-failure recovery exercise passed; its single created container was never started and was removed by exact identity. The original admission draft remains unchanged. A separate reviewed admission released the original 29 cases and produced the failure above at `/private/tmp/momo-fleet-readonly-evidence-16b33111-2fb0-45f2-9f9a-b2e01d3ebaff`. Linux `/proc/self/fd` size was independently observed changing with the open descriptor count, so it cannot use the store's stable size comparison. Revised native bytes require a fresh reviewed input record before another diagnostic run.

`inspectFleetStore()` takes no arguments. It returns only `unavailable/reason` or `observed/bootstrap/content`. `closed` describes the observed content; it grants no readiness, write permission, recovery permission, service action or durable installation. Parsing occurs after the native read interval and cannot establish quiescence against uncooperative writers. Missing fixed layout or existing lock refuses without creation.

The production store writer remains unavailable. Platform registration and connector receipt routes have separate, default-disabled qualification; they do not enable host lifecycle writes. C2/P1/G5 and enterprise removal remain gated. Production writer admission still requires retirement of existing and queued writers, durable parent/install admission, and proof of predecessor termination. An acquired flock does not prove process exit.

## Explicit artifact selection

The direct native builder accepts absolute `--compiler`, `--headers` and fresh `--output` paths plus `--architecture arm64|x64`. It uses existing local inputs only; no installation, lookup, download or node-gyp fallback is part of this path. Output is a sealed flat directory containing only `fleet-store.node` and `manifest.json`.

The manifest has exactly11 fields: `schemaVersion:1`, `kind:"momo.fleet-store.readonly"`, `platform:"linux"`, `architecture:"arm64"|"x64"`, `libc:"glibc"`, `napiVersion:8`, `sourceSha256`, `headerTreeSha256`, `compilerSha256`, `binarySha256`, and positive safe-integer `binaryBytes`. Digests are lowercase64hex. Packaging rejects duplicate/unknown fields, symlinks, multiple hardlinks, writable files, unknown assets, size/hash/target mismatch and noncanonical input paths. The packaging binary limit is64MiB.

After a separately frozen build has actually been released, staging uses an explicit pair of build-time flags:

```sh
node scripts/bundle-server.mjs --fleet-native-input /absolute/frozen-output --fleet-native-target linux-arm64-gnu
node scripts/build-npm-package.mjs
```

Use `linux-x64-gnu` only for a separately built and qualified x64 output. These commands are future verification instructions, not present execution authorization. Omitting the pair removes stale Fleet-native staging and delivers no target. Both bundling and npm assembly revalidate the copied artifact. Final slots are literal:

```text
dist-server/native/fleet-store/linux-arm64-gnu/fleet-store.node
dist-server/native/fleet-store/linux-arm64-gnu/manifest.json
```

The x64 slot has the analogous literal name. The ordinary package remains valid with no native slot and reports Fleet unavailable. Neither package assembly nor one architecture's evidence qualifies another architecture. Fixture fault libraries never belong in these slots.

## Isolated fixture source

`scripts/platform-runtime/fleet-store-readonly-fixture.ts` is a future Linux verification launcher. It accepts one externally reviewed admission JSON and its exact SHA256; it does not select a default image, pull an image, compile a library or install a package. The admission records `schemaVersion:1`, `executionReleased:true`, exact local `imageId`, `architecture`, absolute `dockerPath`, explicit Unix `dockerEndpoint`, fixed `nodePath:"/usr/local/bin/node"`, `packageDirectory`, `packageTreeSha256`, `nativeBinarySha256`, `faultLibrary`, `faultLibrarySha256`, `fixtureSourceSha256`, and a unique array of selected `scenarios`. Do not create a release by setting this boolean yourself; the recorded independent execution decision and all frozen inputs must already exist.

The selected image must expose actual Linux architecture, Config and RootFS metadata. A cached multi-platform index or empty image configuration is insufficient. The arm64 build above records compiler and header identities; Node24 compatibility, addon loading and primitive support remain unverified until actual separately admitted execution. Existing local image/header inventory does not qualify a runtime.

Future invocation, only after that decision:

```sh
node --experimental-strip-types scripts/platform-runtime/fleet-store-readonly-fixture.ts run --admission /absolute/frozen-admission.json --admission-sha256 EXACT_SHA256
```

The launcher allocates uniquely named and labelled containers, confirms their IDs/labels, and executes only those IDs. It uses no network, private PID/IPC namespaces, a read-only root and read-only staged package/script/fault library, drops all capabilities and enables no-new-privileges. Separate disposable tmpfs mounts contain synthetic `/etc/openmausbot`, `/var/lib/openmausbot`, HOME and temporary files. No Docker socket, host service, user home, real account or business data is mounted. Strict-atime mounts plus no-atime fixture snapshots avoid hiding read-side atime changes. The child requires PID1, root inside the container, the fixed script mount, an allocator UUID and the expected private read-only/tmpfs mount layout before preparing any data.

The actual staged `dist-server/fleet-store.js` loads the packaged addon. The launcher binds the entire package tree, target binary, fixture and fault library to their frozen hashes. Each scenario compares exact known object membership, type/mode/uid/gid/link count, inode, bytes, mtime/ctime and atime; deliberate drift is applied at a verified owned-descriptor barrier and becomes the new fixture baseline. No product root/backend, completeness assertion or production fault switch is introduced.

The separate `fleet-store-readonly-faults.c` is a fixture-only LD_PRELOAD library. A later separately released Linux compiler must produce the explicitly pinned `.so` outside the package. It wraps only the chosen libc read/pread/stat/readdir/close/flock boundaries and matches exact device/inode plus ordinal. It reports the reached boundary through inherited pipes; drift waits for an exact release byte. It never uses an unsafe generic variadic syscall wrapper. It does not intercept `SYS_openat2` and cannot establish absence of attempted writable syscalls, spawn or service calls. Source review and later syscall-level evidence must address that gap; unchanged snapshots alone do not prove no attempted mutation.

Current finite scenario source covers missing layout/lock, empty/prepared/committed bootstrap, unexpected prepared jobs, exact current/G mismatch, malformed data, unknown private entries/jobs, inert partial temps, symlink/hardlink/mode refusals, selected name/byte overflow, read/stat/enumeration/close errors, short reads/EINTR, injected busy-lock refusal, and descriptor-bound lock/ancestor/content drift. The first run stopped on empty; the corrected frozen build subsequently passed all29 original cases plus proc-fd-churn and ancestor-metadata-drift. Injected busy refusal is not evidence of actual competing processes holding the same lock.

The separate three-case run below covers real held-lock contention, FIFO and a non-directory ancestor, including refusal before selected libc data-open boundaries. Device cases and observed first/second independent scan boundaries remain open. Also prove that rebinding within the same procfs to another process's PID/fd path is refused before data-open; this future Linux case has not been implemented or executed. Also complete just-below/at/above every aggregate/per-file/name-byte/temp bound; actual unresolved/closed history graphs, filename/command identity conflicts and source freeze; unsupported primitive/no-atime cases; missing/wrong addon impact on ordinary startup; and syscall-level attempted-write/metadata/fsync/spawn/service absence. Preserve failed sources and logs as well as successful evidence. This fixture source is neither full coverage nor a qualified deployment tool.

Evidence goes to a fresh printed `momo-fleet-readonly-evidence-*` directory and contains admission, bounded command outputs, per-scenario records and exact known-ID removal receipts where verified. Containers are removed only after ID/owner-label checks, never through prune, broad kill or unrelated cleanup. Temp stores disappear with the exact owned container. Evidence is retained. Pending exact name/owner/fixture identities are persisted before create dispatch. A failed or interrupted create with uncertain daemon outcome remains `ambiguous/unresolved`, retains that exact identity, stops the run before further allocation and keeps cleanup/reconciliation and execution gates open. Empty lists cannot establish daemon completion, resource absence or cleanup success. Only confirmed creates with an already established exact ID enter finite ID/name/label-verified removal; their removal is not evidence that any separate ambiguous daemon operation has terminated. SIGINT/SIGTERM cancels the active command, waits for the idempotent owned-resource cleanup and exits nonzero. Subprocess failure uses bounded SIGTERM/SIGKILL escalation against its direct recorded child, then closes owned pipes at a finite terminal deadline; collected bounded output, boundary receipts and exit/reap state remain in failure evidence. No process group or unrelated resource is signalled. These source fixes passed scoped independent review. Late ambiguous daemon completion and exact-ID cleanup retry now have real-daemon evidence. The initial inspector failure is resolved by the new independently reviewed exact-input run; remaining Linux coverage is still open.

## Namespace limits to qualify

Every scan counts all non-dot names and at most1MiB aggregate UTF-8 name bytes. Repeated scans require independent directory cursors. Limits are4096 names in `/etc/openmausbot`,128 in `.fleet`,10000 in `jobs`; registry8MiB, bootstrap24MiB, job/temp8MiB+8192. Registry temps: at most128 and8MiB aggregate. Bootstrap temps:32MiB aggregate. `.fleet` regular files and all job files/temps each have64MiB aggregate bounds. UUID names are canonical lowercase. Host lock must be empty. Unknown private names and unsafe selected objects refuse.

Partial temps are inert, not graph vertices or recovery candidates. No temp is elected, parsed as an operation, repaired or removed. No creation headroom, storage-health, fsync, crash durability, durable lock installation, old-writer termination, fleet lifecycle or tenant isolation claim follows from read-only observation.

## Corrected procfs run

On2026-11-22 root independently reviewed the changed C++/fixture and recomputed
all frozen hashes, then ran31 scenarios with the new addon
`78282213e85f1ad985cc4348f2ef77ed1970ab5c8e0c71d1afc74cc6621aa35e`.
All31 passed; all31 witnessed container IDs have matching terminal absence
receipts. Evidence is
`/private/tmp/momo-fleet-readonly-evidence-574369fb-8541-49f5-a6c8-c99acde382a8`.
The empty-store regression passed. Descriptor counts20→24→20 left three
inspections valid; changing real store metadata, lock or content still refused
with snapshot_changed. Proc anchors bind mount/device/inode/mode/owner and
current self PID without treating volatile descriptor population as store data.
The original failed evidence remains retained. This is Node26 Linux arm64
read-only diagnostic qualification only; the open matrix above still applies.

## Separate held-lock and path-type run

On2026-11-22 root reviewed the frozen fixture and trace source, compiled the
trace library in an owned offline GCC container, and ran three selected cases
with the unchanged corrected addon and its own frozen package. Real competing
lock processes returned0/73/73/0 around the parent's held open-file description.
The FIFO registry had no writer; the other path case replaced the jobs ancestor
with a regular file. Each refusal reached the selected lock-inode trace and
made zero selected libc data-open attempts. Restoring each store produced a
positive committed/closed control with both registry and bootstrap data opens.
The synthetic store snapshots remained unchanged by inspection.

Evidence is
`/private/tmp/momo-fleet-readonly-evidence-f927e3f2-3aa0-428d-a7fa-933289064cd4`.
The trace library SHA256 is
`d03ec1783658339a12943e03dc6f990bfa72f898037013aa6a6094647b391f05`;
all three runtime containers and the separate build container have exact-ID
absence receipts. These three results do not extend the earlier31-case run to
one34-case candidate. Selected libc traces are not full syscall coverage, and
Node24 coverage beyond the six-case run below, durable writing, lifecycle,
retention, upgrade and restore remain open.

## Separate Node24 six-case run

After independent review of the unchanged package, addon, trace library,
launcher and allocator, six existing scenarios passed in the exact Linux arm64
glibc image `sha256:c133efe216ffb6e785ed9a8be55a29fcb86775e8008ae0a9f0ed6af4f175bb03`,
whose actual image configuration declares Node24.19.0. The cases were empty,
proc-fd-churn, committed, real-held-lock, fifo-current and ancestor-type.
The actual packaged inspector loaded the same corrected addon; flock exits
were0/73/73/0 and each traced refusal had zero selected data-open attempts,
followed by a successful restored control. No separate runtime version was
printed by the unchanged fixture.

Evidence is
`/private/tmp/momo-fleet-readonly-evidence-0c5ebd05-3216-4f0a-bb46-99475112ac9d`.
Root independently checked each container's actual mounts, namespaces,
limits, fixed arguments, labels and exit, then confirmed all six exact IDs
absent after their removed receipts. This is its own six-case image-bound run;
it does not qualify all31 earlier scenarios on Node24 or add writable-store,
lifecycle, upgrade or recovery authority.

## Fresh publication and committed empty-store reopening

On 2026-11-23 the fixture-only native writer passed eleven scenarios on Linux
arm64 with Node 24.19.0: initial publication, interruption at each of four
publication boundaries, committed-empty reopening, prepared-state refusal,
modified-registry refusal, unknown-job refusal, a competing reopen under the
held lock, and joining a predecessor after it released its lock. The compiler
and runtime used fixed local image digests with networking disabled. The store
and config were separate private tmpfs mounts; host app data was not mounted.

Reopening validates the complete empty-store layout and exact committed
bootstrap/registry bytes before any fsync. It retains the existing lock inode,
synchronizes the admitted files and containing directories, then rechecks their
identities, bytes and membership while holding that lock. Refused states
produced no traced fsync or readback event and preserved their files. A second
reopen was refused while the first held the lock. The predecessor scenario
proved that the lock could be acquired while the original process was still
alive; the fixture queued its reopen until the exact child close event.

Reproduce with the explicit Docker endpoint, fixed image digests and packaged
read-only inspector from the retained input record:

```sh
node --experimental-strip-types scripts/platform-runtime/fleet-store-fresh-fixture.ts run /absolute/path/inputs.json
```

The [input, per-case output and container receipts](../../.superpowers/sdd/2026-11-23-momo-fleet-store-reopen/linux-run/inputs.json)
and [root verification](../../.superpowers/sdd/2026-11-23-momo-fleet-store-reopen/verification.json)
record the source and binary hashes. All twelve exact container IDs, including
the compiler, were independently observed absent after the run. The fixture
source passed a focused noEmit typecheck and lint. The
[independent source and evidence review](../../.superpowers/sdd/2026-11-23-momo-fleet-store-reopen/independent-review.md)
found no blocking issue within this scope.

This qualifies that fixture's child lifetime and tmpfs process-interruption
behavior. It does not qualify production supervisor restart, legacy writer or
queued-work retirement, prepared-bootstrap recovery, persistent-media power
loss, ordinary jobs, workspace creation or production writer activation.

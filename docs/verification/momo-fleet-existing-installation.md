# Fleet existing installation admission

This recipe qualifies a same-boot service restart with the exact sealed
closure that created the installation. It only opens a restricted read-only
measurement of empty genesis or the first claimed provision at revision 2.
It does not recover provisioning, activate a workspace, acknowledge a seed or
publish a successful job receipt.

Use an isolated Linux arm64 systemd VM. Do not use the user's desktop,
installed service, account or data. The fixture recipe and command receipts
live in `.superpowers/sdd/2026-11-23-momo-fleet-existing-installation/`.

## Entry and preservation

The fixed root-owned 0400 `/etc/momo-fleet-bootstrap/reopen.json` selects the
separate existing-installation path. Its canonical JSON plus newline contains
exactly `schemaVersion: 1`, `installationId` and `previousParentSha256`.
Absence selects the original pristine path; malformed, stale or incomplete
metadata refuses admission.

All reopen, installation, parent and rebind parsers compare the serialized
bytes to the original bytes. A UTF-8 BOM, alternate key order or whitespace
cannot pass as the same encoding. The original install-journal bytes must
equal the one committed encoding derived from the validated installation
bytes; those captured bytes are carried through the metadata precondition.

The initial fresh parent is version 1. Every rebound parent is version 2 and
contains `previousParentSha256`. Its matching committed rebind is mandatory
on subsequent admission. Missing history for that successor refuses instead
of becoming another first restart. Mixed versions and missing marker fields
are rejected. This changes the internal parent record, without providing a
source migration for older sealed closures.

The native helper acquires the existing installation flock before the
original native host owner opens `host.lock`. The actual previous parent and
helper PID/start identities must be gone. The new systemd cgroup must contain
only the new fixed parent and helper, with no child cgroups. Actual manager,
boot, installation ancestry, masks, service and source/native/Node pins remain
mandatory. A new InvocationID and a same-boot, committed parent rebind are
required.

Only parent/rebind admission metadata is published. Registry, bootstrap,
source publication, immutable installation and original install journal stay
unchanged. The pending source must have exactly the canonical bytes produced
by the existing publication serializer. The shared pending-source validator
reconstructs the journal from its command: zero checkpoints, started-only and
started/confirmed require running/null; started/unknown requires
recovering/effect_unknown. Other canonical operator-blocked states refuse.
Staged files, fixture data sentinel
and site configuration are compared by SHA, ownership and mode. A site
configuration containing 503 is a file-preservation observation; the fixture
does not start Caddy or prove an HTTP 503 response.

The parent closes its native host owner for handoff while the helper retains
installation exclusion. The real worker independently acquires that original
native owner, checks actual authority and compares its held snapshot with the
committed rebind measurement before IPC ready. An external nonblocking flock
probe proves that the worker holds the host lock. This is a measured handoff,
not continuous ownership of the same host-lock descriptor. The refusal claim
covers a competing holder present when the worker acquires, or a snapshot
whose measured bytes changed. A transient holder that releases unchanged
bytes before acquisition cannot be detected by these checks.

## Actual flow

1. Freeze the complete product graph, dependencies and separate platform
   fixture source with read-before/read-after SHA equality. Build the native
   helper and launcher through `scripts/build-fleet-systemd-native.mjs` in an
   exact-ID isolated compiler container, and retain its actual manifest.
2. Boot the dedicated VM without host mounts, agent forwarding, proxy
   propagation or public port forwards. Install the final closure before the
   first provision. Start the actual fixed systemd service and real worker;
   measure the idle native lock as busy.
3. Use the real isolated PostgreSQL platform handlers over fixture HTTPS to
   claim and deliver an unacknowledged seed. Hold `/etc/.pwd.lock` so the real
   account command blocks during private asset preparation. Kill the exact
   owned monitor and retain proof that the old worker, helper and account
   command have exited. The source remains `started,unknown` and recovering,
   with revision 2, its original reservation and no home.
4. Exercise actual busy locks, unsafe lock binding, changed boot/closure/
   immutable metadata, changed source/current/bootstrap, incomplete rebind,
   foreign Fleet process, recursive cgroup survivor and relevant live unit or
   queued job. A refusal must produce no worker-ready event and preserve the
   supplied protected bytes/admission metadata. Restore only fixture-owned
   negative inputs. Export source bytes before/after the deliberate mutation.
5. Create the explicit request, start the same fixed service in the same boot
   and observe a new parent/helper/InvocationID. Ready must follow real worker
   authority and pending measurement. Compare every protected file and mask;
   verify the busy host lock externally. Stop and join the worker/helper and
   verify the host lock is free. A stale request and prepared rebind must
   refuse another admission.
   The review-fix fixture additionally traps the actual parent's successful
   `flock(LOCK_UN)` return on its host-lock descriptor using external Linux ptrace.
   Before the fixed worker is spawned, it either holds a competing flock or
   replaces the source with another valid canonical pending snapshot or a
   canonical operator-blocked snapshot. After resuming the unmodified
   parent/worker, none of these attempts may report ready.
   The fixture does not add a product test hook or inject an owner/session.
6. Compare the installed sealed inventory to the deployed archive. Retain
   full command stdout/stderr/exit from initial allocation through cleanup.
   Remove only exact owner-verified compiler/PostgreSQL containers, tunnel,
   VM and private fixture root, then prove their absence.

## Limits

Reboot admission, source/installation migration and interrupted-rebind repair
remain unavailable. Read-only admission does not give a recovery executor a
write capability. Actual recovery requires its own authorized platform
observation, recover lease, source binding and one continuously held worker
native session through OS reconciliation. Ordinary fresh admission, worker
adoption and supervisor behavior retain their separate guards.

On orderly shutdown, installation exclusion lasts through worker join and
helper Q. Monitor failure can release that lock before join; a new admission
must prove quiescence again and reacquire both locks. Do not infer fault-path
lock coverage from the orderly-shutdown result.

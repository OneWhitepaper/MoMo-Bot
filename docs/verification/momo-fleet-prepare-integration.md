# Fleet systemd worker and cold preparation

This workflow connects the fixed systemd parent and product worker to the
real native store owner, platform claim/seed handlers and PostgreSQL over
HTTPS. The result is stopped private preparation: `unitAssets: "staged"`
and `activationAllowed: false`. The original actual workflow has been
independently checked. Its identified transport error was corrected and
passed a separate scoped review. This does not close provision, recovery or
full Fleet acceptance.

## Recorded workflow

The [frozen report](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/report.md)
and [candidate identity](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/candidate-identity.json)
bind successful `linux-run-4` and interrupted `linux-run-7` to the same
883 deployed path/content digests, Node 24.19.0, native binaries and Zod
inventory. Their archive creation metadata differs; their decoded files
match. The
[original independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/independent-review.md)
substantiates these stopped-preparation and interruption records for that
original deployed digest. Run 4's positive scenario passed individually;
the later negative harness assertion made its overall run nonzero. Run 7
supplies the corrected negative scenarios with identical product bytes.

The subsequent
[transport fix review](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration-fix1/independent-review.md)
closes the asynchronous response-construction defect. Real loopback HTTPS
and Node children verified 204/205/304/600 failures, subsequent synthetic
200 claim/seed responses and lifetime cancellation. Its 19 focused tests,
server typecheck and scoped lint passed on macOS arm64/Node 24.13.0. It did
not rerun PostgreSQL or systemd. That correction qualifies the changed
transport boundary; the original actual workflows keep their original
digest attribution. Final all-component qualification remains open.

The successful Ubuntu arm64/systemd 255 run:

1. Admitted an idle product worker on empty committed genesis.
2. Registered that measured host in an isolated PostgreSQL database and
   enqueued a real provision job.
3. Installed the fixed root-owned claim request and rotated the worker
   under the same parent, joining its predecessor before reopening.
4. Claimed and delivered the seed through real platform handlers over
   authenticated HTTPS. One internally opened native session remained
   held through reservation and private preparation.
5. Created the reserved locked, nologin UID/GID 50000, its 0700 home and
   private 0600 runtime/health configuration. The tenant could read its
   own credentials; another numeric UID and the tenant reading the root
   probe credential were denied.
6. Staged root-only unit/release files at mode 0400. The template stayed
   masked, the tenant instance inactive, and the Caddy site file contained
   the provisioning 503 configuration. No runtime or public Caddy response
   was exercised.

The local journal contained `started,confirmed`, while the registry and
platform workspace remained `provisioning`. The seed remained encrypted,
pending and unacknowledged; no terminal event or receipt was published.
Platform job `running` denotes the lease, not a running workspace.

The interruption run held the real password database lock, observed the
blocked `groupadd`, then killed the installation monitor. The parent
sealed, the account child and worker closed and joined, and the native
host lock was released. The reserved resources and root preparation
directory remained with `started,unknown`/`recovering`; no prepared result
was emitted. A separate legacy-instance mask caused idle admission to
retire without a job.

## Reproduction and evidence

Use the repository isolation rules. The retained
[task brief](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/task-brief.md)
and `boot-fixture.py`, `compile.py`, `run.py`, `guest.py`, `platform.ts`
and `cleanup.py` in that directory define the actual workflow. Allocate a
new fixture identity and evidence directory; the recorded VM/profile has
been removed. The fixture requires the explicitly pinned Linux image,
compiler image, Node binary and stopped-only release archive recorded in
the manifests. That old runtime release lacks the newer diagnostic
health responder and cannot qualify activation.

The exact original argv, stdout, stderr and exit values are retained in
`linux-run-7/raw-host-commands.jsonl`, each run's
`raw-platform-processes.jsonl` and `guest-commands.jsonl`. The successful
action/result is `linux-run-4/prepare-prepared-stdout.txt`; interruption
and legacy namespace checks are in `linux-run-7`. Earlier unsuccessful
attempts remain labeled separately in the report.

Focused source checks are reproducible with:

```sh
pnpm exec vitest run server/fleet-provision-request.test.ts \
  server/fleet-provision-executor.test.ts server/fleet-provision-assets.test.ts \
  server/fleet-provision-platform.test.ts \
  server/fleet-systemd/worker-session.test.ts \
  server/fleet-systemd/installation.test.ts
pnpm exec tsc -p tsconfig.server.json --pretty false
```

The frozen check results, source closure and cleanup are linked from the
[review package](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/review-package.json).
The original seven PostgreSQL containers, compiler container, VM, owned
profile and all recorded loopback listeners were individually checked
absent in
[resource-cleanup.json](../../.superpowers/sdd/2026-11-23-momo-fleet-prepare-integration/resource-cleanup.json).

## Remaining lifecycle boundary

Pending state still refuses ordinary successor admission. Its local
revision 2 and platform revision 1 require an explicit nonterminal,
source-bound observation before a recovery claim. Recover seed delivery,
partial account/file continuation and existing-installation admission are
separate remaining work. This workflow does not install an active tenant
unit, acknowledge a seed, prove hosted readiness, change a workspace to
running, or replace final-candidate acceptance.

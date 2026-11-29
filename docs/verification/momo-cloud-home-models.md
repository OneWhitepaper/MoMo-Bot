# MoMo Cloud home and team model acceptance

This fixture joins the built Nuxt console, real account platform and disposable
PostgreSQL, personal and team Cloud runtimes, and the pinned native New API
management extension. Provider responses, users, mail and funds are synthetic.
No production account, supplier, payment service or user desktop is contacted.
Use it after the narrower [Cloud backend](momo-cloud-home.md) and
[runtime platform](momo-runtime-platform.md) checks.

## Start an isolated fixture

Use Node 24 with its TypeScript stripping support, Docker for the disposable
PostgreSQL fixture, OpenSSL and the native management binary accepted in
[the gateway recipe](momo-gateway-management.md). The launcher checks that
binary's SHA-256 before starting any service. An absent, substituted or symlinked
binary and an existing or symlinked evidence destination are errors.

```sh
node --experimental-strip-types scripts/platform-runtime/cloud-home-fixture.ts \
  --gateway-binary /absolute/path/to/accepted-new-api-fixture \
  --evidence-dir /absolute/new/cloud-evidence
```

The printed manifest names only owned loopback listeners, generated HTTPS names,
public fixture metadata and private paths. Its control listener has an
owner-specific identity route. The fixture does not load `.env`, a user's
engine logins or an existing database. Each runtime receives its machine and
signing secrets over the actual inherited secrets pipe, never command arguments
or the startup environment. Ctrl-C stops its exact children and removes its
private home. The inactive manifest and `cleanup.json` remain as evidence.

Do not use a live Cloud URL or a copied pairing code with this recipe. The
fixture creates fresh account-scoped grants, and its browser script accepts only
an active manifest whose control identity still matches.

## Full qualification

`--qualify` requires an explicitly selected disposable Linux VM profile through
`MOMO_CLOUD_LINUX_PROFILE`. Missing Linux/browser/native evidence is a failure,
not a skipped successful run. The profile contains paths and ownership metadata:

```json
{
  "version": 1,
  "vmRoot": "/absolute/path/to/owned-lima-root",
  "owner": "fixture-owner-uuid",
  "instance": "momo-fleet-preflight",
  "packageDirectory": "/absolute/path/to/frozen/npm-package",
  "inventoryPath": "/absolute/path/to/npm-inventory.json",
  "playwrightDirectory": "/tmp/momo-h5-browser"
}
```

The VM must contain the matching `/var/lib/momo-fixture-owner.json`, a pinned SSH
host key, Node 24, Bubblewrap, socat, certutil and Playwright Chromium with its
system dependencies. Its existing browser installation is fixture-owned.
The package is checked file by file against the inspected inventory before
copying. The temporary release is installed under `/opt/momo-h5-<owner>` because
the production sandbox deliberately covers `/tmp` with a private filesystem.
Every child receives its own HOME, XDG directories, data root and fake CLI PATH.
The login HOME lives inside the excluded `providers/fixture-home` subtree so
the real backup route can enforce its normal authentication-storage exclusion.

The Ubuntu 24.04 arm64 validation environment requires a dedicated AppArmor
profile granting `userns` to `/usr/bin/bwrap`. It does not disable global
AppArmor, modify the user's host policy or share the host home. An environment
without a working production Bubblewrap boundary cannot qualify H-Delivery.

```sh
MOMO_CLOUD_LINUX_PROFILE=/absolute/path/to/owned-linux-profile.json \
node --experimental-strip-types scripts/platform-runtime/cloud-home-fixture.ts \
  --gateway-binary /absolute/path/to/accepted-new-api-fixture \
  --evidence-dir /absolute/new/cloud-qualification --qualify
```

Only the fixture's TLS edge and identity control port are forwarded into the
owned VM. The generated CA is trusted in the temporary browser HOME's NSS store;
Node children receive their own `NODE_EXTRA_CA_CERTS`. Browser and server TLS
verification stay enabled. No host keychain changes, insecure browser switches
or blanket certificate exemptions are used.

Packaged runtime and normal egress gate execute together in an owned Linux
network namespace. A second owned namespace contains only the synthetic TLS
peer. Their veth has reciprocal `/32` routes, no default route, forwarding or
uplink. The peer has a public-address-class test address that is absent from the
runtime's own interfaces. Fixed Unix bridges under `/run/momo-h5-<owner>` connect
that peer to the existing TLS forward and the host control port to the runtime.
The production sandbox hides those socket paths. No production egress rule,
proxy setting or TLS identity is relaxed. Namespace, process, interface, route,
rule and socket identities are recorded before cleanup. Incomplete preparation
or a changed identity retains the journal and fails qualification.

Privileged network and proof helpers live under
`/var/lib/momo-h5-control/<owner>`, separately from the unprivileged package.
A fixed Python bootstrap verifies the VM marker and writes root-owned helpers,
CA and config. Every execution verifies ancestors, ownership, modes, link counts
and SHA-256 before Node evaluates a helper. Its journal stays in the same
root-only tree. An incomplete bootstrap or cleanup retains that exact path for
operator inspection and cannot produce a successful removal receipt.

Before networking starts, the proof helper binds both reverse listeners to the
specific SSH anchor's ancestry and verifies the owner-specific TLS identity
through the physical loopback edge with the fixture CA. Each model stream is
held open while the helper records runtime, ordinary gate, peer, fixed Unix
bridge and SSH socket metadata. It inspects no payload or authorization header.
The real nested sandbox records its loopback-only interfaces and routes. The
launcher checks the unchanged egress classifier against its actual resolver and
own-address observations. Both roles require all three model conversations,
actual replies and wallet deltas, plus post-turn topology verification.

Set `MOMO_CLOUD_DIAGNOSTIC_DELIVERY=1` for the bounded Linux/browser/backup
diagnostic. It skips the already separate core matrix and always leaves full
`complete` false. A diagnostic result never substitutes for a fresh full run.
After final qualification, stop the exact owned VM with its pinned Lima runtime
and record its stopped state; fixture resource cleanup alone is insufficient.

The browser script uses the real OTP login page, protected Cloud listing,
same-tab `/pair#code=…` handoff, explicit browser confirmation, and actual runtime
session. It records personal-owner and team-member scopes, light desktop and
dark phone layouts, fragment removal, absent referrer, and secret-free public
HTML/storage. Code values, cookies and auth headers are not evidence.

The account service asks a runtime for a 55-second pairing grant while retaining
the 60-second response ceiling. This leaves less than five seconds for positive
runtime clock skew; expired, oversized, mismatched and incorrectly signed replies
remain refused. Operators must keep platform and runtime clocks synchronized.

## Evidence and interpretation

Required evidence includes the manifest, sanitized request observations, native
protocol and wallet deltas, CLI and browser results, revocation timings, worker
recovery, packaged Linux observations and cleanup. Completed and canceled native
requests have separate measured settlement records. Bridge metadata does not
charge a second wallet. Tests compare the untouched wallet and usage rows.

The complete matrix covers personal ownership; organization-only member billing;
remove, demote and remove/re-add fencing; replay and purpose/origin/machine
isolation; three native protocol streams/tools/cache/cancel/failover; generation
rotation and confirmed native revocation; real lease expiry and offline restart;
local standalone use during platform outage; real create/delivery/ACK recovery;
and secret boundaries in Linux tools, renderer, logs and decrypted backups.

The checked source and package hashes, executed commands and observed matrix
results belong in the task's frozen report. An intermediate run or a single
relay cannot establish the whole matrix. Multi-replica confirmed-revocation
convergence requires the separate native multi-node profile. It must be named
explicitly before making that production claim.

## 2026-11-23 local qualification

The [single full run](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/protocol-results.json) returned `complete=true`
with all seven cells passed and no diagnostic flag. The [frozen inputs](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/inputs.json)
identify the Linux npm tree `5ddd7115…`, New API binary `42a08219…`, source snapshot,
web assets and built Nuxt console. Reproduce with the full qualification command
above from the pinned source, with a new evidence directory and an owned VM.

On Ubuntu arm64, the personal owner and team member completed browser login and
runtime pairing in the built console. The owner's API session started six
packaged conversations across the Home and Team runtimes. OpenRouter, OpenAI
and Anthropic each returned a real fixture reply in both runtimes with one
native request and a debit of 49, 49 and 69 test quota units, respectively.
The other wallet stayed unchanged; a separate test exercised the team member's
wallet. Private decryption confirmed the three requested task IDs and the
matching user and model messages in each runtime's encrypted backup. The tool
credential boundary and Linux transport checks passed.

The same run observed existing member access revoked, recovery of seven key
provisioning faults and two worker process exits, a 51.779-second lease expiry,
standalone use during the outage, and a machine rotation with one replacement
active native key. The earlier mixed worker failure is retained separately. The
fixture now supplies the platform listener's one worker scheduler and pauses it
before running the process-death cases. This leaves the default platform
scheduler unchanged when no scheduler is supplied.

See [wallet and cleanup receipts](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/verified-evidence.json) and
[the stopped VM](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/vm-after-stop.json). This is a Cloud home acceptance
result on a synthetic native provider and a source-run platform. It does not
qualify production provider channels, a built platform image, multi-node
revocation, separately hosted workspaces, or removal of `enterprise/`.

## Deployment and rollback

Deploy reviewed platform/gateway code and additive migrations first. Install the
Cloud release and root-owned secret store behind its trusted edge. Register the
immutable personal owner or organization, check pairing and live membership,
activate the correct existing wallet, assign the catalog, and qualify each
machine before exposing its console entry.

To withdraw model service, clear its assignment and confirm native key
revocation. Revoke the machine when removing the binding. Keep its identifiers,
workspace data, settled wallet/payment history and durable cleanup jobs. Do not
roll back additive migrations, restore superseded secrets or rebind a personal
volume to another account.

This recipe does not establish commerce acceptance, private Cloud migration,
all runtime modes, production rollout or permission to remove `enterprise/`.

`MOMO_CLOUD_DIAGNOSTIC_CORE=1` can diagnose the source/native fault matrix while
the Linux fixture is being prepared. It deliberately returns nonzero and records
missing Linux/browser cells; it can never qualify the complete matrix. The
account platform runs from source in this fixture. A successful run does not
by itself qualify a separately built platform container image.

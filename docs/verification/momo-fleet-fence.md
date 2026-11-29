# MoMo Fleet numeric tenant fence

`server/fleet-fence.ts` builds an `inet openmausbot` nftables table from strict
v2 registry bytes and a trusted numeric Caddy UID. The privileged host must
resolve that UID; tenants and platform requests cannot choose it. Every
non-purged reservation keeps its API and webhook ports fenced, including
provisioning, error, suspended and retained entries before account creation.
Only root, the recorded tenant UID and Caddy may connect over loopback.
Tombstones emit no active rules; UID or port reuse across active and purged
reservations is refused. Numeric rules do not depend on later username lookup.

```sh
pnpm exec vitest run server/fleet-fence.test.ts server/fleet-registry.test.ts
```

The November 23, 2026 [workflow manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-numeric-isolation/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-fleet-numeric-isolation/independent-review.md)
record a disposable Ubuntu 24.04.5 arm64 VM with systemd 255, nftables 1.0.9
and two actual workspaces from the fixed archive `8b71ba8e…`. They shared the
loopback network namespace. Each numeric UID reached its own API and webhook
and received immediate TCP refusal on its sibling's pair. Root and the
synthetic Caddy UID reached both. The `inet` rules also rejected cross-tenant
IPv6 probes against separate real listeners on the same reserved ports.

Direct and systemd-scoped probes verified private sibling data, root-owned
environment and synthetic Fleet-private files were unreadable/unwritable, own
home remained usable, and sibling process signaling was denied. After stopping
alpha and marking it retained, its data and fences remained, beta's process
and invocation stayed unchanged, and replacing the old username with a new
UID did not grant access to its former ports. The reviewer matched original
VM events and rules, ran 32 fence tests plus 12 boundary checks, and confirmed
all four owned VM roots removed and their exact SSH ports closed.

This is a standalone rule generator and tenant-boundary qualification. It is
not connected to the production CLI or store supplier. The Caddy checks used
actual processes under its numeric UID, not an external reverse proxy or TLS.
IPv6 probes used independent TCP listeners rather than the archived app.
The filesystem probes used synthetic private files. Creation, purge, reboot,
restore and complete E2/P5/A06 remain separate acceptance requirements.

## Held worker first-provision recovery

On November 23, 2026, candidate 4 completed the connected first-provision,
same-boot fence recovery workflow in two fresh isolated Ubuntu arm64 VMs.
The [independent final review](../../.superpowers/sdd/2026-11-23-momo-fleet-held-startup-fence-review/final-actual4.md)
approved source/specification, quality and both actual branches. Its SHA-256
is `69f8a62beef85041ede84033f7e49e06c684971a5641949389876d00b1f81d2f`.
The candidate manifest is
`6582bb0b9a6a5b724b5a8d0316facadb4f14381ca58aad94bf32348a6476ccba`;
the deployed product archive is
`ca5b5157fa41e2ebe07712b6708f8d31bd682813a626060198b38c027b04cd84`.

The genuine product writer first persisted the source and was interrupted
during account work. After natural lease expiry, the authenticated platform
observation and operator recovery request produced the linked child. Its
held worker staged the private assets, applied the numeric fence, and
completed its own JSON and text kernel readbacks. The fixture interrupted
that exact worker at child checkpoint 3 while it still held the native lock,
then joined the entire predecessor before reopening.

In the positive branch, the successor issued only three nft listing commands,
adopted identical table handles and appended one confirmation with 73.577
seconds remaining on the original seed. Following worker drain, controlled
listeners on both reserved ports and both loopback address families accepted
root, the Caddy UID and the tenant UID; the unrelated UID was refused.
In the separate negative branch, the observer removed only the matched
fixture-owned table after predecessor join and lock reacquisition. The
successor listed tables once without repairing the missing policy, persisted
checkpoint 4 as `unknown` while its exact lock owner remained live, and
refused with 75.300 seconds left on the original seed. A subsequent authentic
admission refused before starting a worker.

Both branches retained unchanged source/context and reservation bytes, the
recovery marker, one provisioning workspace and zero tombstones. PostgreSQL
recorded two unacknowledged seeds and zero terminal events. The tenant unit
remained masked and inactive with PID 0. The unrelated nft table stayed
unchanged. Each exact VM, database container, allocation directory, platform
process and listener was cleaned; positive cleanup preceded negative
allocation.

The [frozen handoff](../../.superpowers/sdd/2026-11-23-momo-fleet-held-startup-fence-actual/candidate-4/HANDOFF.md)
contains the isolated execution contract. The [275-file evidence index](../../.superpowers/sdd/2026-11-23-momo-fleet-held-startup-fence-actual/actual4-review-package.json)
binds raw process, lock, kernel, journal, platform, database and cleanup
records. Saved evidence can be checked with the frozen `verify-branch.py`
against the corresponding `actual-4-positive` or `actual-4-negative` directory
and `candidate-4`; this does not allocate or rerun the workflow. Actual
reproduction requires newly owned disposable resources and all frozen
intake and execution-release conditions. Candidate 2's early mount-guard
failure remains separate failure evidence.

This qualification covers first provision only, within the same boot.
Distinct retained workspaces, multiple-workspace operation, keepData,
incremental fence updates, reboot, runtime start, seed ACK, ingress and
activation remain open. It does not extend the earlier standalone numeric
isolation qualification or qualify a later product candidate automatically.

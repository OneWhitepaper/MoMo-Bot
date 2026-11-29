# Fleet registration, claims and receipts

The platform registration and machine routes are available only with the
default-disabled Fleet dispatch option enabled. The production root journal
writer and lifecycle executor remain unavailable. The connector fixture supplies
its own journal over a private Unix socket and never runs a workspace effect.

## Reproduce

Use Node 24 and the isolated PostgreSQL fixture configured by
`apps/platform/test/fixture.ts`. The fixture creates its own users, database,
HTTPS certificate, private connector directory and Unix socket.

```sh
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-job-registration-http.test.ts \
  apps/platform/test/fleet-dispatch-http.test.ts \
  apps/platform/test/fleet-connector-http.test.ts
```

The connector scenario deliberately drops a claim response after its database
commit. It reconstructs the connector from the saved checkpoint and retries the
same claim. A second injected disconnect drops the final receipt response after
its commit; reconstruction retries that exact receipt before requesting another
job. The private journal accepts the operation once. The platform retains two
progress receipts and one success receipt; their distinct IDs and command
digests are checked by the receiving transaction.

The retained [November 23 connector evidence](evidence/momo-release-2026-11-23/fleet-connector-replay.jsonl)
records one submission and both lost committed responses. The final job is
`recovering` with phase `host_confirmed`, the workspace is still `running`, and
the following task is still `queued`. This is intentional: a reported host
success does not confirm the runtime, tenant authorization or platform lifecycle
transition. The same report records the exact isolated database container's
removal and platform listener closure.

## Tenant progress

`GET /api/platform/v1/workspaces/:id/operation` uses the current account's
workspace permission. It returns the active operation first, otherwise the
oldest queued registration for that workspace, otherwise its newest
registration. It does not report a position in the whole host's queue. A
`scope: "batch"` response describes the batch's status and update time; it
omits the host, sibling workspace IDs, current target, phase and error code.

```sh
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-job-http.test.ts
```

The isolated HTTP regression exercises both organizations, workspace and
organization member removal, active versus queued precedence, newer cancelled
jobs versus older pending work, and updates from another target in the same
batch. Reads leave Fleet state unchanged. The older implementation returned
the newest queued registration and could hide pending work behind a newer
terminal registration; the retained red case reproduces that ordering defect.
The [source-bound result and cleanup receipts](../../.superpowers/sdd/2026-11-23-momo-fleet-workspace-progress/verification.json)
cover the platform HTTP projection. The separate
[console registration and tenant-progress run](momo-operator-console.md#fleet-登记原请求恢复和租户进度)
qualifies its private Nuxt candidate, including exact retry after host revocation,
workspace/organization response isolation and batch-only progress. Its active
and terminal records are seeded fixture data, not completed host effects.

## Restriction before an execution grant

For an eligible `suspend`, `retain` or `purge` registration, the final claim
transaction now calls the existing C1 revocation service before issuing a
host execution grant. Suspend preserves members and software entitlements;
retain and purge retire them through the C1 `deleted` reason. Old runtime
bindings, stored handoff authority and model bearers are cut off, and native
credential revocation is queued. The workspace's measured lifecycle does not
advance from this database operation. It has not yet proved a stopped service
or removed files.

```sh
node --experimental-strip-types --test --test-concurrency=1 \
  apps/platform/test/fleet-runtime-restriction.test.ts \
  apps/platform/test/fleet-dispatch.test.ts \
  apps/platform/test/fleet-dispatch-http.test.ts
```

The November 23 [source-bound run](../../.superpowers/sdd/2026-11-23-momo-fleet-runtime-restriction/verification.json)
and [independent fix review](../../.superpowers/sdd/2026-11-23-momo-fleet-runtime-restriction/independent-review.md)
cover the actual isolated HTTP and PostgreSQL flow. Exact concurrent claim
replay does not repeat revocation; another workspace remains unchanged. An
injected audit failure leaves authority and the queued job unchanged, and
the same pending claim succeeds after repair. A delay across reservation
expiry rolls back revocation, audit, snapshot, outbox and execution changes
before rejecting the claim. Binding and retained-entitlement barriers prove
the host remains available while the claim waits for tenant authority locks.
The final atomic claim update checks its deadline after all revocation work.
All 27 related test nodes, platform typecheck and scoped lint passed; the five
final-run containers and three HTTP listeners were independently confirmed
absent or closed.

The handoff and model records are synthetic stored authorities. This does not
qualify C2, execution of the remote gateway revocation worker, actual Linux
stop/retention/purge, secret seed installation, activation or finalization.
The production dispatch option remains disabled by default.

Actual root-journal admission, trusted writer supervision, seed delivery,
platform finalization, workspace lifecycle effects and Linux tenant isolation
need their own implementation and acceptance. Resume registration currently
records a request; it does not qualify a new seed or a resumed workspace.

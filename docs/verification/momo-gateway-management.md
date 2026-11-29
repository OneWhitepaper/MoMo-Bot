# MoMo gateway management and console

This recipe uses the independently built New API management extension. The
unmodified official release used by `momo-model-gateway.md` does not expose these
management routes. Keep the gateway source in its separate checkout and build
the tested revision there; this repository contains only its client and fixture.

## Isolated gateway helper

Requirements: Node 24, `lsof`, and a local executable built from the management
extension. Pass the executable explicitly. No production environment file,
existing database, channel credential or payment configuration is loaded.

```sh
MOMO_VERIFY_GATEWAY_BINARY=/absolute/path/to/new-api-fixture \
  node --test scripts/platform-gateway/management-fixture.node-test.mjs
```

`createManagementGatewayFixture` starts that executable with an allowlisted
environment, a new SQLite database and temporary home. Before any setup write,
it verifies the exact child's two loopback listeners and checks that the native
setup API reports an unused database. Only then does it create a synthetic
administrator and channels directed at the fixture's loopback model server.

The returned service credential stays in memory. The `fundWallet` test hook
assigns synthetic quota through native administration; it is not a production
recharge implementation. Metadata records origins and child PID without secrets.
The helper's `close()` stops its child with bounded termination, removes its
temporary data and retains its log. Three lifecycle checks cover a real model
call with a native consumption record, external cancellation and failed startup.
The additional accounting check requires a fresh disposable Redis instance.

## Combined console fixture

Build the console, then start the existing launcher with the extension:

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts \
  --gateway-binary /absolute/path/to/new-api-fixture
```

This adds the real management adapter to the disposable PostgreSQL platform,
mail sink and production Nuxt console. The printed metadata includes the fake
relay origin and a randomly named loopback control URL. That fixture-only URL
can seed synthetic wallet quota, toggle native consume logging, or disconnect
the owned gateway for failure checks. It is absent without the gateway option and is never a deployed platform
endpoint. Do not publish fixture metadata or forward its ports.

Use fresh browser contexts and synthetic `example.test` accounts. Verify explicit
activation, personal/organization isolation, key creation and delivery, actual
model consumption, creator-only delivery, member permissions, confirmed versus
pending revocation, and an honest unavailable state after disconnection. Do not
save a screenshot while a key is visible. Key plaintext must not appear in URLs,
browser persistent storage, screenshots, metadata or logs.

Ctrl-C cleans only the owned fixture services and databases. Existing MoMo desktop
services and user workspaces are outside this recipe.

## Scope

The management extension passed its final review, including the bounded cache
read correction. The local acceptance records include the six fresh/upgrade
SQLite, MySQL and PostgreSQL cells, separate log storage, TLS, multi-process
revocation, native accounting and production console workflows. The corrected
cache-reader binary also passed 50 Go test packages, nine adapter/extension
checks and four helper/accounting checks. Native quota
units and `quota_per_unit` do not imply USD, CNY or known channel purchase cost.
This recipe does not validate real payments, runtime model bridging, hosted
workspace authorization, OIDC or Linux fleet isolation.

The accepted local binary has SHA-256
`42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203`.
This identifies a tested development artifact, not a published release.

## Accounting checks

Use the actual management binary with disposable PostgreSQL, a SQLite gateway
and the synthetic upstream to verify managed-key accounting:

```sh
MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY=/absolute/path/to/new-api-fixture \
  node --experimental-strip-types --test apps/platform/test/gateway-extension.test.ts
```

The SSE check disconnects a real model request after a text delta, observes the
upstream closing before a terminal frame, then matches the request ID and actual
partial debit to its mapped wallet. It checks that the other wallet's balance
and usage records did not change. This is separate from both launcher teardown
and the stock-binary qualification.

Disabling native consume logging does not stop wallet debits. The platform
reports usage as unavailable and refuses to export CSV while recording is off.
Re-enabling logging allows subsequent records to be read; New API cannot restore
rows skipped while logging was off. The console totals only the recorded rows
on the displayed page. Keep consume logging enabled on every relay writer if
continuous usage history is required.

For the native batch regression, provide a fresh disposable loopback Redis instance
and `sqlite3`, in addition to the normal fixture requirements. The test issues a
managed key, makes a real relay call, and compares the reported wallet and key
quota with their unflushed and subsequently converged database values:

```sh
MOMO_VERIFY_GATEWAY_BINARY=/absolute/path/to/new-api-fixture \
MOMO_VERIFY_MANAGEMENT_REDIS_PORT=<disposable-loopback-redis-port> \
  node --test scripts/platform-gateway/management-fixture.node-test.mjs
```

`quota_source` and `used_quota_source` identify what the gateway read. Native
cache values can include in-flight reservations. Persisted values are database
snapshots and can lag a relay writer even when batching is disabled on the
management node. The wallet used counter is always a persisted snapshot. Compare
settled consumption rows separately from these counters.

Management cache enrichment uses a single pipeline per key page with a shared
350 ms budget bounded by the caller's request. A slow, invalid or absent cache
returns the already-read SQL counters with `persisted` sources. The isolated
48-key regression returned in 203 ms with 200 ms of injected Redis latency,
fell back in 354 ms with a two-second delay, and closed cache I/O 7 ms after
client cancellation. These measurements establish the tested deadline behavior;
they are not production latency guarantees.

Do not reuse a cache across freshly initialized gateway databases: reused native
wallet IDs can encounter counters from the previous fixture. Allocate a new
Redis database or container with each fresh gateway database and clean up only
that fixture's resources.

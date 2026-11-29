# MoMo runtime capabilities

Run the capability, authentication, and product checks from the project directory:

```sh
pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/platform/runtime-config.test.ts server/platform/capabilities.test.ts \
  server/platform/runtime-features.e2e.test.ts server/platform/hosted-unavailable.e2e.test.ts \
  server/platform/launcher-public-origin.e2e.test.ts \
  server/managed-desktop.test.ts server/cloud-home.test.ts server/request-auth.test.ts
```

The capability tests cover all five runtime modes, normalized legacy and MoMo
aliases, conflicting or partial hosted identity, and mismatched or expired
platform snapshots. Desktop model readiness depends on the provider registry
finishing setup and ends when access is suspended or expires. Desktop model
access does not grant fleet or hosted sign-in permissions. An unavailable
placeholder provider does not count toward readiness.

The standalone HTTP fixture boots two isolated homes. Before sign-in both show
the default MoMo brand. Editing one home's `brand.json` updates `/api/brand`
and rendered HTML on the next request; invalid content falls back to the default
and the other home stays unchanged. `/api/capabilities` and config status show
what is supported and active. An authenticated client can read capabilities but
cannot change workspace budgets. The fixture sends real turns to a fake engine
for the [spend and price checks](spend-cap.md).

The hosted denial fixture launches separate children for equivalent complete
aliases and partial hosted identity. General HTTP health is 200; hosted
readiness and hosted sign-in paths return 503. Pairing and email sign-in return
403, and no redirect or session cookie offers another sign-in path. A synthetic
module in the fixture home records whether it was imported; the marker must be
absent at shutdown. Keep the printed HTTP results and server log paths. Each
child is stopped and its home removed by teardown.

The saved-routine fixture creates a one-shot routine in a standalone home,
then restarts the same home with hosted identity. The hosted engine count stays
at zero. The routine fails with a model setup refusal, and the fake provider
records no call or usage row. The same noncanonical HTTPS flag starts the local
server with a canonical origin but stops hosted and Cloud home launchers before
server initialization. The launcher fixture also checks that equivalent
standalone origins normalize, an explicit route overrides a consistent setting,
and conflicting legacy and MoMo origins stop startup before selecting a route.

The hosted checks establish denial before a platform adapter and bound
snapshot are available. Platform snapshot refresh, remote sessions, fleet
operations, and behavior after a hosted workspace loses a previously valid
snapshot require the later platform integration fixtures. In particular, those
fixtures must prove that an applied restrictive budget and the last valid brand
and prices survive a temporary outage or snapshot expiry.

## Independent hosted authentication

The [hosted workspace recipe](hosted-workspaces.md) qualifies the independent
PKCE adapter with an explicit stable `MOMO_WORKSPACE_ID`, separate from the
existing slug aliases. Slug-only configuration remains parse-compatible and
denies platform login without an outbound request; a lone ID still selects
hosted mode and disables pairing/email fallback.

```sh
pnpm exec vitest run server/platform/workspace-access.test.ts server/platform/runtime-config.test.ts
pnpm exec vitest run server/platform/hosted-access.e2e.test.ts server/hosted-access.test.ts server/sessions.test.ts server/request-auth.test.ts server/email-signin.test.ts
```

Separate platform and runtime Node processes exercise the real platform routes,
PostgreSQL membership and PKCE approval with synthetic accounts and TLS. The
runtime harness uses actual portal sessions and a ten second revalidation loop;
it records quiet SSE/WebSocket closure after runtime logout, platform outage,
demotion and membership removal, plus same-session recovery after outage.
Its explicit injected authority and synthetic binding do not establish
production snapshot or model readiness. The full server continues to supply
false authority until authenticated snapshots are connected. Its denial fixture
loads no enterprise implementation and preserves the existing service-loopback,
legacy-sign-in and Full Access boundaries. Keep process receipts and their
owned-container cleanup evidence with the test output.

## Organization desktop acceptance

Build and check the console before starting its fixture:

```sh
pnpm platform:check
pnpm platform:test
pnpm console:check
pnpm console:build
node --test electron/managed-desktop.node-test.mjs
pnpm exec vitest run server/managed-desktop.test.ts
MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY=/absolute/path/to/approved/native-fixture \
node --experimental-strip-types scripts/platform-runtime/fixture.ts --mode desktop
```

Keep the foreground launcher running. It verifies the accepted native gateway
binary supplied through `MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY`, creates an owned PostgreSQL database and synthetic wallets, and starts
the real platform and built Nuxt console in separate processes. Its printed
`fixture.json` contains only loopback addresses, nonsecret IDs and its evidence
folder. Native catalog tests skip only when the explicit binary is absent in a
default test run; `MOMO_VERIFY_NATIVE_REQUIRED=1` requires it and refuses a missing
or incorrect binary. The no-gateway catalog test always runs. The launcher always
requires the approved digest. It serves a private copy of the built console and
binds reusable browser proof to that served build and the platform/runtime
producer hashes. Changed or unbound inputs require a fresh fixture. From another terminal, use that exact absolute file:

```sh
OMB_VERIFY_PLAYWRIGHT=/absolute/path/to/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/path/to/installed/chromium \
node scripts/platform-runtime/desktop-flow.mjs /absolute/printed/fixture.json
```

Both browser variables select already installed tooling. The script creates a
fresh browser context for synthetic OTP sign-in and drives actual enrollment
approval, denial, expiry, session expiry, double click, organization selection
and the separate personal/organization device lists. It checks wide/narrow and
light/dark pages, DOM, browser storage and console errors. Repeated OTP requests
respect the existing server rate limit.

The Electron subprocess uses the existing managed client, encrypted store and
utility relay. The utility process applies connections through the real server
provider registry and `ManagedDesktopProviders`. Its three fake drivers use
only `companyInstanceConfigs` bridge URLs and scoped homes. They make real
Messages, Responses and Chat requests to the native gateway and synthetic
provider, including two tool round trips, long histories, cache usage, first
frames, cancellation, disconnection and native channel failover. Safe evidence
links native request IDs to actual usage and wallet changes and checks that the
platform adds no second debit. Personal/local fake providers stay usable during
a real platform process suspension and after company authority ends.

Synthetic AES encryption and OS safeStorage have separate receipts. The OS lane
uses another disposable Electron main process and the real asynchronous
safeStorage API. If OS encryption is unavailable, fails, or exceeds the bounded
fixture deadline, its lane remains unaccepted; the other lanes continue and the
command exits 2 after writing their evidence. Persisted stage milestones are
bound to the exact attempt and process; a subprocess deadline reports the last
observed stage or an unknown stage. A successful lane must independently observe
a null store read and ENOENT on its exact deleted grant file. The desktop
disconnect receipt requires both observations as well. An OS keychain prompt must not be
answered using a real password, and a mock keychain is not OS evidence.

`resources.json`, process/renderer receipts, browser screenshots, native usage
and `cleanup.json` are retained in the printed evidence folder. Ctrl-C the exact
launcher to close its listeners and children, verify/remove its owned database
container, preserve sanitized dependency evidence and delete only its private
home. Independently check those exact recorded IDs, PIDs and ports before
accepting cleanup.

This fixture qualifies the organization desktop slice only. Its disposable
renderer receives actual client state but does not open the user's daily app.
The independent C2 final review remains pending, and the production hosted
`available() => false` boundary is unchanged. Successful hosted snapshot/model
readiness belongs to C3. Cloud home model supply/A12, Linux fleet, workspace
People/Slack pages, OIDC, payments, migration and release remain unaccepted.

The desktop session catalog uses the issued model bearer to resolve current
membership, device, assignment and native credential readiness. It intersects
the assignment with the native account's available models, checks the exact
wallet binding, and repeats the authority and binding checks after catalog I/O.
Missing assignment, gateway or ready credential yields no configured company
provider. Native catalog failures return an ordinary service error. The focused
HTTP/PostgreSQL regression uses the pinned disposable native gateway and covers
pagination and authorization or wallet changes during a delayed catalog read:

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test test/desktop-session-models.test.ts
```

## Bound settings synchronization

A hosted runtime reads its operator-installed `MOMO_RUNTIME_BINDING_ID` and
`MOMO_RUNTIME_TOKEN_FILE` together with the workspace UUID, slug, public HTTPS
origin and platform HTTPS origin. The token file must be an owned ordinary
private file (0600 or 0400); it contains only the `momo_runtime_` credential and
an optional final newline. The platform issues snapshots only when
`MOMO_PLATFORM_RUNTIME_SNAPSHOTS=1` and its independent runtime encryption key
are configured. Public pairing, cookie credentials and model bearers cannot
use the machine routes.

The runtime polls the fixed snapshot path every ten seconds, limits each HTTP
exchange to five seconds, rejects redirects and bounds streamed JSON to 512
KiB. It checks all four binding fields, generation, issuance, expiry and the
settings schema. Model preparation, settings installation, a durable 0600
cache and the application receipt are serialized. The cache contains only
bound settings, non-secret content identity and versions; it does not restore
model or hosted authorization. A newer matching heartbeat is required after
restart. Expired model cleanup completes before the next policy is prepared.

Last applied brand, price estimates and restrictive budgets remain during an
outage, expiry or feature removal. An omitted cap retains an existing positive
cap; only an explicitly saved zero disables it. Runtime configuration writes
cannot override the platform budget or prices. Snapshot model changes replace
managed instances, stop affected turns and clear their resume cursors. All
shadow instances, missing models and expired snapshots remain unavailable.

The operator's `settings` command takes an absolute JSON file containing
`{ "expectedRevision": 0, "value": { "brand": null, "budgets": {}, "billing": {} } }`:

```sh
node --experimental-strip-types apps/platform/scripts/runtime-access.ts settings \
  --database-url-file /absolute/private/database-url \
  --workspace <workspace-uuid> --file /absolute/settings.json
```

The output confirms the saved desired revision. It does not assert that a
runtime has applied it. The console settings API separately reports the
current binding's last successful read and validated application receipt.

```sh
pnpm exec vitest run --disableConsoleIntercept server/platform/runtime-settings.e2e.test.ts server/platform/runtime-client.test.ts server/platform/runtime-settings.test.ts server/platform/hosted-runtime-models.test.ts
pnpm --filter @momo/platform exec node --experimental-strip-types --test test/runtime-snapshot-models.test.ts test/runtime-snapshot.test.ts test/runtime-snapshot-http.test.ts test/runtime-settings-cli.test.ts test/workspace-console-settings.test.ts
```

The complete-server fixture starts from a temporary local fake-engine home,
records real synthetic usage, then restarts that same owned home with a bound
HTTPS platform fixture. Explicit fixture-only loopback owner trust permits
exercising the budget and configuration APIs while production hosted login
remains unavailable. It observes budget 409 responses after authorization
expiry and restart, retained pricing, an explicit zero, an actual OpenAI
compatible reply, and closure of an in-flight model stream after assignment
removal. Each child and listener is stopped and its owned home removed. The
native-key fixture separately uses the pinned isolated management gateway and
its real credential worker, covering preparation, reassignment, expiry and
binding rotation. Neither fixture proves the still-disabled production C2
hosted authentication supplier or Linux fleet lifecycle.

The [isolated MoMo Cloud acceptance recipe](momo-cloud-home-models.md) documents the account
console handoff, machine/member revocation, native model delivery, Linux package
boundary and deployment/rollback order. Its complete qualification is required
before advertising an enrolled Cloud as ready.

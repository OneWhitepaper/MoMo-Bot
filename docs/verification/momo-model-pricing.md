# MoMo model price qualification

This recipe checks private wallet-scoped price explanations against native New
API settlement and the production Nuxt console. Use only disposable fixtures,
synthetic accounts and loopback upstreams. Do not load a production environment,
existing database, real channel credential or payment configuration.

## Inputs and isolation

Pricing is an explicit fixture mode. It requires the accepted pricing gateway
executable with SHA-256
`b239b56f13792c32b80863fe6b97f65fc89d5b0f4982ff6c90cc595e23dd9b07`.
The fixture hashes it before allocating its resources. A missing or different
binary must fail mandatory qualification rather than skip it. This executable
is separate from the ordinary management/A5 fixture binary identified in
[momo-gateway-management.md](momo-gateway-management.md).

Requirements are Node 24, `lsof`, `sqlite3`, the accepted local executable and,
for the combined console, Docker with a disposable PostgreSQL container, the
production Nuxt build, Playwright and an available Chrome executable. The Go
route matrix also needs the accepted gateway source composition and its required
Go toolchain. Do not use the changing payment gateway checkout as a pricing test
input. The recorded composition is pinned base
`c9c6da2786b6a0912215127e78e28fbc6650c85f` plus the 42 accepted pricing overlay
files, with unchanged module inputs. The accepted executable build is reused;
these consumer checks do not substitute an unverified rebuild.

`createManagementGatewayFixture({ binary, pricing: true })` creates a new home,
SQLite database, native child and authenticated synthetic model server. It checks
fresh database setup and the exact child's loopback listeners before seed writes.
Pricing mode enables the private `pricing:read` service scope by default;
`pricingRead: false` deliberately retains scope denial. Ordinary fixture mode
keeps pricing disabled. Pricing and the Redis batch fixture cannot be combined.

The controls change only owned synthetic channels, groups, model options and
wallets. Native admin credentials remain inside the fixture. Read-only SQLite
projections contain counters, row counts and an option digest; settlement evidence
contains selected billing fields, not native expression text or credentials.
Metadata and screenshots must omit credentials and delivered keys. Do not publish
fixture metadata or forward its ports.

## Native settlement checks

Run the mandatory pricing selection with an absolute accepted binary path:

```sh
MOMO_VERIFY_PRICING_GATEWAY_BINARY=/absolute/path/to/accepted-pricing-gateway \
MOMO_VERIFY_PRICING_REQUIRED=1 \
  node --test --test-name-pattern '^pricing' \
  scripts/platform-gateway/management-fixture.node-test.mjs
```

To include the three affected ordinary lifecycle checks, supply their separate
management binary:

```sh
MOMO_VERIFY_GATEWAY_BINARY=/absolute/path/to/ordinary-management-gateway \
MOMO_VERIFY_PRICING_GATEWAY_BINARY=/absolute/path/to/accepted-pricing-gateway \
MOMO_VERIFY_PRICING_REQUIRED=1 \
  node --test \
  --test-name-pattern '^(real gateway fixture|external cancellation|failed native startup|pricing)' \
  scripts/platform-gateway/management-fixture.node-test.mjs
```

The allowlisted model roles are `gpt-4` for token/cache pricing, `gpt-4-0314` for
fixed requests, `gpt-4-0613` for context tiers and `gpt-3.5-turbo` for native ratio
pricing. `fixture-price-unknown` has an ability but an unverified price. Two
additional allowlisted models belong to only one ordinary group each. There are
105 deterministic unpriced catalog filler models for real cursor pagination;
they are not model-call targets.

The synthetic default multiplier is 1. General vip is 3 and its vip-to-vip
specific override is 2. Quota-per-unit is 500000. These settings are not currency
conversion or real provider prices. The finite upstream accepts only exact
model/path/content marker combinations for this numeric lane; arbitrary request
headers or caller-supplied usage numbers cannot choose the result.

Each group performs six non-stream OpenAI Chat requests. The expected native
quota debits are independent fixed test constants:

| Case | Prompt / output / cached tokens | Default | Vip override |
| --- | --- | ---: | ---: |
| Token | 11 / 7 / 0 | 32 | 64 |
| Cache read | 11 / 7 / 4 | 29 | 57 |
| Fixed request `0.00123456` | 11 / 7 / 0 | 617 | 1235 |
| Context boundary 1024 | 1024 / 7 / 0 | 1045 | 2090 |
| Context boundary 1025 | 1025 / 7 / 0 | 2082 | 4163 |
| Native ratio with configured completion override | 11 / 7 / 4 | 58 | 116 |

The cache, fixed and context values distinguish group multiplication before
rounding. Every response request ID must match exactly one native consume row,
its account/model/usage, the selected native tier and billing unit, wallet/key
counter changes and the upstream marker digest. The disclosure response is not
the calculator for expected debits. This lane qualifies SQLite settlement for
these non-stream Chat requests; it does not qualify other protocols, streaming,
surcharges or three-dialect consumption parity.

Native settings are seeded through existing admin APIs and read back. The legacy
case explicitly configures `CompletionRatio: 3`; it is not a locked native
fallback. The original preflight assumption was corrected after observing the
native outer `gpt-*` branch. Fixture pricing also disables affinity and
`TaskPluginEnabled`: enabled factory protocol plugins conservatively cause a
route-dependent dynamic disclosure even with clean channels. A same-child
plugin toggle verifies that behavior and the changed snapshot version. This is a
fixture seed choice, not advice to disable plugins in a deployment.

Successful, unknown, denied, pre-aborted and response-body-cancelled price reads
must preserve the selected native state. Unchanged reads keep the snapshot
version while observation time advances. Same-child group override and context
boundary changes must change the version. Hidden and absent models share the
same 404 response; a key restricted to a hidden model is rejected without a new
key or operation. Explicitly disabled `pricing:read` returns 403 without account
activation. These checks do not prove backend socket cancellation.

## Native route and database matrix

Use only owned temporary databases. For SQLite set `MOMO_TEST_SQLITE_PATH` to a
new path inside that run's temporary home. For MySQL and PostgreSQL set
`MOMO_TEST_SQL_DSN` to the respective owned loopback test instance. Run from the
verified accepted gateway composition, with an explicit Go toolchain:

```sh
go test -count=1 -json ./router -run '^TestMoMoManagementPricing$'
go test -race -count=1 -json ./router \
  -run '^TestMoMo(ManagementPricing|PricingReadRaces|PricingResetConcurrentPublication)$'
```

The first command runs once per dialect. The race command runs on SQLite. The
2026-11-22 local evidence passed on embedded SQLite 3.50.4, MySQL 8.4.13 and
PostgreSQL 16.14 using Go 1.26.10. SQLite's version came from an in-memory probe
using the same module/Go driver inputs; the installed `sqlite3` CLI is a different
engine. Source manifests before and after each command are identical.

These are the named pricing route/database and SQLite concurrency checks. They
are separate from SQLite relay settlement and the browser's SQLite gateway plus
PostgreSQL platform. No migration was introduced or migration matrix rerun here.

## Production console browser checks

Build the console for a new producer revision. Reuse an accepted production build
only after its output manifest matches; the recorded run reused all 329 accepted
files without rebuilding. Start the isolated combined fixture:

```sh
node --experimental-strip-types scripts/platform-console/fixture.ts \
  --pricing-gateway-binary /absolute/path/to/accepted-pricing-gateway
```

Pass its printed fixture JSON path to the browser script in another terminal:

```sh
OMB_VERIFY_PLAYWRIGHT=/absolute/path/to/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/path/to/available/chrome \
  node scripts/platform-console/gateway-browser-qa.mjs \
  /absolute/path/to/printed/fixture.json
```

The fixture's random loopback inbox control URL can assign the synthetic vip
wallet, withdraw/restore captured channels, select zero/exact fixed pricing and
close/reopen a price-management transport gate. The gate forwards native
responses to the original child and database when open and returns actual 503
when closed. This demonstrates transport outage/recovery, not process restart.
An actual terminal native-child close is checked separately. These controls are
absent from deployed platform routes.

The browser checks collapsed/inactive no-request behavior; native default/vip
catalogs; keyboard Enter/Tab/close and focus return; exact four-column prices,
fixed decimals, explicit zero, dynamic conditions and unknown values; one
expanded row; search, clear and genuine next/previous cursors; stale success and
failure across repeated wallet switches; persistent retry and same-child
recovery; real channel withdrawal/404/catalog refresh; read-only organization
membership and hidden account/model access; and terminal gateway failure.

The original production Nuxt run checked DOM text and document overflow at
1440px and 390px in Daylight/light and Midnight/dark. Its mobile screenshots
left the rate text clipped inside the horizontally scrolled table, so that run
does not establish mobile readability. UTC and America/Los_Angeles hard
refreshes check UTC `<time>` output, hydration errors and absence of private price
or another account's data from SSR/payloads. A Playwright barrier delays a
previously fetched real response; it does not fabricate normal successful prices
or establish backend cancellation. Screenshots include synthetic data only.

The separate affected mobile lane uses the same isolated pricing fixture and
unchanged production build:

```sh
OMB_VERIFY_PLAYWRIGHT=/absolute/path/to/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/path/to/available/chrome \
  node scripts/platform-console/gateway-browser-qa.mjs \
  /absolute/path/to/printed/fixture.json --pricing-mobile-only
```

The flag requires explicit accepted pricing metadata before starting a browser;
other extra arguments are rejected. It signs in a synthetic owner, activates a
fresh personal wallet and opens the actual native-backed token price through
its button at 390×844 in light and dark. No key delivery, relay consumption,
native settlement, database matrix or other browser workflow is rerun.

For each appearance, the DOM rate check first passes at the button's initial
right-edge table position while the new readability assertion rejects the
clipped category/rate text. That negative control has its own screenshot and
geometry. The lane then uses the existing native table scrolling to bring each
of the four exact category/value pairs into view. It measures every nonempty
text-node `Range` rectangle against the intersection of the viewport and every
overflow/paint clipping ancestor's client rectangle. Hidden styles, unsupported
nonrectangular clips and obscured text-centre hit tests fail the assertion.
Element visibility, a general element box or document overflow alone cannot
satisfy it. Text targets are checked sequentially; simultaneous visibility is
not assumed by the assertion.

The recorded focused run passed both appearances with the expected personal
rates `USD 2`, `USD 6`, `USD 0.25` and `USD 4` per million tokens. Each starts at
table scroll position 298, rejects all eight category/value targets and then
reads every target at position 0 inside all three observed clipping ancestors.
The corrected light/dark screenshots show the actual category and rate text.
`gateway-browser-mobile-qa.json` retains both negative controls, sixteen positive
text observations, scroll offsets, clipping geometry and two native response
projections. The full pricing QA also uses this common mobile assertion when
run; its other workflow checks were not rerun for this correction. Original
receipts, screenshots and seals remain unchanged.

## Evidence, cleanup and rollout boundary

Retain exact commands, tool/binary/build identities, repository input copies and
pre/post manifests, temporary origins, logs, request-ID settlement projections,
browser JSON/screenshots and resource cleanup receipts. Capture child and
descendant PIDs, process groups, exact database container IDs, ports and temporary
homes during execution. Call fixture `close()` or send Ctrl-C to the launcher;
join owned processes and confirm exact resources are gone. Never kill by process
name or delete a broad temporary root.

The recorded final native selection passed 5 tests. The original browser passed
12 check groups with the mobile readability limitation above; the separate
focused correction qualifies that missing observation in two appearances. Their
separate receipts bind actual pre/post repository inputs, the accepted binary
and unchanged 329-file build. The focused receipt records all observed child
processes/groups, listener ports including the private gate, the full database
container ID with owner/name and its owned TCP connection, fixture homes and
wrapper HOME as cleaned. No production markup, CSS or build was changed.
Historical failed/probe logs remain alongside them.
The first browser attempt failed on an absent cached Chrome and its wrapper then
failed while hashing that path, so it has no complete contemporaneous process-tree
receipt. A separate posthoc audit checks only known resources and records the
missing identities. The database cleanup wrapper also misclassified lowercase
Docker `no such object`; a separate exact-ID audit corrects it without replacing
the original record. Neither correction reruns a passed suite or invents missing
observations. No complete external dependency freeze is claimed.

This is qualification evidence, not deployment approval or complete enterprise
replacement. Once all pricing stages and independent review are accepted, the
planned rollout order is the gateway with its new route and `pricing:read`, then
the platform and Nuxt consumer. Keep an unavailable, retryable disclosure when
pricing is not enabled; existing catalogs and key operations remain usable.
Rollback removes the new scope configuration before reverting the gateway and
does not delete native data. No schema rollback is required. Payment
`recharge:*` scopes do not grant price access, and no real payment or model
provider is exercised by this recipe.

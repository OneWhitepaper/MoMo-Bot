# MoMo recharge platform verification

Run only against disposable fixtures with temporary HOME directories, isolated
PostgreSQL databases, synthetic accounts and explicit loopback listeners. Never
load a merchant key, contact a real cashier, or inspect a customer's balance.

## Platform customer API

The customer adapter uses the dedicated recharge service credential, bounded
JSON, a five-second deadline and no redirects or transport retries. It verifies
both account and wallet bindings before exposing a receipt. The platform stores
an order creation command and the gateway receipt reference; New API owns the
native order, money, quota and settlement.

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test \
  test/recharge-gateway.test.ts test/recharge-operations.test.ts \
  test/recharge-http.test.ts test/recharge-checkout.test.ts
```

On 2026-11-22, the three HTTP groups passed using the real platform server,
OTP sign-in and disposable PostgreSQL. They cover owned creation intent and
worker recovery; disabled deployment and invalid request rejection; and a
manual checkout document with exact configured destinations, original receipt,
method and amount. A grant revoked during the upstream request prevents the
form from being returned. The document has a restrictive CSP, no script,
no redirect and no automatic submission. These HTTP tests use a synthetic
gateway and do not establish native settlement or a real PSP outcome.

`MOMO_PLATFORM_RECHARGE_RECEIPTS=1` enables the existing read adapter.
`MOMO_PLATFORM_MODEL_RECHARGE=1` separately enables quote/create/checkout and
requires `MOMO_RECHARGE_CHECKOUT_ORIGINS` as a JSON list of exact HTTPS
cashier/callback origin pairs. All switches default off. The gateway separately
decides whether new checkout is admitted. Pausing new checkout must retain
existing receipt and recovery access.

## Support authorization and operation receipts

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test \
  test/recharge-cases-gateway.test.ts test/recharge-case-commands.test.ts \
  test/recharge-support-http.test.ts test/recharge-config.test.ts
pnpm platform:check
```

The support transport has its own credential and permission namespace. Configure
`MOMO_PLATFORM_RECHARGE_OPERATIONS=1` with an independent private
`MOMO_RECHARGE_OPERATIONS_CREDENTIAL_FILE`; it shares the configured recharge
origin, not the management credential or listener. Support can remain enabled
while customer checkout is paused.

A verified account must have both live platform-operator and recharge-operator
grants. Bootstrap the latter using the administrative database role and its
private, current-user-owned connection file:

```sh
node --experimental-strip-types apps/platform/scripts/recharge-operator.ts \
  grant --database-url-file /absolute/private/database-url --user PLATFORM_USER_ID
node --experimental-strip-types apps/platform/scripts/recharge-operator.ts \
  revoke --database-url-file /absolute/private/database-url --user PLATFORM_USER_ID
```

The command grants no platform or Fleet authority. Repeated grant/revoke is
idempotent and only a change adds an audit event. The file must be a regular,
private file with exactly one hard link and mode 0400 or 0600; symbolic links and changed files
are refused. Bootstrap never prints the connection string.

On 2026-11-22, three support protocol groups, three command groups, one live
HTTP/CLI group and one configuration group passed. They cover bounded scoped
queues; duplicate-key, wallet and case mismatches; strict action bodies;
independent credentials; actual OTP account identity; both operator grants;
an independent, still-authorized evidence submitter; one command across
concurrent attempts; lost response recovery; and retaining the durable receipt
while denying the response if an operator is revoked after dispatch.

Migrations 0017 and 0018 are additive to the already applied read, operator and
software-plan migrations. They do not alter their checksums. The customer
command contains only a quote/reference; a support command contains a request
digest and historical case/revision reference. Neither is a money ledger.
The support request's actor is always derived from the authenticated session.
Only the gateway can record external evidence, recover credit or resolve its
case. No API accepts a self-reported payment success or arbitrary wallet delta.

Authorization is checked under database row locks before admitting a private
write. A subsequent revocation cannot roll back an already dispatched gateway
operation. Its result is retained, while viewing and continuation require live
authorization. An unavailable response remains pending; a retry must use the
same operation ID and original input.

## Production Nuxt console

Build the console, then run its unit tests and production proxy fixtures. For
browser checks, use a fresh path and a local Chromium installation. Set
`OMB_VERIFY_PLAYWRIGHT` to the Playwright module path and
`OMB_VERIFY_BROWSER_CHROME` to the Chromium executable if they are not
available by default.

```sh
pnpm console:check
pnpm console:build
pnpm --filter @momo/console test
pnpm --filter @momo/console test:proxy
recharge_evidence=$(mktemp -d)
node --experimental-strip-types apps/console/test/recharge-commerce-browser-qa.mjs \
  "$recharge_evidence/evidence"
```

The browser fixture starts the production Nitro bundle with a temporary HOME
and a synthetic platform on two explicit loopback listeners. It uses the
platform's actual checkout document renderer and intercepts the synthetic
cashier in Chromium. It does not use a real gateway, merchant or browser
profile. `checks.json` records the groups, unexpected external requests and
browser errors. Local screenshots cover the customer quote, return page and
operator queue in light and dark themes.

On 2026-11-22, the production build, type check, 72 console unit tests,
18 then-current proxy tests and all nine Chromium groups passed:

- The account-scoped quote showed exact two-decimal CNY and integral quota.
  Keyboard selection focused the order review. Switching wallets discarded a
  late quote from the prior wallet.
- A lost response after accepting an order survived refresh and wallet
  switching. The console checked the existing request, retried with the same
  operation ID and payload, then read the authorized receipt.
- Two explicit submissions were required. The receipt posted an empty same-site
  form and the checkout document posted only its fixed fields to the synthetic
  cashier. No provider form or URL appeared in normal console HTML. A return
  claiming success did not change the verified status, carry callback fields
  into the receipt, or restart checkout.
- Unauthorized, inactive, empty and unavailable views remained distinct.
  Operators could repeat a lost command with its original ID and read the
  current case afterward. Separate operators reviewed the external evidence
  and quota write-off. Revoking recharge authority removed recharge data and
  left general operations access intact. Narrow layouts fit, and Chromium
  recorded zero unexpected destinations and zero page errors.

Receipt reads, new checkout and operator actions are separately gated in
Nitro by `NUXT_PUBLIC_RECHARGE_RECEIPTS_ENABLED`,
`NUXT_PUBLIC_MODEL_RECHARGE_ENABLED` and
`NUXT_PUBLIC_RECHARGE_OPERATIONS_ENABLED`; all default off. Preserve the
origin-issued `Referrer-Policy` at the edge. An enabled, canonical order
receipt uses `same-origin` because Chromium otherwise sends `Origin: null` on
the native same-site POST. Return and isolated cashier handoff documents still
use `no-referrer`. Only the canonical eligible receipt presents a resume form.

## Remaining acceptance

The platform customer adapter/outbox independent review was rejected by the
automatic approval review on 2026-11-22 with “possible cybersecurity risk.”
That review has not passed and is not retried or routed to another reviewer.
Customer checkout remains disabled by default, and its integrated P1/G5
qualification remains open. Independent review of the separate support
additions and G5's actual two-replica gateway/PSP fixture also remain open.
The console tests simulate
payment and support outcomes; financial settlement requires separate evidence.
Full A11, release/restore checks and actual merchant qualification remain open.
No live payment, refund, deployment or enterprise removal was performed for
this work.

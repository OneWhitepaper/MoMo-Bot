# MoMo platform and console

This recipe exercises the independent Nuxt console and Node platform service.
It does not connect the desktop to a production platform or deploy a workspace.

## Start an isolated fixture

Requirements: Node 24, the repository's pnpm version and a running Docker daemon.

```sh
pnpm install --frozen-lockfile
pnpm platform:check
pnpm platform:test
pnpm console:check
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts
```

The launcher prints a `consoleOrigin`, `platformOrigin`, a private loopback
`mailboxUrl`, and an evidence directory. It starts a fresh PostgreSQL container,
an in-memory mail sink, the real platform HTTP server, and the built Nuxt server.
The console child receives a temporary home and only the fixture backend URL.
The launcher neither reads production environment files nor sends real mail.

Open the printed console URL in a disposable browser context. Use addresses
under `example.test`; read synthetic OTPs and invitation links from `mailboxUrl`.
The mailbox belongs to this fixture and is never part of the deployed API.

## Drive the flow

1. Request an OTP for `owner@example.test`, submit an incorrect code, then use
   the code from the fixture mailbox. Verify the first-organization screen.
2. Create an organization. Check the selected organization and real member,
   device and workspace counts. Unconfigured gateway balances must be unknown.
3. Invite `member@example.test`. In a second disposable context, sign in with
   that address and accept the link. Confirm membership in both contexts.
4. Register a workspace. Confirm its status is `registered`, not a claim that
   a Linux workspace was provisioned. Verify the member's allowed actions.
5. Switch organizations and reload. Confirm resources are scoped to the active
   organization and no previous organization's page data remains visible.
6. Sign out and reload a protected route. It must return to login. Attempt an
   external `next` URL and confirm that login cannot redirect to another site.
7. Repeat the main navigation at a narrow viewport. Check readable fields,
   keyboard focus, mobile navigation, browser errors and missing assets.

The browser workflow is also available as a script. Set `OMB_VERIFY_PLAYWRIGHT`
to an installed Playwright module if it is not available on the normal module
path, then pass the exact metadata file printed by the launcher:

```sh
node scripts/platform-console/browser-qa.mjs /absolute/path/to/fixture.json
```

It accepts only the launcher's fixture metadata and loopback services, opens
fresh browser contexts, and uses synthetic `example.test` identities. In addition
to the flow above, it exercises an incorrect OTP, role changes, device
revocation, invitation withdrawal, member removal and dark appearance. It writes
its check record and screenshots inside that fixture's evidence directory.

The production console boundary also has a separate regression:

```sh
pnpm --filter @momo/console test:proxy
```

This requires a built console and Docker. It verifies request identity filtering,
cookie forwarding and removal of the browser-visible bearer response header.
It then ages a session in a fresh platform database and checks that a complete
server-rendered page returns the renewed HttpOnly cookie to the browser.

The API integration suite additionally covers authorization, invitation expiry
and replay, last-owner protection, device ownership and database persistence.
Its evidence is separate from rendered-page verification.

## Evidence and cleanup

Record commands, observed states, screenshots and browser errors in the fixture
evidence directory. Keep the launcher JSON and console log; do not record actual
customer credentials. Ctrl-C stops only the fixture's child and containers,
removes its temporary home and database, and retains the evidence directory.

See the [workspace settings and usage fixture](momo-workspace-console.md) and
[operator console fixture](momo-operator-console.md) for their separate
console, runtime and permission checks.

This foundation does not prove the gateway management extension, actual model
payments, hosted runtime authentication, OIDC, Linux fleet isolation or the
complete replacement of `enterprise/`. Those need their own fixture evidence.

## Observed result — 2026-11-21

The final isolated browser run passed all 14 workflow groups at 1440 × 1000 and
390 × 844. This includes a rejected incorrect OTP followed by successful login,
organization and workspace persistence, invitation acceptance/withdrawal, role
changes, device revocation, cross-organization views, member removal with an
immediate 404 on the former member's existing session, sign-out, mobile navigation
and dark appearance. There were no page runtime errors or unexpected browser
console messages. The deliberately incorrect OTP produced its expected 400.

Evidence directory on the development machine:

`/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-console-fixture-SWR6yg/`

`browser-qa.json` records the passing checks; `overview-desktop.png`,
`models-mobile.png` and `models-dark.png` were visually inspected. Ctrl-C stopped
the exact launcher successfully; all four owned ports were closed, its temporary
home was gone, and no platform fixture container remained.

The platform HTTP/fixture suite passed 29 tests, including concurrency, expiry,
session refresh, loss of the OTP database connection, delayed mail delivery and
interrupted startup cleanup. Console utility tests passed 3 cases and the
production proxy/SSR suite passed 2. Platform/console type checking and the
production console build passed. The root desktop typecheck/build and the
existing Cloudflare broker (139 tests) and control-plane (186 tests) also passed
after the workspace and dependency changes.

The final review corrections additionally enforce the 65,536-byte request limit
at the console proxy, mark personalized HTML and redirects private/no-store, and
format decimal monetary strings without a floating-point conversion. Console
unit tests then passed 6/6 and production proxy/SSR tests 4/4, including declared
and chunked body boundaries, renewed cookies and immutable static asset caching.
Type checking and the production build passed. A fresh integrated browser run
after those corrections again passed all 14 groups; its evidence is
`/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-console-fixture-SOcp10/`.
That launcher exited successfully, all four owned ports closed and its labeled
database container was removed. The scoped review closed all three findings.

These are partial evidence for architecture A02/A03. The native gateway fixture
has separate partial A09/A10 evidence. Desktop enrollment, gateway bindings,
runtime capabilities, payments, OIDC and Linux fleet acceptance remain outside
this foundation result.

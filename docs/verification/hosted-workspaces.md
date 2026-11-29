# Hosted workspace sign-in and revocation

MoMo supplies an independent workspace authentication adapter in
`server/platform/`. The platform owns accounts, workspace membership,
PKCE approval, grants and their revocation. These checks use no implementation
from `enterprise/`.

## Configuration and protocol

A hosted runtime uses these operator settings:

| Setting | Meaning |
| --- | --- |
| `MOMO_PLATFORM_ORIGIN` / `OMB_ADMIN_URL` | Exact HTTPS platform origin |
| `MOMO_WORKSPACE_SLUG` / `OMB_ADMIN_WORKSPACE` | Existing workspace slug, retained for display and model paths |
| `MOMO_WORKSPACE_ID` | Explicit stable workspace UUID used by connect, consume and check |
| `MOMO_PUBLIC_ORIGIN` / `OMB_PUBLIC_URL` | Exact public HTTPS workspace origin |
| `MOMO_WORKSPACE_MEMBERSHIP` / `OMB_ADMIN_MEMBERSHIP` | `local` for local allow-list narrowing, or `portal` for platform membership |

Equivalent aliases may coexist; conflicting values fail closed. The UUID is
separate from the slug and is never inferred from it. Existing slug-only
configuration remains parse-compatible, but the MoMo adapter returns a generic
503 without contacting a platform until a valid UUID is configured. A lone ID,
partial identity, invalid origin or mixed Cloud-home/desktop configuration
cannot restore email or pairing access.

The adapter takes a supplier of current hosted authority. Production keeps
this supplier false until authenticated runtime snapshots are integrated.
Configuring an adapter, a UUID or a portal membership setting does not grant
hosted access. The isolated adapter fixtures explicitly inject authority;
the full-server fixture proves that production remains closed.

1. `GET /api/auth/hosted/start` creates independent 32-byte random state,
   verifier and handoff cookie. The cookie is host-only, Secure, HttpOnly,
   SameSite=Lax and Path=/. Pending state lasts ten minutes, with ten entries
   per source and 1,000 per adapter. A full allocation returns 429 without
   evicting another pending login.
2. The runtime redirects to the configured platform `/connect` with the UUID,
   state and SHA-256 PKCE challenge. Callback state, cookie, exact Host and
   any Origin must match. Valid local state is removed and the handoff cookie
   cleared before the first await, so concurrent callbacks cannot consume it
   twice. Only validated own-site relative return paths are retained.
3. The runtime posts `{contractVersion:1,workspace,code,verifier}` to
   `https://identity.example.test/api/handoff/consume`. A valid identity issues an internally marked portal
   session: admin receives `admin,client`; member receives `client`. In local
   membership mode, the existing email allow-list also narrows access.
4. Each authenticated request checks `{contractVersion:1,workspace,grant}` at
   `https://identity.example.test/api/handoff/check`. The email and grant must match the original identity.
   Losing any issued scope revokes the session; promotion does not expand it.
   Remote 401/403 revokes access. Network and contract faults return generic
   503, close streams and preserve the session for recovery.

`identity.example.test` is a documentation placeholder for the external
identity service; its handoff endpoints are not runtime routes.

Backchannels use only the configured exact HTTPS origin, omit browser cookies
and authorization, reject redirects, limit JSON to 16 KiB and enforce a five
second total deadline, including a stalled response body. Remote details are
not copied into errors. Explicit v1 and omitted-version legacy-v1 replies are
accepted; null, strings and unsupported versions fail with the generic contract
error. HTTP 409 never triggers an unversioned retry. Legacy-v1 ends with the
next breaking protocol revision; an omitted version must never imply v2.

Portal membership exempts only records internally marked by verified portal
issuance. Ordinary email sessions and a `portal:` user ID alone do not qualify.
The internal console facade resolves only the lowercase SHA-256 digest of an
exact live portal grant. A runtime logout removes that digest while another
session for the same account remains independent. HTTP/session-list outputs
expose no grant or digest.

The runtime checks quiet sessions every ten seconds without overlapping a
previous pass. With the five second backchannel timeout, the target revocation
bound is fifteen seconds for quiet events and browser/viewer streams. Loopback
without a session remains a service on hosted workspaces; an operator can use
the existing explicit local owner recovery policy. A supplied session does not
inherit owner privilege because its request arrived over loopback.

`/api/health` is reachability only. `/api/health/hosted`, hosted Full Access,
model readiness, and authenticated binding/snapshot refresh require their
separate runtime integration. They remain unavailable in the current
production fixture. No readiness/version metadata is manufactured by a test
wrapper.

## Isolated verification

Read [the verification entry point](README.md) first. Run from this checkout:

```sh
pnpm exec vitest run server/platform/workspace-access.test.ts server/platform/runtime-config.test.ts
pnpm exec vitest run server/platform/hosted-access.e2e.test.ts server/hosted-access.test.ts server/sessions.test.ts server/request-auth.test.ts server/email-signin.test.ts
```

The unit fixture uses the real adapter and SessionRegistry with an injected
HTTPS transport and clock. It covers PKCE, replay, concurrent callbacks, state
expiry, exact Host/Origin, pending allocation limits, versions, bounded bodies,
a total request deadline, local membership, exact digest lookup and logout.

The process fixture launches separate Node platform and runtime processes,
an owned PostgreSQL container, synthetic OTP mail and locally generated TLS.
The platform executes its real connect/review/approval/consume/check routes;
the runtime harness uses the real adapter, SessionRegistry and ten second
cadence with injected authority. Its synthetic runtime binding is explicitly
marked running for this protocol qualification; it is not production runtime
readiness evidence. The harness measures quiet SSE and browser-style WebSocket
closure for runtime logout, a stalled platform, demotion and membership removal,
then verifies recovery using the same unrevoked session. It proves neither a
real browser viewer engine nor full-server hosted readiness.

The migrated full-server fixture uses the independent production adapter with
an absent enterprise directory and false authority. It checks disabled hosted
sign-in, old pairing credentials, portal session preservation during 503,
service loopback policy and unchanged denial of Full Access readiness.

Keep the printed log and receipt JSON. Receipts contain monotonic closure
measurements, process IDs, ports, database-container lifecycle and cleanup
results. Teardown stops only owned processes/container and removes their
specific temporary homes. No real mail, identity provider, model, payment,
user app or user workspace is used. Linux tenant provisioning and deployment
still require the separate [fleet recipe](fleet.md).

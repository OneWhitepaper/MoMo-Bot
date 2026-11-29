# MoMo public ingress verification

R2 covers public ingress routing and desktop native model traffic through the
isolated console, platform and New API candidates. Public deployment and
payment and hosted authentication acceptance remain outside these checks.

`apps/platform/src/client-address.ts` accepts one optional ingress proof only
from explicitly configured socket peers. `MOMO_PLATFORM_INGRESS_PEERS` contains
exact IP addresses; `MOMO_PLATFORM_INGRESS_SECRET` is independent of account,
console-proxy, runtime, OIDC and gateway credentials. A trusted peer must supply
one `X-MoMo-Ingress-Ip` and one matching `X-MoMo-Ingress-Secret`. Duplicate,
incomplete or malformed proofs are rejected. Untrusted socket peers cannot
override their own address. The existing console-to-platform proof retains its
own secret and header namespace; two authenticated proofs on one request are
rejected. Raw ingress headers are removed before account routing.

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test \
  test/ingress-proof.test.ts test/config.test.ts
```

On 2026-11-22, seven tests passed, including real isolated HTTP requests with
duplicate headers and PostgreSQL-backed OTP limits for two authenticated source
addresses. A follow-up run after correcting fixture shutdown order passed the
OTP case without the prior coordinator-disconnect diagnostic. These cases do
not establish a reverse proxy's actual socket attribution.

An earlier `deploy/platform/Caddyfile` passed five scenario groups through a
real Caddy 2.10.2 process under Linux arm64 Node 26.12.1. The exact candidate
Caddyfile SHA256 is `c8896922b736a59301ddaf548f3968d4f7f6b6264fdea94a3c812eefd23667ce`.
Evidence is `/private/tmp/momo-ingress-routing-12zgyry4/report.json` and the
adjacent exact-container command/cleanup records.

- Actual clients bound to `127.0.0.2` and `127.0.0.3` retained separate observed
  socket identities after spoofed forwarding and MoMo headers were removed.
- Explicit machine/model/console routes selected the expected isolated backend;
  private gateway paths, unknown model paths, wrong Host and upgrades refused.
- Ordinary requests accepted 64 KiB and rejected the next byte; only exact
  settings/brand writes accepted 512 KiB. Model requests accepted 32 MiB and
  rejected the next byte.
- An SSE first chunk arrived and disconnecting that client cancelled the
  corresponding backend stream.
- The callback's percent-encoded raw query was preserved; incoming cookie,
  authorization and identity headers were removed. A deliberately unavailable
  callback backend produced a 502 without fixture secrets in Caddy's error log.

The first runtime attempt failed because a wildcard `header_up` deletion also
removed the new ingress proof. The fixed candidate removes incoming MoMo headers
before the proxy handler, then supplies the proof in its own header operation.
That failed attempt remains at `/private/tmp/momo-ingress-routing-mqtst2bk`.
An earlier configuration-only run also retained its failure to execute the
official image's file-capability-bearing binary with all capabilities dropped;
the later parsed-config run and the real fixture are separately recorded.

The runtime script is `scripts/platform-release/ingress-routing-fixture.mjs`.
It requires PID 1 in Linux, a disposable HOME and fixture inputs mounted at
`/fixture`. It used a cached Caddy binary copied into the fixture, an isolated
certificate, network-none/read-only container root, no capabilities and only
synthetic echo backends. All fixture containers and the Caddy child exited or
were removed by their recorded IDs. This is routing evidence, not native model,
payment, Better Auth through Nuxt, or production certificate evidence.

The console now validates the same explicit hop using server-only
`NUXT_INGRESS_PEERS` and `NUXT_INGRESS_SECRET`. It strips ingress and client-supplied
identity/forwarding metadata and generates its separate platform proof from
`event.context.momoClientAddress`. The ingress secret must differ from the
console-to-platform secret. Ordinary direct development requests retain their
own socket address. Nitro 2.13.6 local SSR requests carry the verified address
through the server-only node-mock-http context, not through browser headers.

```sh
pnpm console:build
pnpm --filter @momo/console exec node --experimental-strip-types --test \
  test/ingress-proof.test.ts test/ingress-routes.test.ts
```

These three checks passed on 2026-11-22. The built Nuxt and real PostgreSQL-backed
platform keep two authenticated source-address OTP limits separate. The same
suite checks actual SSR and both generic/recharge forwarding, duplicate and
malformed proof rejection, metadata removal and absence of secrets in rendered
HTML. The old build reproduced merged source limits, and the first updated
build exposed an SSR address-loss regression; both failures preceded their
respective fixes. A preceding shared proxy/recharge run passed 21 checks before
the final SSR-only inheritance fix. These are separate from real edge socket
attribution and do not yet prove one combined TLS deployment.

The reusable host launcher now records source/image/binary identities and uses
a durable allocation journal with an explicit recovery command:

```sh
node --experimental-strip-types scripts/platform-release/ingress-fixture.ts \
  --caddy-binary /absolute/qualified-linux-arm64-caddy \
  --docker /absolute/docker \
  --docker-endpoint unix:///absolute/docker.sock \
  --openssl /absolute/openssl
node --experimental-strip-types scripts/platform-release/ingress-fixture.ts \
  --recover /absolute/retained-momo-ingress-fixture-directory
pnpm exec vitest run scripts/platform-release/ingress.test.ts
```

Only the pinned Caddy binary and cached Linux arm64 Node image are accepted.
The launcher never pulls an image, runs with network none and read-only inputs,
creates private synthetic certificates, and removes only an identity-verified
container ID. The two Vitest input-boundary checks passed; they are not the
container scenario qualification.

A later real Caddy run added a sixth scenario for the console receipt's native
form policy. It first failed with duplicate `no-referrer, same-origin` headers.
Caddy now sets `Referrer-Policy` only as an absent-header default, preserving
the console's exact canonical receipt policy. All six scenario groups passed
with Caddyfile SHA256
`22ad53aeb722a073a6aa4a246dfd85979c3e0d9d3a413ab63479e9990c35c99b`.
Evidence is
`/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-ingress-fixture-RjaJiJ`;
the preceding failure remains in the sibling
`momo-ingress-fixture-CN5HT1`. Both allocation journals record exact-ID removal.
This reuse of the allocator does not release any Fleet inspector scenario or
prove delayed daemon-create recovery.

## Combined TLS account and machine fixture

The canonical-entry correction first used Caddyfile SHA256
`33cd42c3e9aef165c6e9ccab381cc3d41015748db0aa30ede5af74177ea168c8`.
It requires `MOMO_CONSOLE_HOST` to equal the console origin's hostname.
Console-host `/enroll`, `/people` and `/slack` reach Nuxt. The exact same paths
on a separately configured platform hostname reach the platform's canonical
console redirects. A shared origin serves these pages directly. Different
ports on the same hostname have not been qualified as a split-origin topology.

The echo fixture now passes seven groups, including both hostname routes:
`/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-ingress-fixture-mtCwUw`.
Its preserved red run is the sibling `momo-ingress-fixture-YFfwn5`. Both owned
containers were removed.

```sh
node --experimental-strip-types scripts/platform-release/ingress-services-fixture.ts \
  --platform-image sha256:0b2655a9f3793df87b6d5ccecb6938b6fce69ff752bf28eb7db5a3b72021a259 \
  --console-output /absolute/frozen/nuxt/.output \
  --caddy-binary /absolute/qualified-linux-arm64-caddy \
  --docker /absolute/docker \
  --docker-endpoint unix:///absolute/docker.sock \
  --openssl /absolute/openssl
```

The actual Nuxt build, separate platform HTTP process, PostgreSQL18.1 and
Caddy2.10.2 ran in isolated Linux namespaces with no published host ports.
Both shared and split origins passed nine groups each, with121 HTTP assertions.
The cases cover OTP and secure-cookie login, persisted workspace SSR, desktop
enrollment and credential purposes, exact console redirects, independent limits
for real127.0.0.2/.3 sockets, untrusted forwarding headers, wrong Host/private
routes, runtime snapshot read and duplicate applied receipt, and small-body
limits. Synthetic mailbox injection replaces SMTP; a loopback callback sink
checks only ingress behavior.

Evidence is
`/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-ingress-services-ocumiN`.
The red run with identical platform/Nuxt inputs and the old Caddyfile is
`momo-ingress-services-KlZfup`: `/enroll` redirected to itself, while split-host
People/Slack reached the wrong login origin. Both topologies' service processes
exited0, and all five exact container allocations were removed. That first frozen platform image predates the database compatibility guard.
The later `momo-ingress-services-3yuQZo` run used the compatibility candidate
and a strict report gate: all nine distinct cases, matching topology, three
unique children with code0/signalnull, cleanup success and container exit0.
It passed the same18 groups and121 assertions; the corresponding snapshot and
report regression tests also passed.

That routing profile uses a synthetic callback sink. The separate native
profile below checks model traffic with the callback disabled. Neither profile
qualifies a real merchant, external mail, a real workspace applying settings,
or a production deployment.

## Native desktop model traffic over TLS

Add the pinned gateway candidate to the invocation above and use its exact
frozen Nuxt output and Caddyfile. The profile requires Linux arm64 images,
refuses other platform and gateway image IDs, and checks the staged console
and Caddy digests before launching either topology. It uses a no-route
namespace and no published ports. New API uses a separate database and
restricted login role in the disposable PostgreSQL container. Relay,
management, and the synthetic model provider are accessible only on loopback.
The public payment callback and gateway recharge are disabled.

```sh
node --experimental-strip-types scripts/platform-release/ingress-services-fixture.ts \
  --platform-image sha256:0b2655a9f3793df87b6d5ccecb6938b6fce69ff752bf28eb7db5a3b72021a259 \
  --gateway-image sha256:8f95b2d6cc052250e82b68d01730ded69c446f38db71ca0fe44a7a15adcbbe44 \
  --console-output /absolute/frozen/nuxt/.output \
  --caddy-binary /absolute/qualified-linux-arm64-caddy \
  --docker /absolute/docker \
  --docker-endpoint unix:///absolute/docker.sock \
  --openssl /absolute/openssl
```

The frozen Nuxt tree digest is
`5e6fa49ef6331569bcdda19283210b5437569266203b62d1261c5bbc72c9020f`;
Caddy binary and Caddyfile digests are
`6f297c7f4807d9e4d54137de4dc26fe51e9ddf9c2dae69bc6762d05330a77984` and
`6880eefaca81261dbcba9f1bbc6328af1741925d6117aa346d777f3a2988bf4d`.
`frozen-inputs.json` records both fixture source and artifact digests.

The real console creates and activates two separate organization wallets via
TLS. The fixture gives them synthetic quota using the private native admin
API and assigns the model catalog through one private platform IPC request.
The platform itself issues the desktop model credential and provisions its
native key. Device credentials, browser cookies and unassigned model requests
return errors before reaching the provider.

Each topology checks Anthropic Messages, OpenAI Responses and OpenRouter Chat:

- The provider observes the exact ordered content of a 35-turn request over
  64 KiB. The client reconstructs native tool arguments and returns a result
  with the same call ID. Completed streams expose the terminal event and the
  provider-declared token usage.
- A paused provider remains open until the TLS client receives its opening SSE
  frame. A separate request is disconnected after its opening frame and the
  provider socket closes without completing. This does not assert a text
  delta was delivered before cancellation.
- The bridge ID and native request ID link each public request to its relay
  receipt and to one native PostgreSQL usage row. Each wallet's quota decrease,
  used quota increase and the sum of its native charges are compared as
  integers. Public usage identifies `gateway_settled` as the source and
  reports the same rows. The other funded wallet has no usage and the checked
  MoMo billing and gateway tables do not change during model traffic.

The isolated run at
`/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-ingress-services-YOdJ0s`
passed 26 case groups and 185 recorded HTTP assertions. Each topology had
12 settled model requests, including three canceled streams, and a total
charge of 546 native quota units. Both New API containers and all six
Caddy/Nuxt/platform processes exited zero. Exact-ID cleanup verified all
seven allocations were absent and the fixture secrets were removed.
`verification.json` ties the report hashes and allocation receipts to the
source files. The separate candidate build and synthetic provider do not
establish production availability or live supplier behavior.

## Callback admission switch

The current Caddyfile SHA256 is
`6880eefaca81261dbcba9f1bbc6328af1741925d6117aa346d777f3a2988bf4d`.
The exact callback path is forwarded only when
`MOMO_INGRESS_PAYMENT_CALLBACK_ENABLED` equals `true`; unset, empty, `false`,
`TRUE` and invalid values reach the existing private-route404 response. The
base Compose keeps this false. A local echo test proved no backend request for
GET and oversized POST on both TLS hostnames in each disabled state. With true,
prior limits, raw query handling, stripped credentials and error-log redaction
still pass. This controls ingress routing only, not payment application readiness.

The prior configuration reproduced200 instead of404 in
`momo-ingress-fixture-NngaUU`. The corrected run
`momo-ingress-fixture-gpxyxj` passed8 groups and recorded six clean Caddy exits.
The current full-service rerun `momo-ingress-services-tKeYeU` explicitly enables
the switch only for its synthetic body sink and passed 18 groups and 121 HTTP
assertions. All five exact allocations were removed. These paths are beneath
`/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/`.

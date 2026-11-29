# MoMo platform services

The platform API, Nuxt console and optional MoMo extension to New API are separate images. The Compose recipe uses Linux Docker host networking and reserves TCP 443 for Caddy. The console (`3001`), platform (`8802`), relay (`8803`), gateway management (`8804`) and PostgreSQL (`55432` and `55433`) listen on `127.0.0.1`. Caddy receives the public HTTPS traffic. Set the ingress trust peers to loopback for this layout; using an additional proxy, CDN or load balancer changes the trust boundary and needs its own verification. The desktop runtime and hosted workspace are separate artifacts.

## Build and record a local candidate

Run from the MoMo repository root with Node 24.13.0 and Docker. The paths below assume a Linux arm64 target; use the exact reviewed MoMo gateway extension checkout for the gateway build. The stock New API repository alone does not contain that extension. Use a private scratch directory outside both source repositories.

```sh
momo_core="$(pwd -P)"
momo_gateway=/absolute/path/to/momo-new-api-extension
momo_build="$(mktemp -d)"
momo_build="$(cd "$momo_build" && pwd -P)"
umask 077

for momo_component in platform console gateway; do
  momo_source="$momo_core"
  if [ "$momo_component" = gateway ]; then momo_source="$momo_gateway"; fi
  momo_context="$momo_build/$momo_component"
  node --experimental-strip-types scripts/platform-release/manifest.ts stage \
    "$momo_component" "$momo_source" "$momo_context" || exit 1
  node --experimental-strip-types scripts/platform-release/manifest.ts verify "$momo_context" || exit 1
  docker build --platform linux/arm64 --pull=false \
    --iidfile "$momo_build/$momo_component.iid" \
    -f "$momo_context/deploy/platform/$momo_component.Dockerfile" "$momo_context" || exit 1
  momo_image="$(docker image inspect --format '{{.Id}}' "$(cat "$momo_build/$momo_component.iid")")" || exit 1
  docker image save --platform linux/arm64 --output "$momo_build/$momo_component.tar" "$momo_image" || exit 1
  node --experimental-strip-types scripts/platform-release/manifest.ts record \
    "$momo_context" "$momo_image" "$momo_build/$momo_component.tar" \
    "$momo_build/$momo_component.json" || exit 1
done
```

The context contains only the selected component's sources and workspace dependencies, with frozen locks and digest-pinned base images. The receipt records input and archive SHA-256, each source revision and whether its working tree was dirty, dependency locks, migration hashes and tool versions. Keep the context, receipt and archive together. Use the recorded image ID only on a daemon that confirms it; an archive saved for one architecture may load as its platform manifest rather than its original image index. Verify the archive hash and match the loaded platform manifest before configuring the target daemon. These receipts describe local candidates.

## Configure an isolated target

Use a fresh Compose project name and private data. Host networking fixes the listener ports across projects; check those ports on the target Linux host before starting services. Staging or production require a separately reviewed artifact and deployment configuration.

1. Copy `.env.example` to a private file outside the repository with mode `0600`. Replace its placeholders with the confirmed image IDs, exact DNS/HTTPS origins, SMTP transport and sender, and independent generated secrets. Run configuration checks from a shell with no conflicting exported Compose variables. During local verification use synthetic secrets and loopback mail.
2. For a shared origin, `MOMO_PLATFORM_ORIGIN` and `MOMO_CONSOLE_ORIGIN` both equal `https://console.example.com`, `MOMO_CONSOLE_HOST=console.example.com`, and `MOMO_INGRESS_SITE=https://console.example.com`. For separate origins, use different hostnames and set `MOMO_INGRESS_SITE='https://console.example.com, https://api.example.com'`; set the two origins to those exact sites and keep `MOMO_CONSOLE_HOST` set to the console hostname. The TLS certificate must cover every configured hostname. Splitting one hostname by port is outside this layout.
3. In `MOMO_PRIVATE_DIR` put `ingress-cert.pem`, `ingress-key.pem`, `platform-db-bootstrap` and `platform-db-application`. Keep the directory private and the key and bootstrap password accessible only to the necessary service principals. DB secrets are independent single-line base64url values of at least 32 characters. The database init script and application health check run in the PostgreSQL container; grant its `postgres` identity read access to the application secret. Check mapped ownership on your daemon, since Compose mounts a host file secret as-is and cannot retrofit its UID/GID. The platform DSN uses the `momo_platform` role and its application password; the PostgreSQL bootstrap role is not used by the platform.
4. If building and verifying gateway integration, also provide its distinct bootstrap/application password files (`gateway-db-bootstrap`, `gateway-db-application`), application DSN and server-only secrets. The `momo_gateway` DB owner is separate from the platform owner. The management credential and delivery key each use 32 independent random bytes encoded as unpadded base64url. The relay and scoped management API still bind to loopback. The gateway override leaves payment, Redis caching and batch updates disabled.

Validate the selected config without printing the expanded secrets:

```sh
momo_env=/absolute/path/to/private/momo.env
docker compose --env-file "$momo_env" -f deploy/platform/compose.yaml config --quiet
docker compose --env-file "$momo_env" -f deploy/platform/compose.yaml \
  -f deploy/platform/compose.gateway.yaml config --quiet
```

Only include `compose.gateway.yaml` after supplying the gateway inputs. Use the same Compose file list and project name for the isolated target's start, inspection and stop. Initializing fresh databases creates a non-superuser application owner before either service starts. Take and check an owned backup before changing an existing database or binary; a Compose restart does not restore data or downgrade an applied migration. Use the isolated scenarios in [verification](../../docs/verification/momo-ingress.md) for the public routing and login checks.

The base profile leaves model recharge and runtime snapshots disabled in the application. The ingress callback gate is configured as `false`; use the ingress verification to confirm the deployed Caddy config rejects the callback path before starting a target. Production email, payment callbacks, upstream model channels, hosted workspaces and desktop enrollment each require their corresponding integration and acceptance evidence before activation.

The source-inventory and archive receipt checks run with Node:

```sh
node --experimental-strip-types --test scripts/platform-release/manifest.node-test.ts
```

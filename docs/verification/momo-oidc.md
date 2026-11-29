# MoMo enterprise sign-in and workspace authorization

Use only the isolated launcher. It creates an owner-labeled PostgreSQL container, a mail sink, a temporary home, and fresh loopback listeners. The browser opens new contexts and blocks requests outside the fixture origins. No production IdP, user data, model account or payment service participates.

Build the production console, then launch the fixture directly so Ctrl-C reaches its resource owner:

```sh
pnpm --filter @momo/console build
OMB_VERIFY_PLAYWRIGHT=/absolute/path/to/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/path/to/installed/chromium \
node --experimental-strip-types scripts/platform-console/oidc-fixture.ts
```

Requires Node 24+, Docker, OpenSSL and the existing fake engine fixture dependencies. Omit the overrides if Playwright and its Chromium are available through the default lookup. The launcher owns the browser child and supplies an exact fixture receipt over IPC; `oidc-browser-qa.mjs` does not accept a caller-supplied external URL. The certificate and private key are temporary; Node trusts the fixture certificate only in the owned runtime process, and the browser is confined to its recorded loopback origins. The issuer backchannel uses injected loopback HTTP fixture transport. Production provider config independently enforces HTTPS.

Run the platform protocol, persistence and HTTP checks, including a two-process callback race, and the built console proxy checks:

```sh
pnpm platform:check
pnpm console:check
pnpm --filter @momo/platform exec node --experimental-strip-types --test --test-concurrency=1 \
  test/oidc-client.test.ts test/oidc-repository.test.ts test/oidc-http.test.ts
pnpm --filter @momo/console exec node --experimental-strip-types --test test/oidc.test.ts
pnpm --filter @momo/console test:proxy
```

| Evidence | Verify |
| --- | --- |
| Config and activation | Unconfigured keeps OTP available. Invalid provider config, unapproved endpoints, wrong Host/Origin and untrusted proxy headers are rejected. Only a fresh OTP owner can enable a provider. |
| Protocol and key rotation | Verify issuer, client, token claims, PKCE, nonce and ID token signature. Rotated signing key succeeds; missing, unknown and invalid signatures or unavailable discovery/JWKS fail. |
| State and replay | Only the browser-bound callback consumes a flow; wrong browser and duplicate parameters cannot advance it. Expired flow gives 400 with no token request. Two independent platform processes consuming one flow result in one exchange. |
| Identity and tenant isolation | An existing member first links via verified OTP and IdP reauthentication. One MoMo user may explicitly link separate Alpha and Beta issuers with independent keys; the cookie from either issuer lists only that organization. Unknown subjects and unverified email do not create a link. |
| HTTPS cookie and UI | Start issues a host-only `Secure`, `HttpOnly`, `SameSite=Lax` binding limited to callback paths and five minutes. Cross-site navigation sends it; callback clears it and issues the separate secure account cookie on success, never a browser-visible bearer. Cancellation shows the fixed login message without provider text. |
| Independent workspace grant | Enterprise login alone denies workspace approval. Grant the member explicitly through the workspace operator, complete v1 handoff and run a turn with the fake engine. Console sign-out deletes its own cookie and stops new approvals while the prior workspace grant remains usable. |
| Revocation and rollback | Remove the Alpha member through the owner API, then verify the old Alpha console and runtime sessions fail, a quiet SSE connection closes within 15 seconds, and the Beta session remains valid. The suites also cover disable, unlink, re-enable and ordinary OTP continuity. |

The launcher writes `browser-checks.json`, owned process/listener/container cleanup records in `resources.json`, and screenshots with the synthetic account email masked. Retain no callback query, proof material, cookies, keys or credentials. The fixture runtime invokes the C2 adapter and a real fake-engine turn; its running-readiness marker is injected only after the fixture's authenticated readiness probe. It does not prove production C3 snapshot application, Linux fleet readiness or actual IdP rollout. Use the [runtime verification](momo-runtime-platform.md) for those separate boundaries and the [OIDC runbook](../../apps/platform/README.md#企业登录oidc) for operator setup and rollback.

On November 22, 2026, all ten Chromium scenarios passed on the built Nuxt console. The revoked stream closed in 2,894 ms; both old Alpha sessions failed and the independent Beta session remained active. There were zero page errors and zero unexpected browser destinations. The fixture's nine loopback ports, five tracked process IDs, temporary home, and PostgreSQL container were checked after cleanup. Local evidence: `/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-oidc-fixture-cxVxz8/`.

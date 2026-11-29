# MoMo Cloud home backend verification

H1/H2 cover operator registration, machine identity leases, team roster reads and model supply. User pairing, runtime integration and browser acceptance remain H3 onward. These tests do not qualify Fleet lifecycle or remove any enterprise-replacement release gate.

Run only the owned fixtures:

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test --test-concurrency=1 test/cloud-home-model-access.test.ts test/model-bridge.test.ts test/model-bridge-stream.test.ts
pnpm --filter @momo/platform exec node --experimental-strip-types --test --test-concurrency=1 test/cloud-home-machines.test.ts test/model-access.test.ts test/runtime-credentials.test.ts test/runtime-revocation.test.ts
pnpm platform:check
```

The fixture creates a temporary PostgreSQL database, loopback platform listener, synthetic verified accounts and a separately owned native gateway/fake supplier. It requires the existing accepted gateway fixture binary checked by SHA-256 `42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203`; no arbitrary executable or live gateway is substituted. Cloud tests use native personal/team wallets and synthetic funding. A4 stream regressions additionally own their temporary Redis container. Each fixture records ports, PIDs and exact container IDs in its printed evidence directory and closes only those resources. Do not run mutations against a user's desktop, production account, merchant or supplier.

## Contract boundaries

- `POST /api/cloud/momo/v1/self` requires a matching `mch_` machine credential and exactly `{machineId,role,publicOrigin,teamId}`. Body and header ownership/wallet overrides are refused. The real server checks the raw target and enforces a 16 KiB body limit before dispatch.
- A valid machine receives its identity even when its model status is unconfigured, inactive, pending or unavailable. The lease is at most 60 seconds and never outlives machine authority. A non-ready reply clears the model relay deadline.
- Ready replies include a catalog intersected with the native wallet's current catalog and a `mchm_` token. The token is encrypted in storage with binding/generation/model-epoch context and reused across ordinary polls. It lasts at most 20 minutes and refreshes below 60 seconds remaining. Native key renewal can retain the healthy token while updating its credential association after confirmed revocation of the previous key.
- `POST /api/cloud/momo/v1/self/roster` additionally takes up to 50 distinct platform user IDs, generation and access epoch. It is team-only and returns current verified members' roles/membership versions or `null`. Stale epochs are rejected.
- Fixed relay suffixes are `/anthropic/v1/messages`, `/openai/v1/responses` and `/openrouter/v1/chat/completions` under `/api/cloud/momo/v1/gateway/:machineId`. No count-tokens route is claimed. Encoded/extra/query paths do not expand this list.
- Every relay rechecks binding identity, machine expiry, generation, model epoch, current lease, server-selected account, current assignment, bearer, native credential and native whitelist. Native keys never enter self responses. Machine, model, account, desktop, workspace, install and pairing credentials remain separate purposes.
- The existing A3 worker owns immutable native create requests, encrypted persistence, ACK, retries and revoke confirmation. An old generation remains fenced during response loss or revoke 503; replacement publication waits for native cleanup. New API remains the sole wallet/debit authority.

## Evidence covered

Cloud tests cover real personal/team quota changes with zero fake-supplier calls on invalid requests; fixed protocol routing including streaming; machine identity during native failure; current verified roster and member-change fencing; expired lease/machine and token refresh; inactive wallet and native quota exhaustion; stale catalog results after concurrent member changes; typed database-unavailable responses; and raw-target/body bounds.

The same native recovery helper runs seven create/delivery/persistence/ACK faults against a Cloud personal wallet. A separate test exits two actual worker processes after native creation and after ciphertext persistence before ACK, then starts two competing recovery processes. It checks one native key, one ready credential and acknowledged delivery without logging key material. Existing desktop/workspace A3 and A4 suites remain regression gates.

Passing these backend checks does not establish signed pairing, runtime provider reload, UI behavior, complete commercial Cloud provisioning or production readiness.

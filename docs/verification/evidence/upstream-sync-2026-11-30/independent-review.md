# Independent compatibility review — OpenMausBot v0.1.187

## Verdicts

- **SPEC: PASS for the reviewed compatibility integration.** Incoming v0.1.187 functionality is connected while the existing MoMo brand, account/model path, manually selected release policy and authorization boundaries remain in place.
- **QUALITY: PASS for source review and the recorded build/scoped verification.** No important defect introduced by this integration was established in the reviewed changes. This is not whole-product, enterprise, operating-system or production qualification; the parent-owned final isolated account flow remains its own delivery gate.

## Candidate and method

Reviewed the working candidate on `codex/upstream-v0.1.187`: MoMo checkpoint `3fc17baa5`, upstream `238f2c67eae3018c17ee4ac2431f7a818d279fff`, imported base `b13b13a92`. Read the preservation inventory and implementer reports, then independently compared selected sensitive sources with both upstream and the MoMo checkpoint. Review covered Electron main/preload/Cloud account and App-link identity; server startup/runtime capabilities, model and pairing integration; license loading; announcements and gallery sources; server packaging; fixed-image install policy; the new local-archive npm updater; release and Windows packaging jobs; and What's New/AppNotices behavior. Source was checked directly where the saved diff preceded final locale edits. No services, live accounts, daily application data, production updates or real credentials were used. No passed suite was rerun by this reviewer.

## Important preservation checks

- `electron/main.mjs:802` retains the MoMo account main client. The runtime-ready/unavailable, receive/reject and startup hooks still connect it to the private utility-process model path. `electron/main.mjs:2574` registers its IPC behind the existing local workspace sender guard. Preload exposes the MoMo account interface only with its explicit launch flag and keeps it out of the remote-safe bridge.
- MoMo application identity and `momobot://` launcher generation are consistent between Electron branding, builder metadata and the new local App installer. Legacy App links can be parsed without registering or selecting the upstream app identity. The new boot/compile-cache entry is retained.
- Desktop upstream auto-update startup remains disconnected and packaging has no update feed. The default server update dependencies still expose no release runner. New release notes and announcements require explicit configured endpoints; new team pictures follow the configured repository and use the complete source URL as the cache key.
- `deploy/update-npm.sh` requires a fixed version, local regular archive and matching SHA-256 before stopping any service. Its MoMo package/bin checks match `scripts/build-npm-package.mjs`. Existing stopped snapshot, cgroup/data identity checks and recovery flow remain. It targets the documented `momobot.service`, not the deployed personal archive service.
- The upstream license-file/hot-refresh implementation is retained with entitlement registration and signature validation; no local entitlement bypass was introduced. The single existing serialized hosted-session revalidation loop is retained.
- Budget, New API/personal model policy and enrollment membership paths remain present. Existing enterprise/platform mode separation is retained. What's New keeps Apps/Publish/Together guidance while checkout links require MoMo configuration and upstream commercial promotions remain disabled.

## Recorded verification inspected

`typecheck.log`, `lint.log`, `build-server.log`, `build.log` and `packaged-smoke.log` record successful type checks, lint, UI/server builds and real isolated packaged-server startup, proxy resolution, starter Apps, encrypted backup, trust gate and desktop compile-cache checks. `platform-check.log` records platform/runtime type checks. Scoped server/desktop/App-install/deployment reports identify the actual affected suites and their corrected reruns. The older root locale failure is superseded by `locales-final-tests.log`, which passes with the three added account-interruption translations. The build emits bundle-size warnings; these are not a failed compatibility gate.

## Limits and follow-up boundaries

- Final parent-owned same-candidate isolated desktop account/model flow was still being completed when this review was written. This report does not claim that flow passed.
- The new npm upgrade/rollback fixture has argument checks and syntax coverage but has not run in a disposable Linux systemd VM. No production upgrade acceptance is claimed.
- Packaged desktop signing/install/OS encryption, real SMTP, licensed enterprise identity flow and previously blocked C2/payment P1 operations remain unqualified or deferred; this integration does not change their status.
- A hosted enterprise readiness guard at `server/index.ts:1625` also exists in `3fc17baa5`; it is not an integration regression. A future licensed enterprise qualification should include that mode rather than inferring it from personal-mode checks.

No source changes were made by this reviewer. Only this review artifact was written.

## Addendum — final desktop content inspector adaptation

Reviewed only the final working-tree changes in `scripts/platform-release/desktop-content-check.mjs` and `desktop-content.node-test.mjs`, plus `desktop-inspector-report.md` and the recorded `desktop-inspector-tests.log` (16 passed, 0 failed, 0 skipped). **SPEC PASS; QUALITY PASS.** No important defect or weakened existing content check was found. The required metadata entry changes from direct main to the actual upstream boot entry; main remains a required nonempty file, and boot/cache helper presence, cache imports and cache-before-main ordering are additional requirements. Orca's license notice is added without removing any prior notice. Existing ASAR path/size/link/inventory checks, asset identity/stability, bundle brand/scheme/version checks, renderer/server inspection and license checks are unchanged. The disposable fixture uses the real current boot/helper and includes negative cases for each new requirement. Regex checks remain content assertions rather than execution or signing proof, consistent with the inspector's explicit limitations. No tests were rerun and no product source was changed by this reviewer. The parent's later final account/New API/Electron UI and packaged-smoke passes supersede the earlier pending-flow note; this addendum does not claim independent execution of those flows or OS/enterprise qualification.

## Addendum — exclude the upstream installer test fixture from desktop packaging

Read-only review confirms the single added `electron-builder.yml` exclusion, `!electron/app-install-test-fixture.mjs`, is necessary and appropriately narrow. The recorded actual candidate inspection rejected that exact ASAR file; it contains a fake in-memory filesystem and platform installer fixture, and its only source importers are the already excluded `app-install-desktop.node-test.mjs` and `app-install.node-test.mjs`. No product dependency on this test helper was found. Product installer modules remain included. The existing candidate inspector's refusal of test resources remains intact; no runtime, authentication, model, content-check or authorization behavior changes. **SPEC PASS; QUALITY PASS.** No important defect was found in this packaging-only change. Repackaging/content inspection is parent-owned; no tests or passed account flow were rerun by this reviewer.

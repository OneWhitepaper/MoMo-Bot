# MoMo Platform Foundation Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development to implement and review each independently owned task. Track verified results below; the architecture specification remains authoritative.

**Goal:** Establish the real Nuxt UI console, authenticated PostgreSQL platform service and reproducible New API isolation fixture required for the complete enterprise replacement.

**Architecture:** The console consumes the MoMo platform API through a same-origin proxy. Better Auth owns the platform identity; organization-scoped metadata lives in PostgreSQL. New API runs separately against synthetic upstreams for the initial contract qualification.

**Tech Stack:** Node 24, pnpm 10.33, TypeScript, PostgreSQL, Better Auth 1.7.7, Nuxt 4, Nuxt UI 4.13, Vue 3, fixed New API baseline.

**Spec:** `docs/superpowers/specs/2026-11-21-momo-platform-enterprise-replacement-design.md`.

## Global Constraints

- Work on the user-prepared `codex/next-task` branch; preserve existing desktop data and applications.
- No live model keys, balances, payment events, email recipients or workspace mutations in verification.
- New frontend and backend packages must not change desktop packaging dependencies.
- Follow `AGENTS.md`, `DESIGN.md` for existing UI, and `docs/verification/README.md` for server behavior.
- Money travels as decimal strings; unavailable gateway data must not appear as confirmed zero.
- No deletion of `enterprise/` until all replacement acceptance cases pass.
- New API source and its license remain in a separate checkout; the MoMo repository contains adapters and fixtures.

## Task 1: Shared API contracts and workspace integration

**Files:** `packages/platform-contracts/package.json`, `packages/platform-contracts/src/index.ts`, `pnpm-workspace.yaml`, root `package.json` and `pnpm-lock.yaml`.

**Produces:** `PlatformSession`, `OrganizationSummary`, `OverviewResponse`, `WorkspaceSummary`, `InstallationSummary`, member/invitation list DTOs and a structured error body.

- [x] Add a types-only package with no UI/runtime framework dependency.
- [x] Register the independent console/platform workspaces, install their pinned dependencies and verify both import the same DTOs.
- [x] Keep the root desktop build scope unchanged; add separate platform/console commands.

## Task 2: Persistent identity and organization API

**Files:** `apps/platform/package.json`, `apps/platform/src/`, `apps/platform/migrations/`, `apps/platform/test/`, `apps/platform/README.md`.

**Consumes:** Shared DTOs. **Produces:** `/api/auth/*`, `/api/platform/v1/session`, organizations, memberships, invitations, workspace/device metadata and an overview with explicit gateway availability.

- [x] Write HTTP tests against an isolated PostgreSQL container before implementing behavior.
- [x] Migrate authentication and platform tables with an explicit migration version.
- [x] Implement email OTP via a mail transport; keep verification codes out of production responses and logs.
- [x] Implement organization creation, ownership, invitations, acceptance and role changes with transaction-safe last-owner protection.
- [x] Enforce organization/resource scope on every API route and reject cross-tenant IDs.
- [x] Register workspace metadata as `registered`, not `running`; add device ownership and revocation.
- [x] Verify a fresh migration, sign-in, persistence, replay/expiry, cross-organization refusals and safe unavailable gateway responses.

## Task 3: Nuxt UI control console

**Files:** `apps/console/` only; root integration belongs to Task 1.

**Consumes:** Real platform authentication and shared DTOs. **Produces:** Login, organization creation/switching, overview, members, devices, workspaces and truthful model/billing states.

- [x] Adapt Nuxt UI Dashboard components with MoMo assets and original license attribution.
- [x] Proxy API traffic to a configured platform origin without putting backend credentials in public runtime config.
- [x] Implement OTP sign-in, sign-out and expired-session navigation.
- [x] Implement first-organization creation, selection and subsequent API scoping.
- [x] Wire member invitation and workspace operations to actual endpoints; show pending/error states and prevent duplicate submissions.
- [x] Render honest empty/unavailable states where the gateway is not connected; do not show demo usage as customer data.
- [x] Run type checking and production build, then exercise the user flow in a disposable browser session at desktop and narrow widths.

## Task 4: Real New API isolation fixture

**Files:** `deploy/gateway/`, `scripts/platform-gateway/`, `docs/verification/momo-model-gateway.md`.

**Produces:** Reproducible, fixed-version New API test deployment and evidence for native endpoint, authorization and accounting capabilities.

- [x] Pin the baseline source/image and verify available version metadata.
- [x] Start a uniquely named disposable gateway with private data and only synthetic provider credentials.
- [x] Create two test wallet identities and scoped keys; test cross-wallet access refusal and key revocation.
- [x] Serve synthetic Chat, Responses and Messages upstreams, including stream usage and cancellation cases.
- [x] Record observed usage and actual protocol limitations; do not mark unimplemented internal-management extensions as complete.
- [x] Ensure cleanup targets only fixture-owned containers, child processes and directories.

## Task 5: Review and integrated acceptance

**Files:** Fixture evidence and verification docs; fixes remain in their owning modules.

- [x] Review auth, resource scoping, secret handling, checkout boundaries and same-origin proxy behavior.
- [x] Run backend HTTP tests, frontend typecheck/build and root checks affected by workspace changes.
- [x] Launch an isolated platform database, mail sink, API and console; verify login, create organization, invite/member flows, create workspace metadata, persistence and sign-out.
- [x] Run the real gateway qualification independently; integrate only capabilities its fixed baseline proves.
- [x] Record which architecture acceptance IDs have evidence and which still require later runtime, gateway-extension, payment or Linux-fleet work.

## Execution record

- Ruling: use the existing user-created feature branch; no additional checkout is needed for these separately owned new directories.
- Ruling: frontend placeholder metrics and success-only buttons are prohibited; unconfigured dependencies return unavailable states until their adapters pass qualification.
- Ruling: fixture baseline validation and business/console scaffolding can proceed concurrently; production gateway binding remains dependent on the P0 findings.
- The complete architecture remains in progress until its E1–E6 and N1 acceptance criteria are satisfied; this foundation plan does not redefine those criteria.

# MoMo gateway management implementation

**Authority:** `docs/superpowers/specs/2026-11-21-momo-platform-enterprise-replacement-design.md`, sections 7–9. This plan implements the account/key/read side of P0/P2. Payment provider orchestration remains a separate task; no successful checkout is fabricated.

**Repositories:** MoMo platform at `/Users/zizimutou/Protect/MoMo-bot`; independently maintained New API checkout at `/Users/zizimutou/Protect/MoMo-gateway`, baseline `c9c6da2786b6a0912215127e78e28fbc6650c85f`, branch `codex/momo-management`. No source copy into the MoMo Apache tree and no remote publication.

## Binding requirements

- Gateway is the sole authority for model balances and consumption. No MoMo balance debit or direct cross-service database writes.
- A platform-generated immutable billing-account ID maps to exactly one ordinary gateway wallet. Personal and organization wallets have different IDs.
- New API management routes are disabled by default and exposed on a separate private listener, with a dedicated service identity. They are not registered on the public model or console listener.
- Require exact scopes, constant-time service credential comparison, bounded bodies, no secret-bearing logs, and sanitized errors. Plain HTTP is permitted only on loopback; other private deployments require TLS termination or an authenticated private transport documented by the operator.
- Resource creation and operation result are committed in the same gateway database transaction. Same operation ID with a different canonical request returns a conflict. Concurrent replay returns the same resource ID.
- Creating a key returns metadata. A separate delivery endpoint binds the operation to the authenticated service and initiating platform user. AES-GCM encrypted secret retention lasts at most five minutes; delivery acknowledgement erases it. General operation reads never include key plaintext or ciphertext.
- Expired undelivered keys are revoked before any replacement is issued. Revocation is reported confirmed only after native cache invalidation succeeds; cache failure remains retryable and must not be reported as success.
- Model keys are restricted to validated models, wallet, expiration and quota. Workspace/member/device binding is recorded and enforced by the MoMo bridge, not trusted from customer metadata.
- Follow each repository's AGENTS.md. Gateway database changes require real SQLite/MySQL/PostgreSQL fresh and repeated migration tests, including upgrading a baseline database. All verification uses disposable databases, synthetic accounts and fake upstreams.
- Native relay semantics, pricing and accounting stay in New API. No duplicated gateway retry or settlement implementation.

## Task 1: Restricted New API management extension

**Owner/files:** separate gateway checkout, new focused model/controller/router files, minimal startup wiring and one consolidated integration test file. Preserve upstream identifiers, licenses and notices. Do not edit its frontend.

1. Read root AGENTS.md, `.agents/rules/billing.md` and applicable official OWASP authentication/session/REST guidance before implementation. Record tested controls rather than asserting blanket compliance.
2. Define `/internal/momo/v1/` wire DTOs in the extension with versioned error codes and string quota values. Add a stable operation table, immutable external-account mapping and key ownership/delivery records.
3. Implement ordinary wallet creation/lookup, preventing signup bonuses from being credited accidentally. Reuse native user insertion within the same transaction and explicitly establish the wallet's intended starting quota.
4. Implement scoped key creation, metadata listing, operation status, creator-bound short-lived delivery, delivery acknowledgement and revocation. No customer-password storage or browser-session impersonation.
5. Read native wallet, allowed models and consume logs with bounded pagination. Return the configured quota conversion explicitly; do not equate quota units with dollars or treat channel purchase cost as known.
6. Register the private management listener only after native database initialization and schema migration. Invalid or partial management configuration fails startup. Add orderly shutdown.
7. Write focused tests first for authorization, idempotency/replay/conflict, cross-wallet IDs, creation rollback, response loss/restart, delivery creator/expiry/ack, cached revocation and sanitized metadata. Validate migrations and behavior against three real database engines.

**Completion:** source builds; the management extension runs against the pinned gateway; all scoped failure cases have evidence. Payment/order endpoints are not claimed by this task.

## Task 2: Platform bindings and adapter

**Owner/files:** `apps/platform/src/new-api-gateway.ts`, platform database migrations/routes/config, shared contracts and focused platform HTTP tests.

1. Add platform billing accounts and immutable gateway bindings. Organization creation can create local billing metadata; actual gateway activation is an explicit, authorized operation, never a side effect of reading overview.
2. Persist operation IDs and desired resources before dispatch; reconcile an unknown response by querying that same operation. Do not generate a fresh operation merely because a request timed out.
3. Implement the existing injectable GatewayClient using the validated internal contract. Keep configured-but-unreachable distinct from a confirmed empty wallet; cache displays carry source/time if introduced.
4. Add authorized activation, personal/organization wallet selection, key create/deliver/ack/revoke/list and paginated usage. Scope every request by the signed-in user and billing account membership; customer-provided gateway IDs are never trusted.
5. Keep transport/service credentials server-side. Browser key delivery is available only for the initiating user, with no-store responses; runtime keys never use browser delivery.
6. Ensure exports distinguish settled gateway usage from runtime estimates and avoid CSV formulas. Never sum floating-point currency values.
7. Exercise the adapter against the actual extension with two wallets, synthetic model calls and failure injection. No real API channels, payment events or funds.

## Task 3: Console model-service flow

**Owner/files:** `apps/console/` and shared DTOs coordinated with Task 2.

1. Replace unavailable states only when the adapter returns verified data. Add explicit activation and actionable connection failures.
2. Display personal versus organization wallet clearly, with decimal balances, available model list and actual gateway consumption.
3. Implement key creation/delivery once, copy acknowledgement, masked list and revocation; keep secrets out of persistent browser storage, URL parameters and toast text.
4. Give stale, pending reconciliation and revoked states distinct UI. Keep payments visibly unavailable until native checkout orchestration is implemented and tested.
5. Run typecheck/build and the integrated fixture in isolated browser contexts at desktop and mobile widths.

## Task 4: Integration review and evidence

- Review service authorization, database atomicity, operation recovery, precise quota conversion and secret lifetime independently.
- Run the native gateway fixture and extension fixture separately; preserve the distinction between their evidence.
- Verify relay success/failure with two billing accounts, key revocation across configured gateway instances, and accounting after disconnect/cancel.
- Record exact pinned gateway commit, database versions, test commands, evidence paths and outstanding payment/runtime work.
- Do not remove enterprise or claim A09/A10 fully satisfied until the required runtime modes, protocols and failure cases are all verified.

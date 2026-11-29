# MoMo Fleet Replacement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve every E2 fleet operation with platform authorization, durable host jobs, immutable tenant reservations and sequential upgrades from verified MoMo releases, then prove the result on disposable Linux.

**Architecture:** PostgreSQL owns platform authorization, workspace-to-host assignments and the dispatch outbox; the Linux host owns the actual OS identities and a durable execution journal. An unprivileged host connector retrieves bounded structured jobs over authenticated HTTPS and forwards them to the existing root agent's private Unix socket. Both the agent and direct maintenance CLI enter the same Linux `flock` worker before reading, planning or changing host state; per-workspace release paths permit a restart and health check before the next workspace changes.

**Tech Stack:** Node 24+, TypeScript, pnpm 10.33.0, PostgreSQL, existing Better Auth, Nuxt 4/Vue 3/Nuxt UI 4, Linux systemd/util-linux/nftables/Caddy, existing `tar` dependency.

**Spec:** `docs/superpowers/specs/2026-11-21-momo-platform-enterprise-replacement-design.md`, especially E2, §5.2, §6.2, P5, A06 and the fleet portion of A15. Runtime prerequisite: `docs/superpowers/plans/2026-11-21-momo-runtime-platform.md`.

## Global Constraints

The following requirements are copied from the authority specification:

- “优先保留现有 Linux fleet 的 OS 用户、systemd、Caddy、nftables 和 Unix socket 边界。平台下发结构化操作，主机执行器不得接受任意 shell 文本。”
- “同一主机由一个任务执行者协调变更。直接 CLI 维护与代理任务互斥，不能声称现有 fleet 已有跨进程锁。”
- “创建中的 `provisioning`、失败的 `error`、保留数据的 `retained` 均作为可见状态保留。”
- “`keepData` 删除必须保留原账号 UID、目录、端口预留及隔离边界，防止旧数据归属被新租户复用。”
- “本次必须改为 MoMo 自有发行源、明确版本及产物摘要；每个工作区重启并通过健康检查后再处理下一个，失败停止并保留恢复记录。”
- “升级由运营者明确触发，不重新启用上游自动更新，也不能在手动升级时重新装回上游包。”
- “组织管理员不能管理主机代理或其他组织，成员不能因知道 workspace ID 而获取其密钥与日志。”
- “所有服务器和会话验证遵循 `docs/verification/README.md`：使用独立 fixture、临时 HOME/数据目录、明确端口和假引擎/假模型服务。”
- “真实 fleet 隔离单独使用可销毁 Linux 环境。单元测试、页面截图或 mock executor 通过，不能替代 OS 权限、重启与恢复验收。”

Additional execution constraints:

- Read `AGENTS.md` and more specific instructions before edits; retain the comment policy. Do not read, import or copy restricted enterprise implementation.
- Preserve the current MoMo identity, private package and data locations. Existing `openmausbot` service/path/wire identifiers are compatibility data, not permission to install an upstream package.
- This document is a plan, not deployment evidence. Its creation starts no service, installs nothing and changes no live data. Execution must continue in the user-authorized checkout or an isolated worktree without overwriting existing work.
- Do not delete `enterprise/`, publish a release, commit, push or deploy as part of this planning task. Later repository checkpoints follow the execution session's authorization.
- Runtime and fleet plans share `server/index.ts`, `apps/platform/src/server.ts`, contracts and migrations. Integrate those files serially after runtime C1–C3; reserve `0009_fleet.sql` after runtime's `0004`–`0008`. If numbering changes before execution, renumber the unapplied fleet migration once, never rewrite an applied migration.
- Fleet A15 covers job restart, workspace backup/restore and upgrade recovery. Payment/order reconciliation remains a separate acceptance obligation.

---

## Current evidence and prerequisite gates

Read-only audit on 2026-11-21, branch `codex/next-task`:

| Existing boundary | Verified source | Consequence for implementation |
| --- | --- | --- |
| OS-user planning, systemd sandbox, loopback nftables rules, Caddy sites | `server/fleet.ts` | Reuse the planners; retain tenant I/O privilege dropping in `server/fleet-cli.ts`. |
| Serialized mutations only inside one agent process | `server/fleet-agent.ts`, `docs/verification/fleet.md` | Add a real host lock shared with CLI before claiming serialization. |
| `keepData` preserves account, home, slug, ports and fence | `deletePlan()` | Add numeric UID/GID checks and a supported retained purge/recovery path; do not simplify to deleting a registry row. |
| Upgrade installs `openmausbot@latest`; all restart steps precede health steps | `upgradePlan()` | Replace installation and execution, including per-workspace release selection. A global mutable executable cannot prove a rolling upgrade. |
| Registry v1 has no stable platform UUID, numeric identity, operation ID or release | `FleetRegistry`, `FleetWorkspace` | Migrate only after reconciling actual accounts and paths under the host lock. |
| Usage is a bounded, unprivileged current-month aggregate; unsafe reads return unavailable/null | `workspaceUsage()`, `TENANT_IO` | Preserve this privacy boundary. Tenant ledgers remain self-reported runtime cost, not settled gateway billing. |
| `/api/fleet` is still an entitlement-gated socket proxy | `server/routes/status.ts` | Replace its normal gate through the runtime capability contract and preserve an explicitly configured operator path. Never expose the root socket to a normal organization workspace. |
| Workspace registration is real but does not provision a server | `apps/platform/src/workspaces.ts`, console `workspaces.vue` | Keep registration truthful; provision via explicit operator jobs. Existing workspace UUID and organization ID remain authoritative. |
| Status already includes registered/provisioning/running/suspended/error/retained | `packages/platform-contracts/src/index.ts` | Reuse these states; add only `deleted` for completed purge tombstones. Job status is separate from workspace status. |
| Private MoMo CLI packaging exists but installs external native dependencies | `scripts/build-npm-package.mjs` | A fleet release must vendor pinned production dependencies in its Linux artifact; target hosts must not resolve npm dependencies during upgrade. |

The narrowed F2 store source boundary is observational only. New-code legacy writer ingress refuses before effects; old processes and queued writers are not proven retired. The zero-argument inspector, direct native builder, explicit target packaging and allocator-owned fixture passed scoped independent source review. Portable evidence covers91 unique classification/refusal assertions, and a narrow noEmit typecheck passed for16 project files. Actual allocation ambiguity recovery and the corrected native build/31-case Node26 Linux arm64 run passed; an independent three-case primitive run and a separate six-case fixed Node24.19.0 image run also passed with exact-ID cleanup. These are distinct frozen candidates and do not form one combined full-coverage run. Prior failures remain retained. See `docs/verification/momo-fleet-store.md` for exact artifact slots, limits and remaining coverage. Node24's other scenarios, full primitive boundaries, durable installation/parent-link admission and predecessor termination remain open; no source change or acquired flock grants recovery/write/readiness authority. Production supplier, Fleet503 and C3/P1/G5 remain gated.

Runtime prerequisite contracts, owned by the runtime plan:

1. C1: `workspaceRoleFor(db, userId, workspaceId): Promise<'admin' | 'member' | null>`, `momo_workspace_members`, and the A1-created `momo_runtime_bindings` with stable workspace UUID, exact public origin and one active binding. Fleet calls C1's `setWorkspaceMember(db, actor, workspaceId, userId, role)` and `revokeWorkspaceAccess(db, workspaceId, reason)` inside the caller transaction; the latter accepts `suspended | deleted | binding_rotated` and records grant/bearer invalidation plus persistent revocation jobs.
2. C1/C2: independent hosted v1 consume/check, member removal/demotion invalidation, platform failure denial and bounded quiet-stream revocation. These are tested without loading restricted code.
3. C3: purpose-limited `momo_runtime_` credential and `GET /api/platform/v1/runtime/self`, returning version 1, binding ID, workspace UUID, slug, exact public origin, revision, expiry and settings. Its `models.token` is a scoped `omb_workspace_` credential, never a New API administrative key.
4. C3: `/api/health/hosted` returns 200 only when hosted configuration, portal membership authority, adapter and current authorization are ready, preserving hosted contract v1. A plain `/api/health` 200 is insufficient.
5. Provisioning must bootstrap: C1/C3 allow the correctly bound service to read `runtime/self` while `registered`, `provisioning` or `running`; suspended/error/retained/deleted states refuse. Hosted capability readiness may succeed before running, while human handoff and model access remain closed until activation. Assert this distinction before fleet integration; never set `running` early to break a readiness deadlock. Resume explicitly moves a validated assignment to `provisioning` before preparing a fresh binding, without granting human/model access. A3 preparation is permitted before activation, but fleet activation does not require model forwarding, a ready native credential or a paid wallet.
6. Fleet does not invent a second membership store, enterprise feature provider or running-model-key lifecycle. Task 5 exports a narrow service adapter around C1/C3, including suspension and resumption, and tests it with the runtime's actual services.

Execution may build independent pure planners and fixtures before these prerequisites; do not activate fleet capability, mark provisioned workspaces running or claim E2/A06 before the combined gate passes.

## File and responsibility map

| Files | Responsibility |
| --- | --- |
| `packages/platform-contracts/src/fleet.ts`, `src/index.ts` | Browser-safe workspace/job/host DTOs; structured action names and release metadata. |
| `server/fleet-registry.ts`, `fleet-registry.test.ts` | Registry v2 validation, v1 import, immutable identity and release assignments. |
| `server/fleet-lock.ts`, `fleet-worker.ts`, `fleet-lock.test.ts` | One Linux flock execution entry used by agent and CLI. |
| `server/fleet-journal.ts`, `fleet-journal.test.ts` | Durable operation records, input digest, checkpoints and recovery decisions. |
| `server/fleet-release.ts`, `fleet-release.test.ts`, `fleet-health.ts`, `fleet-health.test.ts` | Verified artifact staging, exact release health and rollback qualification. |
| `server/fleet-upgrade.ts`, `fleet-upgrade.test.ts` | Restart/health/checkpoint sequence for one workspace at a time. |
| `server/fleet.ts`, `fleet-cli.ts`, `fleet-agent.ts`, `fleet-client.ts`, existing tests | Existing OS operations, ingress adapters and compatible maintenance commands. |
| `server/fleet-connector.ts`, `fleet-connector.test.ts` | Unprivileged outbound host dispatch client, host credential and acknowledgements. |
| `apps/platform/migrations/0009_fleet.sql` | Host/operator/assignment/job/outbox/event persistence and tenant constraints. |
| `apps/platform/src/fleet-{authorization,hosts,jobs,routes,dispatch,runtime}.ts` | Authorization, durable API, dispatch and narrow runtime integration. |
| `apps/platform/scripts/fleet-host.ts` | Bootstrap/rotate/revoke a host credential and platform operator through explicit administrative input files. |
| `apps/console/app/pages/operations/fleet.vue`, `operations/fleet/jobs/[id].vue`, `components/FleetJobStatus.vue` | Operator host/lifecycle and recovery UI. |
| `apps/console/app/pages/workspaces.vue`, `pages/workspaces/[id]/members.vue` | Organization-scoped status, usage and delegated runtime member management. |
| `scripts/fleet/build-release.mjs`, `deploy/fleet/runtime-package.json`, `runtime-package-lock.json` | Frozen, self-contained MoMo Linux release packaging. |
| `scripts/fleet/fixture.ts`, `linux-verify.ts`, `browser-qa.mjs`, `fixture.test.ts` | Owned isolated test processes/resources, browser flow and real Linux assertions. |
| `deploy/fleet/fixture/Dockerfile`, `deploy/fleet/README.md`, `docs/verification/fleet.md`, `workspaces.md`, `momo-fleet.md` | Disposable environment definition, deployment/recovery instructions and evidence boundaries. |

Do not grow `fleet.ts` into a scheduler or add orchestration to Nuxt request handlers. Extract the new focused modules above while retaining compatible re-exports used by existing tests and CLI.

## Task 1: Stable fleet identity, versioned contracts and platform storage

**Files:** Create contracts, registry module/tests and migration from the map; modify `server/fleet.ts`, `packages/platform-contracts/src/index.ts`, `apps/platform/src/workspaces.ts`, `apps/console/app/utils/platform.ts`; create `apps/platform/test/fleet-schema.test.ts`.

**Interfaces:** Consumes existing `WorkspaceSummary`, `OrganizationRole`, `momo_workspaces` and C1 runtime bindings. Produces these public contracts and host-owned identity:

```ts
export type FleetAction = 'provision' | 'suspend' | 'resume' | 'retain' | 'purge' | 'upgrade' | 'recover' | 'rollback';
export type FleetJobStatus = 'queued' | 'running' | 'recovering' | 'succeeded' | 'failed' | 'cancelled';
export interface FleetRelease {
  version: string;
  sourceCommit: string;
  buildId: string;
  architecture: 'arm64' | 'x64';
  url: string;
  sha256: string;
  bytes: number;
  dataSchema: number;
  readableSchemas: number[];
}
export interface FleetJobSummary {
  id: string;
  hostId: string;
  workspaceIds: string[];
  action: FleetAction;
  status: FleetJobStatus;
  currentWorkspaceId: string | null;
  phase: string;
  errorCode: string | null;
  canRecover: boolean;
  canRollback: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface FleetReservation {
  workspaceId: string;
  slug: string;
  unixUser: string;
  uid: number;
  gid: number;
  home: string;
  dataDir: string;
  port: number;
  webhookPort: number;
}
export interface FleetRegistryV2 {
  version: 2;
  revision: number;
  hostId: string;
  generation: string;
  recoveryRequiredJobId: string | null;
  domain: string;
  nextPort: number;
  nextUid: number;
  operator?: string;
  workspaces: Record<string, FleetWorkspace & {
    reservation: FleetReservation;
    currentRelease: FleetRelease | null;
    previousRelease: FleetRelease | null;
    activeJobId: string | null;
  }>;
  tombstones: Array<{ reservation: FleetReservation; purgedAt: string; jobId: string }>;
}
```

`FleetWorkspace` retains existing lifecycle fields. The shared package exports browser-safe `FleetRelease` and summaries; local filesystem paths/UIDs stay in server contracts and operator-only diagnostics. A workspace ID never changes its organization, host assignment, slug or reservation through an ordinary update.

- [ ] **Step 1: Add failing identity tests.** Define `migrateFleetRegistry(input: { raw: string; hostId: string; generation: string; workspaceIds: Record<string,string>; accounts: Array<{name:string;uid:number;gid:number;home:string}> }): FleetRegistryV2` and `assertSameReservation(a: FleetReservation, b: FleetReservation): void`. Use a v1 fixture with running, provisioning, error and retained entries; reject absent account snapshots for any account-created or retained entry, duplicate UIDs/ports, malformed paths and conflicting platform IDs.

```ts
it('never transfers retained data to a different numeric identity', () => {
  const original: FleetReservation = {
    workspaceId: '11111111-1111-4111-8111-111111111111', slug: 'alpha',
    unixUser: 'omb-alpha', uid: 50001, gid: 50001,
    home: '/var/lib/openmausbot/alpha', dataDir: '/var/lib/openmausbot/alpha/.openmausbot',
    port: 8810, webhookPort: 8811,
  };
  expect(() => assertSameReservation(original, { ...original, uid: 50002 })).toThrow();
  expect(() => assertSameReservation(original, { ...original, workspaceId: '22222222-2222-4222-8222-222222222222' })).toThrow();
});
```

- [ ] **Step 2: Run the new failing tests.** `pnpm exec vitest run server/fleet-registry.test.ts`; `node --experimental-strip-types --test apps/platform/test/fleet-schema.test.ts`. The database test uses `createFixtureDatabase()` and cleans up its exact container.
- [ ] **Step 3: Implement strict v2 parsing and migration.** Reject unknown schema versions, invalid integers, port values outside 1024–65535, overlapping harness/webhook ports, mismatched derived home/data paths, unsafe domains and repeated IDs. Preserve v1 account/name/home/ports exactly after `getent` reconciliation. Unmapped legacy entries stay unassigned in an import report and cannot become another tenant's instance. Write a mode-0600 v1 backup and v2 replacement with file and directory fsync under Task 2's lock. Migration is explicit `fleet migrate-registry --mapping-file <absolute-json>` with dry-run; `init --yes` must never silently migrate, reset allocations or change host generation.
- [ ] **Step 4: Add PostgreSQL constraints in `0009_fleet.sql`.** Create `momo_platform_operators(user_id PK, revoked_at)`, `momo_fleet_hosts(id PK, generation, registry_revision, recovery_job_id, name, domain, architecture, credential_hash UNIQUE, credential_revision, last_seen_at, revoked_at)`, `momo_fleet_assignments(workspace_id PK/FK, organization_id, host_id/FK, slug, reservation jsonb, deleted_at)`, `momo_fleet_jobs`, `momo_fleet_outbox(job_id UNIQUE/FK)`, and `momo_fleet_events(host_id, generation, sequence, job_id, payload)` with a unique host/generation/sequence constraint. Reuse the workspace `(id, organization_id)` UNIQUE already created by `0004_model_access.sql` and add the composite assignment FK to prevent mismatched tenant ownership; do not duplicate that constraint. Each job stores immutable canonical input digest, actor ID, request ID, affected IDs, status, attempt count, lease owner/expiry, checkpoint, typed error and timestamps. Add unique `(actor_user_id, request_id)` and one active job per host using a partial unique index for `running`/`recovering`. Scope all foreign keys so an assignment or job cannot silently change organizations. Every confirmed host registry mutation increments `revision`; a stale submitted expected revision returns conflict and requires an explicitly refreshed request, never a rewritten immutable job payload.

```sql
CREATE UNIQUE INDEX momo_fleet_one_active_host_job
ON momo_fleet_jobs(host_id)
WHERE status IN ('running', 'recovering');
CREATE UNIQUE INDEX momo_fleet_request_once
ON momo_fleet_jobs(actor_user_id, request_id);
```

Use `ON DELETE RESTRICT` for host assignments and deployment/audit history. Extend workspace status with `deleted`; ordinary lists exclude deleted entries, while operators can request tombstones. Delete completion must not leave a displayed `running` or `retained` workspace.
- [ ] **Step 5: Verify migration and review.** Repeat the same migration twice on a disposable database; assert unchanged rows and checksums, cross-organization assignment refusal and two-host same-workspace refusal. Run `pnpm platform:check` and the new registry/schema tests. Do not run mutation validation on an existing host registry.

## Task 2: One host lock and a crash-resumable execution journal

**Files:** Create `server/fleet-lock.ts`, `fleet-worker.ts`, `fleet-journal.ts` and tests; modify `server/fleet-cli.ts`, `fleet-agent.ts`, `fleet-client.ts`, `server/cli.ts`, `scripts/bundle-server.mjs`; create `server/testing/fleet-machine.ts` and `server/testing/fleet-worker-fixture.ts`.

**Interfaces:**

```ts
export interface FleetCommand {
  operationId: string;
  hostId: string;
  generation: string;
  action: FleetAction;
  workspaceIds: string[];
  expectedRevision: number;
  release?: FleetRelease;
  sourceOperationId?: string;
  seedRef?: string;
}
export interface FleetMaintenanceCommand {
  operationId: string;
  hostId: string;
  generation: string;
  action: 'init' | 'migrate-registry' | 'users' | 'providers';
  expectedRevision: number;
  localInputFile: string;
}
export type FleetHostCommand = FleetCommand | FleetMaintenanceCommand;
export interface FleetCheckpoint {
  sequence: number;
  phase: string;
  workspaceId: string | null;
  outcome: 'started' | 'confirmed' | 'unknown' | 'failed';
  at: string;
}
export interface FleetJournalRecord {
  command: FleetHostCommand;
  inputSha256: string;
  status: FleetJobStatus;
  checkpoints: FleetCheckpoint[];
  errorCode: string | null;
}
export function runLockedFleetCommand(command: FleetHostCommand, root: string): Promise<FleetJournalRecord>;
export function readFleetJournal(root: string, operationId: string): FleetJournalRecord | null;
export function reconcileFleetCommand(record: FleetJournalRecord, deps: FleetDeps): Promise<'continue' | 'complete' | 'operator_required'>;
```

`createFleetMachine(root)` in the new testing module returns `{ deps: FleetDeps, calls: string[][], failNext(verb: string): void, close(): Promise<void> }`; it records fake external commands and uses a disposable root for ordinary unit tests. `fleet-worker-fixture.ts` is a separate process fixture for lock/journal tests, never a root-host substitute.

- [ ] **Step 1: Write failing concurrency and restart cases.** Launch one worker that waits behind an explicit fixture barrier after its journal write; concurrently issue another agent mutation and a direct CLI mutation. Assert that the latter two cannot read/allocate a mutable registry before the barrier releases, then assert unique UID/port reservations and all registry entries retained. Kill only the first fixture worker's recorded PID; repeat the same operation ID and ensure already confirmed external effects are reconciled, not blindly repeated. Reusing an operation ID with a changed digest returns conflict.

```ts
it('does not replay a completed job with changed input', async () => {
  const first = await runLockedFleetCommand(command, temporaryRoot);
  expect(first.status).toBe('succeeded');
  await expect(runLockedFleetCommand({ ...command, action: 'purge' }, temporaryRoot)).rejects.toThrow(/conflict/);
  expect(readFleetJournal(temporaryRoot, command.operationId)?.inputSha256).toBe(first.inputSha256);
});
```

The fixture defines `temporaryRoot` with `mkdtemp` and `command` as a complete synthetic command. Never use `/` in this test.
- [ ] **Step 2: Run failing tests.** `pnpm exec vitest run server/fleet-lock.test.ts server/fleet-journal.test.ts`. Linux-only real `flock` cases report a named skip on macOS; portable recording-machine cases still run. A skip is not Linux acceptance.
- [ ] **Step 3: Route every mutation through the same worker.** Add a root-owned non-symlink `layout.lockFile` under `/run/openmausbot`, validate directory/file owner, mode, regular-file type and single link, and never unlink the lock during service operation. Use fixed argv:

```ts
const argv = [
  '/usr/bin/flock', '--exclusive', '--timeout', '30', '--conflict-exit-code', '75', '--no-fork',
  layout.lockFile, process.execPath, workerScript, '--request-file', requestFile,
];
```

The worker performs registry read, input/revision checks, planning, execution, journal writes and final registry update while holding the lock. Agent and direct CLI submit through this function, including init, migration, members/providers, lifecycle, upgrade and recovery. Local maintenance commands use bounded root-owned input files; their schema is unavailable to the platform's remote job endpoint. Initial init generates and journals host ID/generation before a registry exists. The direct CLI is not a second executor. The parent does not run a plan before lock acquisition. Exit 75 becomes `host_busy`; a timed-out HTTP caller does not cancel accepted work. Dry-run takes a consistent read snapshot and returns a plan revision/hash; a later real execution validates that revision. Keep reads bounded and distinguish stale list snapshots during an active job.
- [ ] **Step 4: Persist checkpoints around effects.** Before each external action, write `started`; after inspecting its postcondition, write `confirmed`. Journal files live under a mode-0700 root-owned jobs directory and use atomic replacement plus directory fsync. Reject symlinked/shared/special journal files and oversized records. Operation metadata and bounded typed error codes contain no provider key, bearer, email list, command output or tenant file content. Secret seeds are in separate root-owned 0600 files referenced by opaque ID; their contents never enter journal/API/audit output.

| Interrupted effect | Reconciliation before any retry |
| --- | --- |
| Account/group creation | `getent` must match reserved numeric UID/GID/home/shell; mismatches stop for operator recovery. |
| Config/environment/site replacement | Verify owned path and content digest; do not overwrite an unrelated file. |
| Service start/stop/restart | Read exact unit state, MainPID/InvocationID and selected release; health determines whether a restart remains needed. |
| nftables/Caddy update | Inspect installed rules/config and validate exact desired content; retry reload only after validation. |
| Account/home purge | Check exact reserved paths/account absence; unknown or mismatched residual ownership stops, never broad deletion. |
| Network acknowledgement lost | Return the existing operation record and event sequence; do not create another host operation. |

On process restart, an unresolved record changes to `recovering` and sets `recoveryRequiredJobId`; no later ordinary job on that host starts before reconciliation completes. An `operator_required` result keeps the host blocked and visible in `recovering`; only recovery/rollback referring to that source job may enter the worker. A `failed` attempt never clears the host recovery marker by itself. Recovery requests are explicit and refer to `sourceOperationId`; they do not skip a failed step just because a lease expired. Extend `FleetDeps.run(argv, options?: { timeoutMs: number; maxOutputBytes: number })` with 30-second account/nft/Caddy and 60-second systemd deadlines, a 16-KiB output ceiling and exact-child/process-group cleanup; timeout records an unknown effect and requires reconciliation before another operation. Keep the existing five-second tenant-I/O limit.
- [ ] **Step 5: Preserve compatible CLI/agent contracts.** Add `--operation-id`, `--expected-revision`, `fleet jobs`, `fleet recover <operation-id>` and `fleet rollback <operation-id>` while keeping existing verbs. Agent gets `POST /v1/jobs`, `GET /v1/jobs/:id` and bounded `GET /v1/events?after=` on the same 0660 Unix socket; legacy mutation endpoints call the same journal engine and return the job ID. Packaging includes `fleet-worker.ts` and `fleet-connector.ts` as independently bundled entry points. Run existing CLI/agent/client/filesystem tests together with the new tests and `pnpm typecheck`.

## Task 3: Verified MoMo artifacts and truly sequential upgrade/rollback

**Files:** Create release/upgrade/health modules and tests; modify `server/fleet.ts`, `fleet-cli.ts`, `server/cli.ts`, `server/routes/status.ts`, `server/index.ts`, `server/request-auth.test.ts`, `scripts/bundle-server.mjs`; create `scripts/fleet/build-release.mjs`, `deploy/fleet/runtime-package.json`, `runtime-package-lock.json`, `scripts/fleet/build-release.test.mjs`.

**Interfaces:**

```ts
export interface RuntimeReleaseIdentity {
  version: string;
  sourceCommit: string;
  buildId: string;
  artifactSha256: string;
}
export interface FleetHealth {
  release: RuntimeReleaseIdentity;
  workspaceId: string;
  workspaceSlug: string;
  bindingId: string;
}
export function stageFleetRelease(release: FleetRelease, options: { releasesDir: string; allowedOrigins: string[]; fixture?: boolean }): Promise<string>;
export function runFleetUpgrade(command: FleetCommand, deps: FleetDeps): Promise<FleetJournalRecord>;
export function checkFleetHealth(input: { port: number; credentialFile: string; expected: FleetHealth; timeoutMs: number }): Promise<boolean>;
```

- [ ] **Step 1: Write failing order, identity and artifact cases.** Use three running workspaces and one suspended workspace. Assert download/digest validation before any restart, alpha restart then alpha exact health before beta restart, failure at beta stops before gamma, and restart resumes from the existing journal rather than restarting already healthy alpha. Reject wrong digest/architecture/version, mutable URL, redirect to another origin, archive traversal, hard/symbolic links, device nodes and unexpected executable names. Hash failures must leave all selected release paths unchanged.

```ts
expect(events).toEqual([
  'release:verified',
  'alpha:release-selected', 'alpha:restart', 'alpha:health', 'alpha:confirmed',
  'beta:release-selected', 'beta:restart', 'beta:health-failed',
]);
expect(events.some(value => value.startsWith('gamma:'))).toBe(false);
expect(events.some(value => value.startsWith('suspended:'))).toBe(false);
```

- [ ] **Step 2: Run failing tests.** `pnpm exec vitest run server/fleet-release.test.ts server/fleet-upgrade.test.ts server/fleet-health.test.ts`; `node --test scripts/fleet/build-release.test.mjs`.
- [ ] **Step 3: Produce a self-contained Linux release.** Build from the MoMo checkout with its frozen pnpm lock; use `scripts/build-npm-package.mjs` for CLI/runtime/static assets, then assemble pinned native production dependencies using the checked-in `deploy/fleet/runtime-package-lock.json` and `npm ci --omit=dev --ignore-scripts` in an isolated Linux builder. Derive the packaging manifest's direct dependency versions from the frozen lock, not semver ranges. Run packaged server and native-addon smoke tests inside that builder. Include licenses, package lock, build ID, source commit and data schema compatibility; exclude restricted implementation, test secrets and build `.env` files. Archive only regular files/directories after dereferencing build-owned dependency links and verifying all resolved paths stay inside the build dependency tree.

Use a versioned MoMo-owned release path, formed from the verified repository identity:

```ts
const file = `momobot-${version}-linux-${architecture}.tar.gz`;
const url = `https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v${version}/${file}`;
```

This is the release contract to produce, not a claim that an artifact already exists. A deployment supplies an approved exact URL, version and SHA-256; no `latest`, npm package lookup, unpinned dependency install or release discovery runs on a tenant host. Download follows at most two HTTPS redirects only when every origin is in a root-owned deployment allowlist recorded with the approved release; the response cannot extend that list and no credential is forwarded. Reject private/link-local destinations in production. The artifact's initial URL must still identify the MoMo-owned repository/tag or a configured MoMo-owned release service. Fixture artifacts use an injected loopback origin and synthetic content, never a production exception.

The archive embeds version/source commit/build ID. Its external manifest records the final archive digest; the installer writes that verified digest into a root-owned installed-release record. Do not attempt to embed an archive's own final hash inside itself.
- [ ] **Step 4: Stage and select releases without global replacement.** Stream-download with byte/deadline bounds, verify declared size and SHA-256 before extraction, validate every archive member, and atomically promote a root-owned 0755 release directory at `/opt/momo/releases/<version>-<sha256>`. No install script runs. Validate immutable installed contents against the manifest before reuse. Keep current and previous releases until no active/retained record or recovery job references them. The systemd template uses the root-owned per-workspace release path from its environment/drop-in; selecting alpha's release must not change beta's executable path. Record the old release before changing the new one.
- [ ] **Step 5: Add exact health and restart sequencing.** Install a separate random `momo_fleet_health_` credential in each workspace's root-owned environment; the root runner reads it through an explicit credential file reference. Accept it only for direct loopback `GET /api/health`, compare in constant time, and never treat it as a general session, member grant or model token. Public unauthenticated `/api/health` keeps its existing minimal app discriminator. The fleet response contains UUID, slug, binding ID and root-installed release identity; check all values. Also require hosted v1 readiness from `/api/health/hosted`. Preserve `service/app: 'openmausbot'` wire discriminators where clients already depend on them; UI uses MoMo.

The runner's loop is explicit:

```ts
for (const workspaceId of command.workspaceIds) {
  await confirmPriorCheckpoint(workspaceId);
  await selectWorkspaceRelease(workspaceId, command.release);
  await restartWorkspace(workspaceId);
  await requireWorkspaceHealth(workspaceId, command.release);
  await confirmWorkspaceRelease(workspaceId);
}
```

Implement these private functions in `fleet-upgrade.ts` using Task 2's journal and existing fixed-argv executor. They respectively reconcile a previously started step, atomically select the root-owned release, invoke the exact unit restart, perform bounded identity/hosted checks, and fsync the confirmed release/checkpoint. No function dispatches the next workspace. Snapshot target IDs/order at job creation and reject invalid workspace state/revision under the host lock.
- [ ] **Step 6: Implement failure and explicit rollback.** A failed health check stops the rollout, records actual service/release state and serves a 503 site for the failed workspace. Healthy completed instances remain on their recorded release; untouched instances remain unchanged. `rollback` targets the source job's changed workspaces in reverse order, checks previous artifact availability and `readableSchemas`, then performs the same select→restart→health→checkpoint cycle. Schema-incompatible rollback returns `backup_restore_required`; do not start an old binary against newer data or resurrect old credentials. A successful rollback does not erase the failed deployment record. Test crash after restart but before confirmation, health success with acknowledgement lost, wrong release answering 200, and rollback failure before the next instance.
- [ ] **Step 7: Verify and review.** Run the new release/upgrade/health tests plus `server/fleet.test.ts`, `server/fleet-cli.test.ts`, `server/request-auth.test.ts`; run server packaging smoke in its fixture. Assert the production fleet upgrade code and generated command plan contain no `openmausbot@latest` or automatic upstream download. Removing an old string is not the acceptance evidence; the ordered runtime actions are.

## Task 4: Managed lifecycle, retained identity and Linux service boundaries

**Files:** Modify existing fleet planners/executor/agent tests; create `server/fleet-lifecycle.test.ts`; modify `server/fleet-registry.ts` and `server/fleet-journal.ts` only for lifecycle checkpoints.

**Interfaces:** Consumes `FleetReservation`, Task 2's journal and Task 3's verified release. Produces idempotent `provision`, `suspend`, `resume`, `retain`, `purge` and explicit recovery transitions. Tenant config I/O continues through `FleetDeps`' privilege-dropping helper.

- [ ] **Step 1: Write lifecycle failure tests before changes.** Cover crash after reservation, group creation, account creation, nft application, service start, Caddy reload, removal and final journal write. For `retain`, assert exact UID/GID/home/ports remain; for retained purge, assert only those resources are removed. Test malicious `seedRef`, unknown action/fields, changed workspace ID and unsafe home as errors before any command.

```ts
expect(afterRetain.reservation).toEqual(before.reservation);
expect(afterRetain.status).toBe('retained');
expect(commands).not.toContainEqual(['userdel', '--remove', 'omb-alpha']);
expect(afterRetainFence).toContain('8810, 8811');
expect(() => allocateReservedIdentity(registry, { workspaceId: otherId, slug: 'alpha' })).toThrow();
```

`allocateReservedIdentity(registry, { workspaceId, slug }): FleetReservation` is implemented in `fleet-registry.ts`; it scans both registered/reserved OS IDs and ports under the lock, applies a configured bounded UID/GID range and checks `getent` immediately before fixed-UID account creation. The fixture provides complete `before`, registry and IDs.
- [ ] **Step 2: Run failing tests.** `pnpm exec vitest run server/fleet-lifecycle.test.ts server/fleet-cli-filesystem.test.ts`.
- [ ] **Step 3: Make provisioning order enforce readiness.** Persist identity/port reservation before group/user creation; create the exact nologin account with explicit UID/GID and private home; record the OS postcondition; seed only tenant-scoped configuration through the dropped-privilege child. Write root-owned environment with C1/C3 binding/config, release and health credential. Preserve `membership=local/portal` and explicit shared Full Access policy; never seed upstream license material. Apply numeric UID nftables rules before starting the service, validate Caddy configuration before reload, and expose the workspace route only after release + hosted checks. Final host and platform activation events happen after confirmed health. Partial/error state remains visible and retains reservations/fences.
- [ ] **Step 4: Preserve and measure service boundaries.** Keep `PrivateTmp=yes`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, explicit tenant `ReadWritePaths`, memory limit support and no supplementary operator group. Add `ProtectProc=invisible`, `ProcSubset=pid`, `RestrictSUIDSGID=yes` and an empty capability bounding set if real runtime/fake-engine qualification passes; service account identity is always distinct. Add regression tests for each emitted directive and Linux tests for the resulting process behavior. Tenant UID cannot open the root agent socket, read another home/environment, signal another tenant process, use ptrace, or connect to sibling IPv4/IPv6 harness/webhook ports. Root and Caddy retain only required access. Firewall changes remain atomic within the dedicated `inet openmausbot` table and do not flush unrelated host rules. Ensure listeners bind loopback rather than relying solely on the output chain to protect externally reachable ports.
- [ ] **Step 5: Implement suspend/resume/retain/purge as recoverable actions.** Suspend first denies human/model access in the platform, stops and disables the exact unit, confirms no unit-owned processes remain, then installs the 503 site. Resume validates the same reservation, stages fresh purpose-limited runtime/model credentials where revocation requires them, starts the recorded release, checks health/readiness and only then activates access. Retain keeps account, UID/GID, home, name, ports and nft fence while disabling the unit and removing public site/environment; record retired runtime/model credentials as revoked. Purge is allowed from `retained` and validated stopped states, uses the exact reserved identity, confirms stop and owned-path/account deletion before dropping its fence/reservation, and writes a tombstone. Unknown residual processes, account mismatch or filesystem ownership errors stop recovery; no `rm -rf` over a caller-supplied path.
- [ ] **Step 6: Verify existing behavior and review.** Run fleet planner, CLI, agent and filesystem suites. Preserve bounded current-month usage, unavailable/null reporting, static sign-in allow-list management for local membership, and precise privileged/tenant I/O separation. Update inspection plans so tenant content and credentials are omitted; root diagnostic output is never passed wholesale to a browser.

## Task 5: Platform authorization, durable dispatch and host connector

**Files:** Create the platform fleet modules and bootstrap script in the map; create `apps/platform/test/fleet-{authorization,jobs,dispatch,runtime}.test.ts`; create connector module/tests; modify `apps/platform/src/server.ts`, `config.ts`, `main.ts`, `server/fleet-agent.ts`, and `server/cli.ts` for connector/bootstrap entry points.

**Interfaces:** The runtime adapter is deliberately narrow:

```ts
export interface FleetRuntimeProvisioning {
  bindingId: string;
  workspaceId: string;
  workspaceSlug: string;
  publicOrigin: string;
  credentialRef: string;
  revision: number;
}
export interface FleetRuntimeControl {
  prepare(workspaceId: string, publicOrigin: string, operationId: string): Promise<FleetRuntimeProvisioning>;
  restrict(workspaceId: string, operationId: string, reason: 'suspend' | 'retain' | 'purge'): Promise<void>;
  activate(workspaceId: string, operationId: string, bindingId: string): Promise<void>;
}
export function createFleetRuntimeControl(pool: Pool): FleetRuntimeControl;
export function enqueueFleetJob(pool: Pool, actorId: string, input: FleetJobInput): Promise<FleetJobSummary>;
export function requirePlatformOperator(db: DatabaseClient, userId: string): Promise<void>;
export interface FleetJobInput {
  requestId: string;
  hostId: string;
  action: FleetAction;
  workspaceIds: string[];
  expectedRevision: number;
  release?: FleetRelease;
  sourceOperationId?: string;
}
```

`prepare/restrict/activate` reuse C1/C3's binding, snapshot and revocation services in their transaction boundaries. `restrict` calls `revokeWorkspaceAccess(db, workspaceId, 'suspended')` for suspend and `'deleted'` for retain/purge; binding replacement uses `'binding_rotated'`. Member routes call `setWorkspaceMember(db, actor, workspaceId, userId, role)` rather than issuing independent SQL writes. If binding creation remains private to the runtime administrative CLI, extract it to `workspace-access.ts`/`runtime-settings.ts` and keep the CLI a caller. The adapter methods must be idempotent on `operationId`. Credentials are delivered only through a host-bound secret delivery endpoint and destroyed/expired after acknowledged installation; durable user-facing job records carry only references.

Runtime environment installation preserves C2’s explicit identity split: `MOMO_WORKSPACE_ID` is the provisioned stable workspace UUID and `MOMO_WORKSPACE_SLUG` is the separately verified slug. They must agree with `FleetRuntimeProvisioning` and the active C3 binding/snapshot; never infer UUID from slug or substitute the slug in hosted connect/consume/check. An absent/invalid ID cannot enable pairing or email fallback. Add a wrong-ID/same-slug fixture before marking the hosted runtime ready.

Task 5 owns `apps/platform/src/fleet-authorization.ts`, exporting `requirePlatformOperator` and `requireWorkspaceMembersReader(db,userId,workspaceId)`. Both the member GET and later `/people` resolver use the latter exact reader policy; ordinary explicit workspace membership alone does not silently gain financial/member administration. Task 6 owns `pages/workspaces/[id]/members.vue`. Export `readFleetMonthlyCosts(db,workspaceIds,month)` for a bounded set of already-authorized workspace IDs and current UTC month, so the later overview reads persisted telemetry without runtime SSR fan-out. Lifecycle and binding writers call C3 `synchronizeRuntimeGeneration` within the same transaction and common lock order; receipt/health reads never promote lifecycle. Fleet reuses C1’s shared tenant lock helper; `0009` still relies on `0004` for workspace/binding identity and does not create an entitlement, model bearer or snapshot table. `0006` and `0008` remain owned by C1 and C3.

| API | Authority and result |
| --- | --- |
| `GET /api/platform/v1/operations/fleet/hosts` | Platform operator; sanitized host status and assigned counts. |
| `POST /api/platform/v1/operations/fleet/jobs` | Platform operator; validated `FleetJobInput`; 202 with job ID. |
| `GET /api/platform/v1/operations/fleet/jobs/:id` | Platform operator; sanitized checkpoints/errors and recovery actions. |
| `POST /api/platform/v1/operations/fleet/jobs/:id/recover` or `/rollback` | Platform operator; new request ID, source job ID and immutable scope. |
| `GET /api/platform/v1/workspaces/:id/operation` | Authorized workspace/organization reader; no host secrets or other tenant identifiers. |
| `POST /api/platform/v1/internal/fleet/claim` | Active `momo_fleet_host_` bearer; authenticated host is selected from token, never body. |
| `POST /api/platform/v1/internal/fleet/events` | Same host identity; bounded ordered receipts with host generation/operation/input digest. |
| `POST /api/platform/v1/internal/fleet/jobs/:id/seed` | Current leased host only, one operation-bound delivery; no browser access. |
| `GET/PATCH/DELETE /api/platform/v1/workspaces/:id/members[/:userId]` | Runtime C1 organization/workspace authorization; mutation invalidates hosted grants/model access before response. |

- [ ] **Step 1: Write real-HTTP authorization tests.** Synthetic operator, organization A admin/member and organization B admin: ordinary users cannot enumerate hosts, enqueue jobs, use host endpoints or read another organization's workspace/job; installation/runtime/model tokens cannot replace account or host credentials. Revoked operator/host credentials fail immediately. Unknown action fields and caller-supplied filesystem paths/shell text are rejected by strict schemas before job insertion. Downgrade/remove a member and verify both handoff and model access are refused with actual runtime services.

```ts
assert.equal((await requestAs(orgAdmin, '/api/platform/v1/operations/fleet/hosts')).status, 403);
assert.equal((await requestAs(hostCredential, '/api/platform/v1/organizations')).status, 401);
assert.equal((await requestAs(memberB, `/api/platform/v1/workspaces/${workspaceA}/operation`)).status, 404);
```

The test defines `requestAs` using its ephemeral platform server and synthetic cookie/bearer values, not a live URL.
- [ ] **Step 2: Run failing API tests.** `node --experimental-strip-types --test --test-concurrency=1 apps/platform/test/fleet-authorization.test.ts apps/platform/test/fleet-jobs.test.ts apps/platform/test/fleet-dispatch.test.ts apps/platform/test/fleet-runtime.test.ts`.
- [ ] **Step 3: Implement API authorization and transaction outbox.** Check operator status from database on each mutation, take the C1 tenant locks before fleet host → assignment → job (including operation receipts as applicable), validate organizations/host scope, store canonical payload/hash and audit plus outbox in one transaction. Repeating a request ID and matching input returns the same job; different input returns 409. Recheck operator and target eligibility in a separate tenant-first transaction before dispatch so removing authority invalidates queued actions. Job payloads are structured actions; host/domain/release origin and seed content are derived from trusted platform records. Organization administrators may manage their workspace members but cannot choose a host, fetch root diagnostics or submit a lifecycle shell command.
- [ ] **Step 4: Implement host claims without treating leases as execution locks.** Claim one eligible job with PostgreSQL row locks in a short host/job-only claim transaction, and commit before taking tenant locks or doing host I/O; retain a host's active job and `recovery_job_id` across API restarts and give receipts bounded retries. A lease expiry changes the platform to reconciliation, not to dispatching the next job. Query host journal by immutable ID/digest; unknown outcomes remain `recovering`, and only a recovery request linked to that source may unblock the host. Store recovery jobs with `source_job_id`; under the host row lock, a new recovery attempt atomically marks the source attempt failed and claims the single active slot while preserving the host's source recovery marker. The root worker confirms the same lineage under flock. Only a confirmed resolved recovery clears the marker; ordinary jobs remain refused throughout. Accept only monotonically ordered events from the registered host generation; duplicate identical receipts are idempotent, conflicting content is a typed error. Reconcile workspace state from confirmed host evidence and C1/C3 readiness; lost acknowledgements do not repeat provisioning or rotate credentials again. Redact outputs and expose stable error codes such as `host_busy`, `host_offline`, `identity_conflict`, `health_failed`, `artifact_invalid`, `operator_required`, `backup_restore_required`. Bound job input to 256 KiB, event payload to 64 KiB, target lists to 1,000 distinct UUIDs and list pages to 100 records with a cursor. Host/job-only claim or recovery bookkeeping never takes tenant locks. Tenant-aware finalization takes the complete needed C1 tenant lock order, then host → assignment → job; recheck leased host, job lineage, lifecycle and binding after locks before applying effects. No code path holding a fleet host lock may ask for a tenant lock.
- [ ] **Step 5: Implement the unprivileged connector and bootstrap.** `fleet-host.ts` enrolls/rotates/revokes a random 32-byte purpose-limited host secret through explicit database URL/token output files and records operator audit; store only its hash in PostgreSQL. The connector runs as a distinct nologin account whose only privileged access is membership in the fleet socket's dedicated operator group. Its credential file is root-owned mode 0640 for that account; tenants are never members. It sends bounded HTTPS requests only to the exact configured platform origin, rejects redirects, uses finite deadlines and retries receipt delivery with the same IDs. It must recover local accepted job status before claiming work after restart. No TCP listener, SSH private key, Docker socket or arbitrary command API is added to the root agent.
- [ ] **Step 6: Finish member and lifecycle revocation wiring.** Use `workspaceRoleFor` plus organization management authority from C1; protect the last workspace admin in the same transaction used for mutation. For `membership=portal`, update explicit grants, not email strings in tenant config; for migrated local mode, retain allow-list narrowing and dispatch its bounded config sync under the host lock. Pending additions cannot gain access before required local config is confirmed; removals revoke portal grants immediately even if the host is offline. Suspension/retirement/purge invalidate access before scheduling OS effects and explicitly reconcile scoped model-key revocation. Resume prepares fresh bindings where required and never revives deleted/revoked grants. A recovery operation cannot broaden scopes. Before C3 generation materialization, hold the tenant locks in C1 order and apply the C1 revoke in the same transaction; materialize once from the changed facts. Run a barrier race between fleet revoke, A3 credential completion and C3 GET/ACK: no deadlock, stale host receipt cannot promote lifecycle or revive credentials, and a superseded-generation ACK cannot become current.
- [ ] **Step 7: Verify worker failure and review.** Kill fixture platform, connector and agent independently before/after claim, external effect and acknowledgement. Restart each and assert one host effect, preserved job/error visibility, ordered receipts and no subsequent host job during an unresolved operation. Run platform typecheck/tests and the connector suite; retain sanitized request/status/event evidence.

## Task 6: Operator and organization UI with truthful operation state

**Files:** Create the console pages/components in the map; modify console `layouts/default.vue`, `composables/usePlatform.ts`, `utils/platform.ts`, `types/platform.ts`, `pages/workspaces.vue`; modify `server/platform/runtime-config.ts`, `server/platform/capabilities.ts`, their tests, `server/index.ts`, `server/routes/status.ts`, `src/components/WorkspacesSection.tsx` and its tests for retained operator compatibility; create `scripts/fleet/browser-qa.mjs`.

**Interfaces:** Consumes Task 5 API and shared summaries. Session gains `platformOperator: boolean` from server authorization; it controls navigation only. All API checks remain server-side.

- [ ] **Step 1: Write UI acceptance assertions.** Use the isolated platform/console fixture with operator and two organizations. Assert member/organization admin cannot see host controls; crafted requests still fail. Register a workspace and verify it remains “已登记”; provision shows a job ID and “正在创建”; completion alone shows “运行中”. Unknown host health renders unavailable with last-seen time. Every job shows affected workspace, selected MoMo version, last confirmed phase and a plain error/recovery action.

```js
await page.getByRole('button', { name: '创建运行环境…', exact: true }).click();
await page.getByRole('button', { name: '创建运行环境', exact: true }).click();
await expect(page.getByText('正在创建', { exact: true })).toBeVisible();
await expect(page.getByRole('link', { name: '查看任务', exact: true })).toBeVisible();
```

- [ ] **Step 2: Implement minimal Nuxt UI flows.** Reuse `ConsolePage`, `ResourceState`, existing table patterns, MoMo purple cat assets and theme variables. Operator page offers host list and only implemented actions: provision, suspend, resume, keep-data removal, purge, fixed-release upgrade and recovery/rollback. Release selection comes from an operator-maintained verified manifest; users do not paste arbitrary URLs into a tenant form. Show per-workspace progress and failure; an API timeout keeps the existing operation ID and polls it rather than submitting a new operation. Workspace pages show organization-scoped current UTC month runtime cost/unknown status, separate from gateway settled usage, and link to real member management.
- [ ] **Step 3: Make destructive and in-progress states explicit.** Keep-data removal names the preserved data and reserved account; purge names the target workspace and irreversible data removal and requires the established deliberate confirmation pattern with safe focus. Prevent double submission with a stable request ID. Organization switching cancels stale requests and cannot show the previous organization's job details. Handle loading, empty, retry, offline, provisioning, retained, error and deleted states; keyboard/focus, narrow widths and light/dark themes are part of acceptance. Do not put UID, raw journal output or token-delivery controls into the organization workflow.
- [ ] **Step 4: Retain the explicit React operator path.** B intentionally returns `fleet` unavailable for every mode, so this task must implement the capability input as well as the route/UI consumer. Add operator-only `MOMO_FLEET_OPERATOR=1`, parsed only for a dedicated `selfHosted` server and never accepted through HTTP settings, platform snapshots or desktop grants. Add `fleetOperatorConfigured: boolean` to the self-hosted configuration and `fleetAgentReady: boolean` to the live feature inputs; both default false. `permits('fleet')` requires that self-hosted operator configuration; `enabled('fleet')` additionally requires a successful bounded, version-compatible socket-agent health check. Socket existence alone is not readiness. Managed desktop, ordinary local, tenant hosted workspace and Cloud home stay denied even with a copied environment flag or snapshot feature. No platform entitlement can grant root-agent access. Legacy `/api/fleet` mutation routes submit Task 2 jobs, require a verified admin session in this dedicated operator server and return truthful progress; loopback transport alone is insufficient. Adapt `WorkspacesSection` to its job ID. This retains the existing React management surface for the operator server, not fleet authority for an ordinary Electron or organization desktop session. Add positive operator and negative all-other-mode/absent-socket/stale-health/loopback-only tests. Desktop text/component changes follow `DESIGN.md` and translation rules; Nuxt pages follow the existing console design and accessibility pattern.
- [ ] **Step 5: Verify and review.** Run `pnpm console:check`, `pnpm console:build`, affected WorkspacesSection/request-auth tests and `pnpm i18n:check` when desktop strings changed. Run browser QA only against the printed fixture origin at 1440×900 and a narrow viewport in light/dark mode; save synthetic screenshots and actions. UI success does not substitute for Linux deployment evidence.

## Task 7: End-to-end isolated API, jobs, hosted access and usage fixture

**Files:** Create `scripts/fleet/fixture.ts`, `fixture.test.ts`; extend `scripts/platform-console/fixture.ts` through an explicit fleet option; create `docs/verification/momo-fleet.md` with exact launch/run/cleanup commands; update `docs/verification/README.md` only when the new commands actually exist.

**Interfaces:**

```ts
export interface FleetFixture {
  runId: string;
  platformUrl: string;
  consoleUrl: string;
  socketPath: string;
  evidenceDir: string;
  pids: number[];
  close(): Promise<void>;
}
export function launchFleetFixture(options: { mode: 'recording' | 'linux'; evidenceDir: string }): Promise<FleetFixture>;
```

- [ ] **Step 1: Write fixture ownership tests.** Refuse non-loopback API/database targets in recording mode, reject missing fixture owner labels on cleanup, fail if default HOME/data directories are used, and preserve evidence after cleanup. Signal handling must terminate only recorded child PIDs/owned containers and then remove only that run's temporary root. No broad `pkill`, Docker prune or shared temp-root removal.
- [ ] **Step 2: Launch the full synthetic recording fixture.** Wire fresh PostgreSQL, mail sink, actual platform API, console, actual socket agent, connector and fake engine/model service with disposable runtime identities. The recording host executor remains labeled as such. Commands are:

```sh
node --experimental-strip-types scripts/fleet/fixture.ts launch --mode recording
node scripts/fleet/browser-qa.mjs --fixture-file /absolute/path/printed-fixture.json
node --experimental-strip-types scripts/fleet/fixture.ts verify --fixture-file /absolute/path/printed-fixture.json
```

The printed JSON contains only run ownership, loopback origins, socket, PIDs and evidence path. Secrets remain in owner-only files not embedded in the manifest.
- [ ] **Step 3: Exercise the actual request chain.** Register two organizations/workspaces; provision and display monthly synthetic usage; add/remove/demote a member; prove session and scoped model revocation; suspend/resume; retain and reject name/UID/port reuse; purge retained data; run successful and failed/resumed upgrade jobs. Restart platform/connector/agent between mutation and receipt, then query the same operation ID. Assert wrong host, wrong workspace UUID/slug, stale generation, unsupported contract and old binding tokens all fail. A generic health 200 cannot activate a workspace.
- [ ] **Step 4: Capture evidence and cleanup.** Save action requests with secret fields removed, job/event IDs, before/after DB state, exact host checkpoint sequences, runtime readiness/version responses, ordered restart/health timestamps, isolated logs and fixture cleanup result. Search artifacts for synthetic secret sentinels. Documentation must label recording-machine evidence separately from actual Linux OS isolation; no P5/A06 pass at this task.

## Task 8: Disposable Linux qualification, restore and dated evidence

**Files:** Create `deploy/fleet/fixture/Dockerfile`, `scripts/fleet/linux-verify.ts`, `deploy/fleet/README.md`; update `docs/verification/fleet.md`, `workspaces.md`, `momo-fleet.md`; create a dated evidence document after an actual run, using that run's date rather than inventing a passing record now.

**Environment inventory already performed, read-only:**

- Host: Darwin arm64. `docker` and `ssh` are present; `limactl`, `colima`, `podman`, `multipass`, `virsh`, QEMU binaries, `systemctl`, `nft` and `caddy` were not found on the macOS PATH.
- Docker Desktop 4.92.0 / Engine 29.8.0 is already running. Its daemon reports Linux arm64, kernel `7.0.12-linuxkit`, cgroup v2. Existing unrelated containers were listed only and must not be entered or reused.
- A cached Ubuntu 24.04 arm64 image is available as `ubuntu@sha256:561618e2c15bf2397621dd04f96926663a3b5616c189cf7e38db7e82f5c538ea`. No systemd/nft/Caddy qualification image was proven; a base Ubuntu container is not evidence that a full init system is available.
- No services, VMs or containers were started and no packages installed during the original planning audit. The later owned Lima preflight is recorded in `.superpowers/sdd/2026-11-21-momo-runtime-platform/fleet-vm-preflight.md`; it has passed reboot/systemd/cgroup/nftables setup and remains stopped. That preflight does not qualify fleet behavior.

**Feasible execution choice:** Build an owned Ubuntu/systemd fixture container on the available Docker Linux kernel for real UID, filesystem, network namespace and process checks, only after confirming it can run the required systemd protections and nftables in its private namespace. This is useful Linux evidence but does not qualify a production machine's boot, systemd lifecycle across reboot or crash durability. The final P5/A06/A15 gate additionally requires a fresh disposable Ubuntu 24.04+ VM/VPS with root, real systemd PID 1, util-linux, nftables, Caddy and Node 24+. Do not use the user's existing server. If the Docker preflight fails, record the failure and run all OS assertions on that VM; never replace them with mocked commands or a privileged shell on the Mac.

- [ ] **Step 1: Build a bounded owned Linux fixture.** Pin the Ubuntu base by digest and record exact installed package versions in its build manifest. Start a uniquely labeled container with its own network/PID/IPC/cgroup namespaces and disposable volumes/tmpfs. Do not bind the Docker socket, host `/`, `/etc`, `/var`, cgroups or user home; copy the built artifact/fixture inputs into owned storage. Grant only the capabilities needed by the preflight and document them; if Docker requires host namespace/cgroup mounts or a host-wide privileged workaround for the desired test, move the test to a disposable VM. Synthetic DNS maps `alpha.fleet.test` and `beta.fleet.test` inside the fixture, and Caddy uses a fixture-local CA; no public certificate or DNS changes occur.
- [ ] **Step 2: Run Linux preflight and record it.** Require `process.platform === 'linux'`, expected disposable ownership marker, root inside the fixture, systemd PID 1, `systemctl is-system-running`, usable cgroup v2, `nft --check` and temporary private-table creation, Caddy validation, Node 24+, `getent`, `useradd`, `runuser` and `flock`. Reject missing prerequisites before `fleet init`. Record kernel/OS/package versions, container/VM identity and scope of the result. Keep `--root` filesystem fixtures out of claims about real root transitions.

```sh
node --experimental-strip-types scripts/fleet/linux-verify.ts preflight --fixture-file /absolute/path/printed-fixture.json
node --experimental-strip-types scripts/fleet/linux-verify.ts run --fixture-file /absolute/path/printed-fixture.json
```

These are commands to implement in this task; they do not currently exist.
- [ ] **Step 3: Prove actual data/process/network isolation.** Create alpha and beta through the platform→connector→root agent path, using real distinct numeric UIDs and fake engines. Capture `systemctl show` for the exact units, `/proc/<pid>/status`, account records, directory modes, Unix socket owner/mode, active nft rules and Caddy config. From alpha's real UID, attempt beta home/config/environment reads, `kill -0`/signal and ptrace, root agent socket access, and IPv4/IPv6 harness/webhook HTTP connections; each unauthorized attempt must fail. Confirm its own workspace works, root health works and Caddy forwards the correct host. Test external access cannot bypass Caddy via public harness ports. Verify private temporary directories and inability to write system files or gain root capabilities. A test harness running as root cannot simulate the tenant identity by merely changing an environment variable.
- [ ] **Step 4: Prove concurrent mutation, retention and durable recovery.** Run a direct CLI create while the platform has another create in progress; confirm one host critical section and unique reservations. Send duplicate/conflicting jobs and restart the connector/agent with exact recorded PIDs around each checkpoint. Retain alpha, create another tenant, and prove alpha's original UID/GID/home/port fence did not transfer. Restart fence/Caddy/agent and check retained isolation persists. Purge alpha from retained state and confirm exact resources removed with an audit tombstone. Failed account creation and partial provisioning remain visible and recover only through explicit reconciliation.
- [ ] **Step 5: Prove sequential upgrade and rollback.** Build two synthetic MoMo versions and one deliberately unhealthy version with fixed artifacts/digests. Upgrade alpha/beta/gamma and record monotonic timestamps showing each health success precedes the next restart. On beta failure, gamma must retain its PID/release. Kill the worker after alpha health but before acknowledgement; recover without reinstalling/restarting alpha unnecessarily. Reject digest mismatch before any restart. Roll back changed instances to the recorded compatible version, prove health, and demonstrate that revoked members/model credentials remain revoked. Restore an incompatible-data scenario from an isolated backup before starting the compatible binary; do not bypass the schema gate.
- [ ] **Step 6: Perform VM boot and restore qualification.** On the fresh disposable VM, repeat the core create/isolation/retain cases, reboot the guest and verify service/fence ordering, stopped retained instances, socket permissions and exact release selections. Exercise abrupt interruption at a journal boundary, then reconcile after boot; label this as abrupt-stop recovery rather than claiming universal power-loss safety. Back up platform DB plus root registry/journals/config/manifest and synthetic workspace data with services quiesced; verify checksums and restore into a second fresh isolated fixture with the same UID/GID ownership. Rotate host/runtime credentials and revalidate current platform revocations; restored snapshots must not revive revoked access or replay incomplete chat turns. Follow `docs/verification/workspace-backups.md` for the runtime data restore behavior and record what host-level state its backup does not include.
- [ ] **Step 7: Save evidence and update recipes.** Replace the old upstream install/upgrade instructions in `fleet.md` with exact verified MoMo artifact/version/digest commands. Remove the old “no cross-process lock” statement only after CLI+agent Linux contention evidence exists. Add the real platform job/UI path, retained purge, recovery commands and separate recording/container/VM evidence sections. Save command sequence, before/after identities, journal/event IDs, restart/health ordering, failure injection results, screenshots, restore checksums and exact cleanup result. Production rollout remains a separate operator action.

## Exit checklist and coverage

| Requirement | Implemented by | Required evidence |
| --- | --- | --- |
| E2 list/status/monthly usage | Tasks 1, 5, 6, 7 | Organization-scoped API/UI; unknown usage remains null/unavailable. |
| E2 create and members | Tasks 4, 5, 7, 8 | Actual Linux provisioning plus member/session/model revocation. |
| E2 suspend/resume | Tasks 4, 5, 8 | Service state, 503 route, denied access, fresh readiness on resume. |
| E2 retained and full deletion | Tasks 1, 4, 8 | Same UID/GID/home/ports/fence retained; explicit purge and tombstone. |
| Host-wide CLI/agent mutual exclusion | Task 2, proven in Task 8 | Two processes contend for the same OS lock; crash/retry does not duplicate effects. |
| MoMo-owned fixed upgrade artifact | Task 3 | Built artifact provenance/digest and no target-host package resolution. |
| Restart→health→next, failure recovery | Tasks 2, 3, 8 | Monotonic action log, stopped progression, resumed journal and rollback drill. |
| Platform roles, durable jobs/outbox | Tasks 1, 5 | Real PostgreSQL/API failure/restart/replay tests and negative tenant cases. |
| A06 Linux isolation | Task 8 | Actual UID/data/process/socket/IPv4/IPv6 proof; no Mac substitution. |
| A15 fleet recovery | Tasks 2, 3, 8 | Fresh-fixture backup restore, restart, upgrade failure/rollback and revoked-access preservation. |

- [ ] All runtime prerequisite gates are recorded with evidence and the fleet capability is enabled only on the explicit operator host.
- [ ] All new/existing affected tests and typechecks pass; skipped Linux checks are individually listed rather than counted as passes.
- [ ] Linux container evidence is labeled with its namespace/capability limits; full VM boot/recovery evidence exists before P5 completion.
- [ ] No tenant data, credential, provider content or raw root stderr appears in browser job responses, logs or retained test evidence.
- [ ] A06 and the fleet portion of A15 are mapped to actual artifacts; no claim covers payments, OIDC, Cloud home completion or restricted-directory removal.
- [ ] Fixture cleanup is confirmed by resource identity. No live app/server data, unrelated process/container or public deployment was modified.

## Execution risks to retain in the handoff

1. The fleet plan depends on runtime C1–C3 and their provisioning-readiness distinction; the current registration-only platform cannot satisfy that contract by itself.
2. The current MoMo package is private and no approved Linux fleet release artifact is recorded. Produce and qualify a self-contained MoMo artifact before accepting an upgrade request.
3. A root executor remains a privileged boundary. Socket membership, structured input validation, root-owned journals/lock/artifacts and tenant privilege drops must all hold; platform RBAC does not replace them.
4. Platform/host failure is an uncertain external-effect problem. Leases are scheduling metadata; the host lock and durable reconciliation prevent another job from assuming the previous effect did not happen.
5. Numeric identity retention and schema-compatible rollback are data safety constraints. Preserve them even when a job stays visibly in error; do not auto-clean residual resources or release retained reservations.
6. The owned Lima Ubuntu VM recorded in `.superpowers/sdd/2026-11-21-momo-runtime-platform/fleet-vm-preflight.md` has passed actual systemd reboot, cgroup2 and temporary nftables preflight and is stopped with its ownership marker retained. Recheck that marker before reuse. This supplies the disposable Linux resource; it is not fleet isolation, lifecycle or upgrade acceptance.

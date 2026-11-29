# MoMo Runtime and Platform Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在隔离环境中完成组织桌面的登记与模型调用、MoMo 自有运行时能力判断，以及独立实现的托管工作区登录，保留现有品牌、预算、售价和会话行为。

**Architecture:** 平台继续使用一个账号与组织权威来源；组织桌面、托管工作区分别取得用途受限的 MoMo 凭据，由薄协议桥接转到 New API 的普通钱包密钥。运行时通过自有 capability service 分开判断产品能力、操作者权限与配置就绪，托管认证使用公开 hosted-contract v1 独立实现。本文包含三个可分别执行和验收的子计划，不包含其余商业平台范围的一次性实施。

**Tech Stack:** Node 24+、TypeScript、PostgreSQL、现有 Better Auth、Nuxt 4 / Vue 3 / Nuxt UI 4、React / Vite / Electron；独立 New API 派生仓库的 `/internal/momo/v1` 管理接口。

**Spec:** `docs/superpowers/specs/2026-11-21-momo-platform-enterprise-replacement-design.md`

## Global Constraints

- `用户控制台采用 Nuxt UI，基于官方 Dashboard 模板建设，独立部署。`
- `MoMo 桌面端继续使用已有 React / Vite / Electron 实现。`
- `保留已有 MoMo 名称、紫色猫咪图标、独立应用身份与数据目录；上游更新继续由人工决定。`
- `不能以删除菜单、将所有 entitled() 永久改成 true、伪造上游许可证来完成替代。产品能力是否启用、操作者是否有权使用、托管配置是否就绪，必须分别判断。`
- `运行时月度预算继续统计该工作区的 reported + estimated 成本，包括自带 API Key 和订阅账号调用的名义估算。它不能被 New API 钱包替代。`
- `达到预算后保持 409、code: spend_cap，覆盖手动聊天、定时任务、webhook、机器人转交和 memory helper。保留提醒百分比、仅管理员通知、每月去重及 usage/alerts.json 持久化。`
- `桥接层不再执行第二套渠道重试、扣费或 Token 估算。`
- `已有 Cloud home 模式主动忽略 OMB_HOSTED_MODEL_*，并与 enterprise hosted workspace 配置互斥。`
- `新的平台只保留一个账号权威来源。` 不新增第二套用户表，不按同名邮箱合并不同 issuer/subject。
- Node 24+；保持根 pnpm 工具与现有独立 workspace 构建边界。版本锁定沿用已验收依赖，不因本计划升级框架或网关。
- 只阅读开源 core、公开 wire contract、现有 fixture 和已批准方案；不阅读、复制、动态加载或移植 `enterprise/server/` 实现，不使用上游发证逻辑。
- 遵循根 `AGENTS.md` 的注释规则。桌面 UI 改动遵循 `DESIGN.md`；控制台沿用现有 MoMo Nuxt 布局和品牌，不顺带重做桌面。
- 所有服务器、会话、模型、数据库变更验证遵循 `docs/verification/README.md`，使用独立 HOME / 数据目录、明确打印的端口、假引擎、假上游与合成身份；不接触用户正在运行的应用或真实额度。
- 当前授权不包含提交、推送、部署、真实邮件或支付。每个任务以 diff、测试证据和 review gate 结束；不自动执行 `git commit`。
- 本计划完成仍不得删除 `enterprise/` 或宣称完整替代；P4/P5/P6 和 N1 仍有独立退出条件。

---

## 1. 执行前提与已核对边界

本文件基于 `codex/next-task` 的未提交平台和网关工作编写。foundation 浏览器 14/14、gateway management 浏览器 11/11 已通过；网关最终复核及慢缓存修复均已关闭，A/C 的平台修改边界已释放。A1 及首轮修复已通过独立复核，A2 开始实施。B 的修复继续限于 core/server/src，与 A 的平台文件分开。

| 当前实现 | 本计划的使用方式 |
| --- | --- |
| `apps/platform/src/server.ts` | 真实 Better Auth 会话、组织和设备接口；现有 HTTP 请求先整体读取，JSON body 上限为 65,536 字节，`requestTimeout` 为 15 秒。模型路由必须在此读取之前分流。 |
| `apps/platform/src/installations.ts` | `omb_install_` 是个人安装凭据，只能调用安装用途接口；不得拿来替代组织桌面 `omd_`、模型 `omg_` 或 runtime 身份。 |
| `apps/platform/src/new-api-gateway.ts` | 已有普通钱包、有限额密钥、交付/ACK、操作查询、撤销和只读 models/usage 客户端。普通客户密钥的首次交付与本计划的服务端运行密钥分开建模。 |
| `packages/platform-contracts/src/index.ts` | 现有平台 DTO；后续协议按职责拆成文件，由 index 导出，不把 React/Vue 或服务器私有凭据类型加进去。 |
| `electron/managed-desktop.mjs` | `desktopContractVersion: 1`、`/api/public/config`、`/api/desktop/enrollment`、`enrollment/token`、`session`、`session/renew`、`heartbeat` 与 `DELETE /api/desktop/session` 的兼容客户端。日期是毫秒；平台值是 `win32`，安装列表目前是 `windows`。 |
| `server/managed-desktop.ts` | 公司模型使用 `/api/desktop/gateway/anthropic`、`openai/v1`、`openrouter/v1`；`omg_` 只通过 Electron 主进程与受控 utility-process 通道交付。 |
| `server/enterprise.ts` | 公开的 `WorkspaceAccess`、托管配置和 membership 契约；实际产品 gate 目前仍依赖 license。替代时保留配置和拒绝语义，移走受限 loader 的生产调用。 |
| `server/hosted-contract.ts` / `server/sessions.ts` | hosted v1 版本兼容规则、`issuePortal()` 内部标记、allow-list 收窄、降权撤销、崩溃后的 session 防复活必须保留。 |
| `server/hosted-models.ts` | 工作区凭据形状为 `omb_workspace_`，模型清单按 Anthropic / OpenAI / OpenRouter 分组；Cloud home 忽略此策略。 |
| `server/cloud-home.ts` | Cloud home 是独立机器与会话模式，`home` / `team`、签名 pairing 和 bootstrap secret 均不是 hosted portal grant。 |

网关契约来源：`.superpowers/sdd/2026-11-21-momo-gateway-management/task-1-report.md`。该记录位于 MoMo-bot 仓库；网关源码位于 `/Users/zizimutou/Protect/MoMo-gateway`。现有扩展**没有**支付订单、套餐、有效价表或运行时协议桥接。它用网关原生 quota 的十进制字符串，时间为 Unix 秒，交付秘密最多保留五分钟。密钥 `DELETE` 只有确认原生删除及缓存失效后才返回 revoked；`503 revocation_pending` 必须继续恢复。

原生三协议已有真实隔离证据：`docs/verification/momo-model-gateway.md`、`scripts/platform-gateway/qualify.mjs`、`scripts/platform-gateway/upstream.mjs`。复用其中的协议 payload、SSE 重建、35 条历史、取消和 request-id 对账断言；新增的是经过 MoMo bridge 与 scoped key 的链路，以及双轮工具往返、缓存与原生 failover 缺口。不能把已有原生证据重复当作 bridge 已通过，也不重造同一假上游。

### 子计划与依赖

| 子计划 | 任务 | 可独立验收的交付 | 依赖 |
| --- | --- | --- | --- |
| A：组织桌面与模型通路 | A1–A5 | 从现有 Electron 主进程登记到组织，以组织钱包完成三种协议调用及撤销 | foundation、gateway 最终验收 |
| B：独立运行时能力 | B1–B2 | 没有加载 enterprise 时，本地/自托管品牌、预算、售价正常工作，模式边界不放宽 | foundation 文件布局；可与 A 并行 |
| C：托管工作区 | C1–C3 | 平台 handoff + 新 runtime adapter + 托管模型与配置快照 | C1依赖A1/A2/B1并先于A3；C3再依赖A3/A4/B2/C2 |
| V：交叉验收 | V1 | 每个已实施模式都有真实 HTTP/进程证据、错误矩阵与缺口声明 | A5、B2、C3 |

同一时间只有一个任务修改 `apps/platform/src/server.ts`、`packages/platform-contracts/src/index.ts` 或 `server/index.ts`。并行任务先实现自己的模块，由拥有集成任务的 agent 串行接入。本文预留 0004–0008，fleet 后续计划预留 0009；若执行时已有新编号，两个计划整体协调顺延并在 review 中列明。B1/B2 是同一 owner 顺序完成、一起接受 review 的独立 slice，不能把它们拆给两个同时改 index/UI 的 agent。

### 本文不实施的后续子计划

- **Cloud home 模型供应**：建立机器注册、personal/team 钱包映射及独立 `MOMO_CLOUD_MODEL_*` 适配后再实施。继续忽略 `OMB_HOSTED_MODEL_*`，继续拒绝 hosted 与 cloud-home 混配。本计划不得向 Cloud home 注入 `omb_workspace_`，也不实现整个 `/api/cloud/desktop/*` 商业后台。其接受条件为 home/team 两种模式的机器撤销、成员变化、三协议、重启和故障独立通过。
- **控制台工作区管理与商业产品**：`/people`、`/slack` 的有效页面、Bot 权限复核、品牌/预算表单、支付与对账、OIDC、软件权益运营界面各自编制后续计划。本文保留兼容 URL，未实现的目标明确为未配置；不能用未经 Bot 校验的外链或空页面计入 E6 完成。
- **Linux fleet**：主机执行器、跨进程锁、保留数据删除、MoMo 固定产物滚动升级与可销毁 Linux 隔离验证单独执行。本文的 runtime 注册只登记已存在的合成/受管 runtime，不宣称 provision 了服务器。fleet 计划负责 root-owned release manifest 与受用途限制的 loopback health bearer；该 bearer 仅可读 `/api/health` 的 `version/sourceCommit/artifactSha256` 与 workspace UUID/slug/bindingId，普通匿名 health 响应不增加这些细节。再联合本文的 `/api/health/hosted` 验证授权就绪；运行状态必须等待 C2/C3 adapter 和 binding 验证通过。
- **删除与迁移交付**：在 E1—E6、N1 完整通过后再做配置迁移 dry-run、受限目录删除、历史/包内清查和发布。本文只让正常运行路径不再依赖 enterprise loader。

## 2. 锁定的接口和安全边界

### 2.1 主体、钱包与令牌

```ts
export type ModelProvider = "anthropic" | "openai" | "openrouter";
export type ModelCatalog = Record<ModelProvider, string[]>;
export type ModelSubject =
  | { kind: "desktop"; organizationId: string; userId: string; deviceId: string }
  | { kind: "workspace"; organizationId: string; workspaceId: string; bindingId: string };

export interface ModelAssignment {
  revision: number;
  catalog: ModelCatalog;
  credentialQuota: string;
  credentialTtlSeconds: number;
}
```

`billingAccountId`、网关钱包 ID、网关 key ID 只由服务端查询，绝不从模型请求的 path、metadata、header 或客户端 body 接受。桌面主体没有隐含 workspace；工作区主体必须匹配路径 slug 对应的稳定 workspace ID。后台调用源为 workspace 服务身份，不冒充当前浏览器成员；若今后需要逐成员扣账，必须新版本定义调用链身份。

模型授权的服务器内部返回类型固定为：

```ts
interface AuthorizedModelSubject {
  subject: ModelSubject;
  billingAccountId: string;
  assignment: ModelAssignment;
  credentialId: string;
  bearerId: string;
}
```

| 凭据 | 接受位置 | 拒绝位置 |
| --- | --- | --- |
| Better Auth 账号会话 | 平台账号与已授权管理接口 | gateway 模型转发、runtime backchannel |
| `omb_install_…` | 已有 installation self 接口 | desktop、模型、hosted consume/check |
| `omd_` + 43 base64url | desktop session / renew / heartbeat / revoke | 平台管理、模型路由、hosted |
| `omg_` + 43 base64url | desktop gateway | 所有账号、设备、工作区 gateway |
| `momo_runtime_` + 43 base64url | 指定 workspace 的 runtime-only snapshot、applied 和后续 probe redeem | hosted 浏览器 session、desktop、模型路由 |
| `omb_workspace_` + 43 base64url | 对应 workspace gateway | desktop、管理接口、其他 workspace |
| 43 base64url hosted grant | `/api/handoff/check`，并绑定 workspace | 所有其他接口 |
| New API `sk-…` | 平台后端到网关原生模型 API | 不交付 renderer、console、runtime、配置或日志 |

所有自有 bearer 使用独立 32 字节随机数、数据库 SHA-256 查找值、显式用途字段及撤销时间；禁止只靠字符串前缀授权。运行密钥和需要重复交付的模型 bearer 用 `MOMO_PLATFORM_RUNTIME_KEY`（独立 32 字节 base64url）AES-256-GCM 加密，AAD 绑定版本、用途、主体 ID、网关 key ID、operation ID 和有效期。普通客户 Key 的 5 分钟交付约束继续沿用现有逻辑；运行服务密钥的长期密文是独立用途，保留到撤销确认，不宣称它享有首次交付即销毁语义。

### 2.2 Origin 与兼容路由

现有桌面要求 `verificationUriComplete === portalOrigin + '/enroll?code=' + userCode`。保持这个响应不变：平台的公开 `/enroll` 把浏览器重定向到配置的 `MOMO_PLATFORM_CONSOLE_ORIGIN` 同名页面，仅携带 user code；该 origin 必须是精确 HTTPS origin（fixture 允许 loopback HTTP）。控制台通过现有 `/api/platform/v1/*` proxy 完成审批。平台不代理 Nuxt HTML，也不让 Nuxt 的 64 KiB proxy 承载模型 SSE。

托管 `/connect` 同样先在平台验证完整请求，存储绑定，再转到固定 console `/connect?request=<id>`。审批接口返回数据库绑定的 callback URL，浏览器导航过去。没有任意 `next`、callback 或 return-origin 输入。独立部署可以配置同一公网反向代理；这个选择不改变公开协议。

### 2.3 产品能力与就绪状态

```ts
export type RuntimeFeature = "branding" | "budgets" | "pricing" | "hostedAccess" | "managedModels" | "fleet";
export type RuntimeMode = "local" | "selfHosted" | "managedDesktop" | "hostedWorkspace" | "cloudHome";
export interface FeatureDecision {
  available: boolean;
  active: boolean;
  reason: "available" | "disabled" | "unconfigured" | "unavailable" | "expired";
}
export interface RuntimeCapabilityView {
  mode: RuntimeMode;
  source: "local" | "platform";
  revision: number;
  features: Record<RuntimeFeature, FeatureDecision>;
}
```

本地发行版本支持 branding / budgets / pricing，功能配置仍决定是否 active；本地 owner/admin 权限决定谁可修改。托管的 supported + 平台有效授权 + 完整配置 + adapter 就绪共同决定 active。组织桌面只得到公司模型与既有 desktop policy，不能藉此得到 hostedAccess、fleet 或 shared Full Access。`fleet` 在本计划中保持未就绪，直到专门 fleet 计划通过。

B 的生产激活语义固定如下，不新增可由 HTTP 写入的 capabilities 字段，也不要求平台账户：

| 功能 | local / selfHosted / managedDesktop 的 available | active 的必要配置 | 变更权限 |
| --- | --- | --- | --- |
| branding | 当前 MoMo 发行构建支持 | `brand.json` 经原 brandSchema 验证成功；无效时 MoMo 默认品牌 | operator 写文件；本任务无新增 HTTP 写入口 |
| budgets | 当前 MoMo 发行构建支持 | 已保存 `budgets.monthlyUsd` 有限且 > 0；0/未配置为 inactive | 现有 config route 的 owner/admin 检查 |
| pricing | 当前 MoMo 发行构建支持 | `billing.prices` 非空且通过原 config schema | 现有 config route 的 owner/admin 检查 |
| hostedAccess | false，不能从本地设置激活 | 仅 hostedWorkspace 可由 C 的有效授权与 adapter 激活 | 无 HTTP/desktop 激活入口 |
| managedModels | 不由本地支持矩阵激活 | managedDesktop 只读现有可信 parent connection 的有效状态；hosted 只读 C 的快照 | 不接受普通 config patch |
| fleet | false | 本计划没有 fleet adapter ready | 后续 fleet 计划的 operator 权限 |

Cloud home 保留现有运行模式和模型供应；B 不宣告其 branding/budgets/pricing 的远程商品授权。B 的 standalone gate 只覆盖前三种本地模式，Cloud home 的现有用户功能不得被平台故障锁死。`permits(feature)` 只表示产品支持/授权，绝不表示 HTTP 操作者有权限；`enabled(feature)` 还要求配置有效/adapter ready。预算执行继续由原 spend engine 检查具体金额，未配置预算不产生拦截。

本地没有平台身份时仍可使用。平台快照过期时 hostedAccess / managedModels fail closed；已应用预算不得因平台失联或权益到期被清空，仍限制本地 BYOK 调用。品牌和售价保留最后一次有效、绑定到本 runtime 的配置并标记同步状态；任何平台身份故障都不产生额外模型余额或放宽权限。

## 3. 子计划 A：组织桌面与模型通路

### Task A1: 模型授权数据和可销毁集成 fixture

**Files:**
- Create: `packages/platform-contracts/src/desktop.ts`, `packages/platform-contracts/src/runtime.ts`
- Modify: `packages/platform-contracts/src/index.ts`
- Create: `apps/platform/migrations/0004_model_access.sql`
- Create: `apps/platform/src/model-access.ts`, `apps/platform/src/runtime-secrets.ts`
- Create: `apps/platform/scripts/model-access.ts`
- Create: `apps/platform/test/model-access.test.ts`, `apps/platform/test/runtime-fixture.ts`
- Modify: `apps/platform/src/organizations.ts`, `apps/platform/src/config.ts`, `apps/platform/.env.example`

**Interfaces:**
- Consumes: `Pool`, `transaction(pool, fn)`, `organizationFor(db,userId,organizationId,manage?)`, `NewApiGateway.listModels(accountId,page?)`。
- Produces: `resolveModelSubject(pool, token, route): Promise<AuthorizedModelSubject>`，其中 route 是 `{kind:'desktop'}` 或 `{kind:'workspace'; slug:string}`；授权结果包含 `subject`, `billingAccountId`, `assignment`, `credentialId`，只在 server 模块导出。
- Produces: `validateModelAssignment(input: unknown): ModelAssignment`；catalog 总计最多 50 个去重模型，quota 为 `1..2147483647` 的规范十进制字符串，TTL 为 300..86400 秒。
- Produces: `sealRuntimeSecret(key,context,value): string` / `openRuntimeSecret(key,context,sealed): string`；context 为 `{version:1,purpose,subjectId,keyId,operationId,expiresAt}`，不带可选身份字段。
- Produces fixture: `startRuntimePlatformFixture(): Promise<RuntimePlatformFixture>`，下列签名由本任务实际实现，后续任务扩展同一个 fixture：

```ts
interface RuntimePlatformFixture {
  pool: import("pg").Pool;
  platformOrigin: string;
  evidenceDirectory: string;
  login(email: string): Promise<{ cookie: string; userId: string }>;
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}
```

**Dependencies:** foundation / gateway 验收记录已读。与 B1 可并行；本任务不改 `server/index.ts`。

- [x] **Step 1: 添加真实数据库约束与加密测试。** 测试必须覆盖跨组织主体、删除成员、无 assignment、credential purpose 错用、重复模型、定点 quota 和 AAD 错绑。加密核心回归用以下形状：

```ts
test("runtime secret cannot move to another subject", () => {
  const key = randomBytes(32);
  const context = { version: 1 as const, purpose: "gateway", subjectId: "device-a", keyId: "7", operationId: "op-a", expiresAt: 1_800_000_000 };
  const sealed = sealRuntimeSecret(key, context, "sk-fixture-secret");
  assert.equal(openRuntimeSecret(key, context, sealed), "sk-fixture-secret");
  assert.throws(() => openRuntimeSecret(key, { ...context, subjectId: "device-b" }, sealed));
  assert.equal(sealed.includes("sk-fixture-secret"), false);
});
```

- [x] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/model-access.test.ts`；预期新模块/迁移尚未实现导致失败，记录实际失败原因。
- [x] **Step 3: 按依赖顺序实现独立身份与模型表。** 本迁移先创建 `momo_desktop_devices`（user/org 外键、platform/name、credential hash、expires/revoked、授权版本），以及 `momo_runtime_bindings`（workspace 外键、binding UUID、exact origin、token hash、revokedAt、workspace 唯一 active binding）；A2 只新增 enrollment 状态表，C1 复用 bindings，不重复建表。随后创建 `momo_model_assignments`（organization/workspace 分别唯一）、`momo_model_bearers`（purpose、已存在主体外键、hash、sealed value、expires/revoked）、`momo_runtime_credentials`（account、subject、assignment revision、operation UUID、gateway key ID、sealed key、状态）和 `momo_runtime_jobs`（kind、目标、next_attempt、attempts、last_error、唯一去重键）。外键与 CHECK 阻止 desktop 同时有 workspace 身份，保留撤销所需主体墓碑，不 cascade 删除尚待 cleanup 的 credential。给 membership 加 `authorization_version`；降权/移除同事务撤销关联 bearer 并写持久 revocation job。角色/worker 统一 organization → membership → device/credential 锁顺序。operator-only `scripts/model-access.ts set --organization <uuid> --file <absolute-json> --database-url-file <absolute-file>`（或 `--workspace`）验证 catalog、quota/TTL 并记录审计，提供生产 assignment 写入入口；浏览器不能自授模型。

```ts
const allowed = assignment.catalog[provider];
if (!allowed.includes(model)) throw new PlatformError(403, "model_not_allowed", "此账号没有该模型的使用权限。");
```

主体的 organization/account 来自数据库 join；HTTP 输入不参与钱包选择。

- [x] **Step 4: 建立 fixture。** 使用现有 `createFixtureDatabase()` 的带 owner label PostgreSQL 容器、`createTestConfig()`、`createMailbox()` 和真实 `createPlatformServer()`；server 监听 `127.0.0.1:0`，登录通过真实 OTP API 与内存邮箱；证据只写脱敏请求状态和资源 ID。不得加载 `.env`。cleanup 保存每个 PID/container ID，只清理自身资源，失败要返回未确认资源清单。
- [x] **Step 5: 绿测与接口 review。** 同一测试命令及 `pnpm platform:check` 通过；查看实际 SQL 约束失败，确认无测试专用开放 HTTP 管理路由。记录本任务输出的类型与迁移编号，不提交。

### Task A2: 兼容组织桌面登记、审批和撤销

**Files:**
- Create: `apps/platform/migrations/0005_desktop_enrollment.sql`
- Create: `apps/platform/src/desktop-enrollment.ts`, `apps/platform/src/desktop-routes.ts`
- Modify: `apps/platform/src/server.ts`, `apps/platform/src/config.ts`, `packages/platform-contracts/src/desktop.ts`
- Create: `apps/platform/test/desktop-enrollment.test.ts`
- Create: `apps/console/app/pages/enroll.vue`
- Modify: `apps/console/app/pages/devices.vue`, `apps/console/app/composables/usePlatform.ts`
- Test: `electron/managed-desktop.node-test.mjs`

**Interfaces:**
- Consumes: A1 model assignment/secret store、当前 Better Auth 用户、`organizationFor`。
- Produces: `handleDesktopRoute(context): Promise<Response | null>`，context 包含 `{request,pool,config,userId?:string,source:string}`；公开 device polling 不需要 cookie，approve/deny 只能使用已验证账号 session。
- Produces compatibility wire:

```ts
type DesktopDevice = { id: string; organizationId: string; email: string; expiresAt: number; revokedAt: number | null };
type DesktopProvider = { id: ModelProvider; configured: boolean; models: string[] };
type DesktopEnrollment = { deviceCode: string; userCode: string; verificationUriComplete: string; expiresIn: number; interval: number };
type DesktopTokenReply = { accessToken: string; expiresAt: number; device: DesktopDevice };
type DesktopSessionReply = { desktopContractVersion: 1; device: DesktopDevice; organization: { id: string; name: string }; modelAccessToken: string; providers: DesktopProvider[]; policy?: DesktopPolicy; cloudBackups: false };
```

`DesktopPolicy` 与 `parseDesktopPolicy` 的已知字段逐项一致：version、companyModelsOnly、allowedEngines、mcp、computers、remoteAccess。未有后端能力的 library / backups 不宣告支持。

**Dependencies:** A1。审批 UI 与服务测试可以分工，但共享 DTO 的变更由本任务 owner 接入。

- [ ] **Step 1: 添加接口行为红测。** 测试 10 分钟 expiry、user/device code 分离、pending/slow_down、审批者 membership、组织切换、撤销和重复投递。现有 Electron 客户端的 poll error shape 是 `{error:'authorization_pending'|'slow_down'|'access_denied'|'expired_token',interval?}`，不是平台通用嵌套 error；兼容路由单独序列化。

```ts
test("account and installation credentials cannot read a desktop session", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const account = await fixture.login("owner@example.test");
    const response = await fixture.request("/api/desktop/session", { headers: { cookie: account.cookie } });
    assert.equal(response.status, 401);
    const wrong = await fixture.request("/api/desktop/session", { headers: { authorization: "Bearer omb_install_fixture.invalid" } });
    assert.equal(wrong.status, 401);
  } finally { await fixture.close(); }
});
```

- [ ] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/desktop-enrollment.test.ts`，确认尚未实现的 endpoint 返回 404/错误状态而失败。
- [ ] **Step 3: 实现登记状态机和 rate limit。** 两个独立随机 code；user code 使用 `[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}`；TTL 600 秒，poll 最小间隔 5 秒，超速每次增加 5 秒且最高 60 秒；按可信 source 每分钟 5 次 start、每 source 至多 10 个 pending、全服务上限 10,000。达到上限返回 429，不驱逐已开始的 flow。数据库持久化与 row lock 保证一个 enrollment 最多产生一个 device。审批绑定 user ID、org ID、当前授权版本，展示设备名/平台/组织，明确 approve/deny。
- [ ] **Step 4: 实现现有客户端全部实际调用。** `/api/public/config` 返回 `{desktopContractVersion:1,capabilities:{desktopEnrollment:true,deviceRenewal:1}}`；POST enrollment/token 使用 deviceCode；GET session 返回上述 DTO；POST session/renew、POST heartbeat、DELETE session 接受 `omd_`。device 初始有效 30 天，续期不得越过已撤销成员/设备；renew 不强制换 token，保留现有 wire 的可选 accessToken。DELETE session 返回 JSON `{ok:true}`，不能返回客户端会尝试解析的空 204。`win32` 只在展示设备时映射为 `windows`。
- [ ] **Step 4a: 把组织连接与模型可用分开。** A2 可以完成组织登记；A3 key 未 ready 或 A4 bridge 未启用时，session providers 必须为空或 `configured:false`，不得宣称模型调用已连接。session 可交付独立 omg bearer 供后续刷新使用，但任何模型请求仍返回 credential_pending/503。已有 billing account 未完成钱包激活时同样保持 pending；不在轮询/每次模型请求中创建钱包。fixture 通过已有 billing activation API 明确激活测试钱包。
- [ ] **Step 5: 处理交付丢失与竞态。** token polling 逻辑只创建一次 device；同一 deviceCode 在固定 120 秒恢复窗内可重取同一加密 `omd_`，首次成功 GET session 即确认并删除交付密文。恢复窗结束且未确认时撤销 orphan device；不能再创建第二个 device。 pending/approved/issued 共用最少 5 秒、上限 60 秒的持久 pacing；Electron slow_down 的最终 interval 同样必须封顶 60 秒。120 秒窗口从首次 issuance 起固定计算，覆盖现有 20 秒网络超时 + 60 秒重试 + 调度余量，重放不得延长。客户端取消或原 600 秒 enrollment deadline 结束仍终止此次连接；恢复能力不延长审批 code 的 TTL。授权版本或 membership 在批准和取 token 之间变化时拒绝。取消与成功交叉时现有客户端会调用 revoke，该请求必须幂等。
- [ ] **Step 6: 实现控制台页面和匿名跳转。** 平台 GET `/enroll?code` 校验 code 后 303 到固定 console origin；console 登录后保留安全的本站 next path。GET `/api/platform/v1/desktop-enrollments/:code` 只返回设备和可选组织；POST 同一路径 `/approve` 的 body 是 `{organizationId}`，`/deny` 无额外身份字段。单独的 `/api/platform/v1/desktop-devices` 列表与 revoke route 显示组织设备；既有 installations 不改成同一种资源。
- [ ] **Step 7: 绿测及 UI evidence。** 运行上述平台测试、`node --test electron/managed-desktop.node-test.mjs`、`pnpm console:check`、`pnpm console:build`；在 fixture 的新浏览器 context 验证 OTP→审批→连接、拒绝、过期和跨组织拒绝，保存屏幕与网络状态。渲染树和 screenshots 必须没有 omd/omg。

### Task A3: 平台运行密钥生命周期与持久撤销 worker

**Files:**
- Create: `apps/platform/migrations/0007_runtime_job_requests.sql`
- Create: `apps/platform/src/runtime-credentials.ts`, `apps/platform/src/runtime-jobs.ts`
- Modify: `apps/platform/src/model-access.ts`, `apps/platform/src/desktop-routes.ts`, `apps/platform/src/server.ts`
- Create: `apps/platform/test/runtime-credentials.test.ts`, `apps/platform/test/runtime-revocation.test.ts`
- Modify: `apps/platform/test/runtime-fixture.ts`

**Interfaces:**
- Consumes existing `NewApiGateway.createKey(accountId,{operationId,creatorId,name,models,expiresAt,quota,replacesKeyId?})`, `readOperation`, `deliverKey`, `acknowledgeKey`, `revokeKey`；ID 是 gateway decimal string，expiresAt 是秒。
- Produces `ensureRuntimeCredential(pool,gateway,subject): Promise<{status:'ready';credentialId:string}|{status:'pending'}>`。
- Produces `withRuntimeKey<T>({pool,secretKey,authorization,run}): Promise<T>`，其中 `pool:Pool`、`secretKey:Buffer`、`authorization:AuthorizedModelSubject`、`run:(secret:string)=>Promise<T>` 均由可信调用方提供。使用服务器显式传入的独立 runtime encryption key，不使用全局密钥或隐式环境读取。解密前在同一短事务中重查 exact subject、credentialId、assignment revision、当前绑定/成员版本、所选 bearer/native credential 及有效截止时间；A3 同时扩展内部 `AuthorizedModelSubject` 与 `resolveModelSubject`，返回实际查中的 `bearerId`（仅服务器内部，不改公共 DTO），并核对同一 bearer 行；旧 authorization 不能改读新的 bearer 或凭据。解密值仅存在回调生命周期，不通过 DTO 返回；提交并释放全部 SQL 锁后才调用 run，不能为模型请求持锁。
- Produces `createRuntimeJobWorker({pool,gateway,secretKey,now?}): {runOnce():Promise<number>;start():()=>void}`；`runOnce` 幂等且可由两个进程并发运行。Job claim 提交独立租约后才获取主体锁或调用 gateway；持久化结果按 C1 锁顺序重新锁主体、凭据、job 并核验租约和版本。复用 A1 已有的 `attempts` 作为每个 job 单调递增的 claim generation，并连同精确 `lease_until` 构成持久 lease identity；claim 原子递增 attempts。完成或失败回写同时匹配 job ID、attempts、lease_until、未完成状态和当前未过期租约。不能清零 generation、只比较进程内 token，或让过期 owner 发布 ready/释放新租约；无需修改已接受的旧 migration。
- Workspace credentials consume C1 `activeWorkspaceFeatures` and the persisted `managedModels` authority cutoff on issue, renewal and use. Resolve the current assignment, binding/auth version and exact subject from trusted storage. For `registered`/`provisioning`/`running`, A3 can prepare a key; A4 forwarding remains `running`-only. Desktop organization credentials keep their own A1/A2 authority. Round native `expiresAt` down to whole seconds, cap it by policy and effective feature cutoff, and never extend an issued native key's authority.
- A3 produces `ensureWorkspaceModelBearer({pool,gateway,secretKey,subject,now?}): Promise<{status:'ready';bearerId:string}|{status:'pending'}>` and internal `readWorkspaceModelBearer(client,{subject,secretKey,now}): Promise<{bearerId:string;credentialId:string;token:string;expiresAt:Date}|null>`. Here `subject` is the workspace variant of `ModelSubject`, `secretKey` is the configured runtime encryption key, and `now` is a clock callback for ensure or a captured `Date` for the transactional read. Ensure/recover the single selected `omb_workspace_` row only for a current binding, binding authorization version, assignment and ready native credential. Store its hash and AAD-encrypted recoverable value; bound expiry to the earliest of `issuedAt + 3600s`, effective `managedModels` expiry and native key effective expiry. Invalidate the old row before any replacement, including expiry/regrant; no snapshot or HTTP caller chooses the assignment, key, bearer ID or organization. Keep original sealed expiry in AAD and store the independent non-increasing authority cutoff separately. The locked read verifies selection and deadlines again; token only goes to the authenticated C3 snapshot. For the snapshot path ensure performs bounded local work: schedule/reconcile from persisted state and return `pending` when remote management work is needed; run that I/O in the worker without holding snapshot or authorization locks.

**Dependencies:** A1、A2、C1。C1 lands before A3 so production credential authorization never depends on a missing entitlement schema or a permissive placeholder.

Persist a bounded immutable native-create request on the credential before remote I/O, including the exact account, creator, name, models, quota, expiry and replacement. Assignment rows mutate in place, so a revision alone cannot reconstruct an earlier request after a lost response. Replays use the original operation and request; a null operation read cannot prove an in-flight create will never commit. Keep cleanup durable until its possible key is reconciled/revoked or a proved native deadline makes it unusable. Rows without original request data fail closed; do not infer it from a current assignment. Add lost-response plus assignment-change, blocked-create plus revoke, and fresh/upgrade/checksum fixtures. Accepted0004–0006 remain unchanged;0007 is additive, C3 uses0008 and subsequent planned producers shift consistently.

- [ ] **Step 1: 红测覆盖每个不可原子化边界。** 针对 gateway create 响应丢失、create 成功后平台崩溃、delivery 成功后本地提交失败、密文提交后 ACK 失败、ACK 后重启、过期交付、撤销 503、两个 worker 同时处理同一目标，各注入一次故障。另测试 workspace bearer 加密恢复、binding/assignment 轮换、`provisioning` 可准备但不可调用、缩短→间断→worker 前重授权不复活、另一来源覆盖时不撤销、无任何请求时 worker 仍撤销。

```ts
test("gateway delivery is acknowledged only after encrypted persistence", async () => {
  const phases: string[] = [];
  const expected = ["create-or-reconcile", "deliver", "persist-ciphertext", "acknowledge", "ready"];
  await exerciseCredentialRecovery({ failAfter: "persist-ciphertext", phases });
  assert.deepEqual([...new Set(phases)], expected);
  assert.equal(phases.filter(phase => phase === "new-operation").length, 0);
});
```

`exerciseCredentialRecovery({failAfter,phases})` 是本任务在 `test/runtime-fixture.ts` 新增的测试 helper：用真实 PostgreSQL 操作记录、故障注入 gateway decorator 和重建 worker，不 mock 数据库事务；返回前必须实际恢复到 ready。

- [ ] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/runtime-credentials.test.ts test/runtime-revocation.test.ts`。
- [ ] **Step 3: 实现持久操作状态机。** 先锁主体并保存稳定 operation UUID；网关 create timeout 后查询同一 operation，再选择相同请求重放；不创建随机第二次请求。creatorId 为平台内部稳定服务创建者 `runtime:<credential UUID>`，不能提供浏览器 delivery route。deliver→AAD 验证加密→事务保存→ACK→ready；已持久化且 ACK 未确认的 key 不给模型转发。交付失效则先确认撤销旧 key，再用新 operation 和 `replacesKeyId` 取得替代 key。

```ts
const claim = job.claim;
if (job.gatewayKeyId && !job.sealedKey) {
  const delivered = await gateway.deliverKey(job.operationId, job.creatorId);
  await persistDeliveredRuntimeKey(claim, delivered);
}
await gateway.acknowledgeKey(job.operationId, job.creatorId);
await markRuntimeCredentialReady(claim);
```

本任务定义模块私有 `RuntimeJobClaim = {jobId:string;attempts:number;leaseUntil:string}`；claim 时捕获，之后所有 gateway I/O 完成路径均原样传递该 proof。`leaseUntil` 保留数据库 timestamp 的完整精度（例如选择 `lease_until::text` 后回写比较）；禁止经过 JS Date 毫秒截断再做相等判断。定义 `persistDeliveredRuntimeKey(claim,delivery)` 与 `markRuntimeCredentialReady(claim)` 为模块私有函数；这两者及所有完成/失败/撤销 helper 都在按序重拿锁后同时核验原 proof、当前未过期租约、主体授权版本和撤销状态。禁止只传 jobId 后重新读取新 owner 的 claim。每次数据库 UPDATE 都包含对应 fencing 条件并检查 affected rows。若权限在外部 gateway 调用期间结束，保存待撤销状态并安排 cleanup，不能发布 ready。
- [ ] **Step 4: 实现更新和撤销。** 每个 key 仅允许当前 assignment catalog，quota/TTL 为 A1 的明确上限；到期前 60 秒开始更新，旧 key 被确认撤销后才替换。key quota 用尽返回明确依赖错误，不能自动签无限密钥绕过限制。用户/设备/工作区撤销事务立即使平台 authorization 拒绝，并排队 key revoke。A3 worker 另用 C1 `0006` 的到期索引有界扫描 workspace credential 的有效截止时间；先只选候选 ID，不锁后代行，再按组织→workspace→binding→credential/job 顺序锁定并重查已记录截止时间/当前授权，排队对应 credential ID 的幂等撤销。没有 console 请求也会清理；不能用无 credential 的通用 timer job，或因一个被覆盖的来源到期就撤销仍有效的 key。`FOR UPDATE SKIP LOCKED` claim 只提交有界租约，之后在无行锁事务状态下请求网关；完成时按主体→credential→job 重拿锁，检查租约、授权版本与截止时间，过期或并发改变不得发布 ready。退避 1、5、30、60 秒，不吞掉 pending。密文在确认 revoke 后销毁，普通 API 只显示状态。
- [ ] **Step 5: 绿测及审阅证据。** 同一命令通过；两个 Node worker 的真实进程测试中，一个 gateway operation 对应一个 key；重启后 cleanup 继续，已撤销 key 不恢复。数据库 dump 只检查指定密文字段和 hash，不记录可用 key。确认现有 `billing-operations.ts` 的普通客户 delivery 行为未被复用成 runtime 浏览器可见秘密接口。

### Task A4: 三种原生协议的薄模型桥接

**Files:**
- Create: `apps/platform/src/model-bridge.ts`, `apps/platform/src/model-protocol.ts`
- Modify: `apps/platform/src/server.ts`, `apps/platform/src/config.ts`, `apps/platform/.env.example`
- Create: `apps/platform/test/model-bridge.test.ts`, `apps/platform/test/model-bridge-stream.test.ts`
- Create: `scripts/platform-runtime/native-gateway-fixture.ts`
- Modify: `scripts/platform-gateway/upstream.mjs`, `scripts/platform-gateway/qualify.mjs`（抽取可复用的协议断言并增加缺失 fixture case，保留现有原生验收）
- Modify: `scripts/platform-gateway/management-fixture.mjs`, `scripts/platform-gateway/management-fixture.d.mts`（仅隔离合成 channel failover、暂停流释放和有界脱敏观测，native admin 凭据不出 fixture 闭包）
- Modify: `apps/platform/test/runtime-fixture.ts`

**Interfaces:**
- Consumes A1 `resolveModelSubject`, C1 workspace status/entitlement authority and A3 `withRuntimeKey({pool,secretKey,authorization,run})` using the exact `AuthorizedModelSubject` returned by resolveModelSubject, with selected workspace model bearer and credential cutoffs; 新增配置 `MOMO_PLATFORM_GATEWAY_RELAY_ORIGIN`，严格 origin，与 private management origin 分字段。
- Produces `handleModelBridge(req:IncomingMessage,res:ServerResponse,context:ModelBridgeContext):Promise<boolean>`；context 精确字段为 `{pool:Pool;relayOrigin:string;secretKey:Buffer;fetchImpl?:typeof fetch;now?:()=>number}`。非桥接路径返回 false，识别的但不允许的方法/path 必须直接拒绝，不能回落到 Nuxt/通用 router。
- Produces `parseModelRoute(path:string): {subjectRoute:{kind:'desktop'}|{kind:'workspace';slug:string};provider:ModelProvider;upstreamPath:string}|null`，仅允许下面的固定映射：

| 下游 suffix | 上游 path | method |
| --- | --- | --- |
| `/anthropic/v1/messages` | `/v1/messages` | POST |
| `/anthropic/v1/messages/count_tokens` | `/v1/messages/count_tokens` | POST，仅固定网关支持时开放 |
| `/openai/v1/responses` | `/v1/responses` | POST |
| `/openrouter/v1/chat/completions` | `/v1/chat/completions` | POST |

prefix 是 `/api/desktop/gateway` 或 `/api/gateway/:workspace`。第一版 Responses 为流式 HTTP 请求；不开放任意 Responses resource GET/DELETE、WebSocket 或任意上游路径。实际驱动若需要额外路径，先增加有授权测试的固定映射；不使用通配代理。

**Dependencies:** A1、C1、A3。Workspace forwarding requires `running`, current binding/auth version and assignment, both persisted bearer/native cutoffs, and a live `managedModels` union check before opening the upstream request. `registered`/`provisioning`, expired/revoked authority and a retained old bearer after regrant are denied; C3 snapshot acceptance is never gateway authority.

- [ ] **Step 1: 红测覆盖 route、主体与流。** 桌面 token 打 workspace 路由、workspace slug 换租户、用户自填账单 metadata、未知模型、编码 slash/dot traversal、redirect、cookie auth、双重 bearer 均拒绝。Workspace acceptance obtains its bearer from the real A3 producer and validates the live C1 gate; never hand-seed a usable bearer or key. 以下 HTTP 行为以真实 socket 测试：

```ts
test("first SSE frame arrives before the upstream completes", async () => {
  const result = await exerciseModelBridge({ protocol: "responses", fixtureMode: "pause-after-first-frame" });
  assert.equal(result.firstFrameBeforeRelease, true);
  assert.equal(result.gatewayRequests, 1);
  assert.equal(result.nativeSettlementRows, 1);
  assert.equal(result.platformDebits, 0);
});
```

本任务定义 `exerciseModelBridge({protocol,fixtureMode})` 于 native gateway fixture，返回上面四个实际观测值；支持 messages / responses / chat 和 abort / tool-cycle / long-context / native-failover fixture mode，不以预置常量形成结果。
- [ ] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/model-bridge.test.ts test/model-bridge-stream.test.ts`。
- [ ] **Step 3: 在 body reader 之前接入。** `server.ts` 的 Node handler 首先调用 `handleModelBridge`；其它 API 仍沿用原来的 65,536 字节限制。模型 JSON 允许最大 32 MiB，identity content-encoding，检查 string `model` 并向配置 catalog 查授权，按原始 body 转发；超限返回 413。模型 body 在有界内存读取以完成授权，响应通过 stream/backpressure 转发，绝不把 SSE 聚合成 JSON。

```ts
const handled = await handleModelBridge(incoming, outgoing, bridgeContext);
if (handled) return;
await writeResponse(await dispatch(await requestFromNode(incoming, config), refreshHeaders), outgoing, origin, config, refreshHeaders);
```

- [ ] **Step 4: 明确网络限制。** 上游 URL 只由配置 origin 与固定映射构造，redirect:error；替换为该主体的 native key。请求只透传 content-type、accept、anthropic-version、已验收的 anthropic-beta；丢弃 cookie、host、forwarded、用户提供的鉴权/organization/account header。生成 `x-momo-request-id` 并返回，记录 native request ID；在真实验收证明一一映射前，两者保留独立字段。连接/响应头等待 30 秒，SSE 无数据 120 秒中止，总请求上限 30 分钟；req aborted 或 response close 在未正常结束时取消上游，正常请求 body 的 close 不能误取消 stream。
- [ ] **Step 5: 保留原生协议与结算职责。** 转发 Messages tool_use/tool_result、Responses function_call/function_call_output、Chat tool_calls；内容和 SSE event 保持协议字节顺序。不自行 retry、failover、估 Token、扣钱包或伪造成功 usage。开始返回 stream 后上游失败只终止该 stream；返回前的拒绝按相应协议生成安全 error，平台错误代码包含 model_not_allowed / runtime_credential_pending / gateway_unavailable，网关余额不足保留可识别的失败，未知余额不写成零。
- [ ] **Step 6: 真网关 + 假上游绿测。** fixture 只启动 `/Users/zizimutou/Protect/MoMo-gateway` 当前已验收二进制/源码、独立 DB/Redis、两个合成钱包与假模型渠道。三协议都运行至少两次工具往返、超过 64 KiB 的长上下文、流式缓存 usage、客户端 Stop、断连、原生渠道 failover、耗尽余额、撤销后请求。查询真实 `/internal/momo/v1/.../usage` 对照 gateway record，不拿网关 mock 证明原生协议可用。若某协议在固定网关版本失败，在独立 gateway checkout 增加有 fixture 的兼容修复再继续，不把该路径标为支持。

### Task A5: 真实 Electron 客户端与三协议整体验收

**Files:**
- Create: `scripts/platform-runtime/fixture.ts`, `scripts/platform-runtime/desktop-flow.mjs`, `scripts/platform-runtime/browser-qa.mjs`, `scripts/platform-runtime/tsconfig.json`
- Modify: `electron/managed-desktop.node-test.mjs`, `server/managed-desktop.test.ts`
- Modify only if compatibility evidence requires: `electron/managed-desktop.mjs`, `electron/managed-desktop.d.mts`
- Create: `docs/verification/momo-runtime-platform.md`
- Modify: `package.json`（添加本计划 fixture/typecheck 脚本）

**Interfaces:**
- Consumes existing `createManagedDesktopClient`, `createManagedDesktopStore`, `createManagedDesktopRelay`, `companyInstanceConfigs`；禁止创建一个功能相似的新客户端来替代现有客户端验收。
- Produces fixture metadata `{version:1,platformOrigin,consoleOrigin,runtimeOrigin,mailboxUrl,evidenceDirectory,ownerId}`，只包含 loopback 地址与非秘密 ID。
- Produces `node --experimental-strip-types scripts/platform-runtime/fixture.ts --mode desktop` 前台命令与 `node scripts/platform-runtime/desktop-flow.mjs <absolute-fixture-json>`。

**Dependencies:** A2–A4。

- [ ] **Step 1: 写端到端断言。** 实际 Electron client 用临时加密 store、fake OS encryption provider 与真实平台 HTTP 运行 start/begin/poll/refresh/disconnect；renderer state 逐帧检查没有 token。真实 utility relay ACK 与 server managed provider registry 接收连接；三个 fake provider drivers 只向 bridge 请求，不读取用户 CLI home。另跑一次 disposable Electron 主进程使用 OS safeStorage，区分“模拟加密通过”与“系统加密通过”的证据。
- [ ] **Step 2: 验证故障时本地行为。** 平台断线后个人模型和本地 provider 保留；公司模型在 bridge 拒绝时给明确不可用；关闭再启动 fixture 恢复同一组织设备；成员降权/移除、设备 revoke 后新模型请求立即拒绝，secret 不落 config.json、backup、renderer storage 或 shell 日志。模型被 assignment 删除后缓存清单不能继续使用。
- [ ] **Step 3: 验证浏览器审批。** script 只接受 fixture.json；使用新 context 和合成 OTP。流程涵盖批准、拒绝、expired code、double click、组织切换、会话过期、设备列表两类资源、宽屏/窄屏与明暗主题。交互调用现有 API，不注入“已批准”组件状态。
- [ ] **Step 4: 保存与复核。** 运行 `pnpm platform:check`、`pnpm platform:test`、`pnpm console:check`、`pnpm console:build`、`node --test electron/managed-desktop.node-test.mjs`、`pnpm exec vitest run server/managed-desktop.test.ts`。记录 A03/A09/A10 的逐项证据、命令、实际版本、native usage 行和 cleanup 结果；A12 的 Cloud home 栏保持未验收。

## 4. 子计划 B：独立运行时能力和已有产品行为

**B 冻结执行边界：** B1 是模块与契约定义步骤，B2 是唯一生产接线步骤；两者由同一 owner 顺序执行并作为一个 reviewable slice 验收。可在 A/C 的平台冻结期间完成。B 不修改 `apps/`、`packages/platform-contracts/`、数据库或平台 fixture，不加载受限实现。B 完成时 local / selfHosted / managedDesktop 的品牌、预算、售价成立；hosted 路径在 C 完成前明确 fail closed，不能宣称旧 hosted 全工作流已通过。

### Task B1: 从 license gate 拆出配置、能力、权限和 readiness

**Files:**
- Create: `shared/runtime-capabilities.ts`, `server/platform/runtime-config.ts`, `server/platform/capabilities.ts`, `server/platform/workspace-access-contract.ts`
- Create: `server/platform/runtime-config.test.ts`, `server/platform/capabilities.test.ts`
- Modify: `server/enterprise.ts`（公开类型/配置 helper 兼容 re-export；不导入新 adapter）
- Test: `server/enterprise.test.ts`, `server/request-auth.test.ts`, `server/cloud-home.test.ts`

**Interfaces:**
- Consumes public `WorkspaceAccess` / `WorkspaceAccessOptions` and hosted config functions in core `server/enterprise.ts`；原 `WorkspaceAccessOptions.entitled()` 作为 legacy public/test-only contract 保留并 re-export。新定义 `MoMoWorkspaceAccessOptions = Omit<WorkspaceAccessOptions,'entitled'> & {available():boolean}`，C2 只消费新类型；不把 legacy loader 当作新 provider。
- Produces `readRuntimeConfiguration(env): RuntimeConfiguration`，discriminated union 包含 mode、hosted config 或 cloud config；局部配置错误是显式 invalid，绝不归类 local。
- Produces `RuntimeFeature`, `RuntimeMode`, `FeatureDecision`, `RuntimeCapabilityView` 首先定义于 `shared/runtime-capabilities.ts`；A/C 的 platform-contracts 随后重用这个无依赖 wire 定义或显式校验同构 DTO。B 不依赖 A 的新包文件。
- Produces `createRuntimeCapabilities(options: RuntimeCapabilitiesOptions): RuntimeCapabilities`，准确的输入与输出如下；模块内部固定 §2.3 本地支持矩阵，不接受 caller-supplied localFeatures 或任意 feature 字符串。

```ts
interface RuntimeFeatureInputs {
  validBrand: boolean;
  monthlyUsd?: number;
  hasPrices: boolean;
  desktopModelsReady: boolean;
  hostedAdapterReady: boolean;
}
interface PlatformCapabilitySnapshot {
  bindingId: string;
  workspaceId: string;
  publicOrigin: string;
  revision: number;
  expiresAt: number;
  features: readonly RuntimeFeature[];
}
interface RuntimeCapabilitiesOptions {
  configuration: RuntimeConfiguration;
  settings(): RuntimeFeatureInputs;
  platformSnapshot(): PlatformCapabilitySnapshot | null;
  now(): number;
}
interface RuntimeCapabilities {
  view(): RuntimeCapabilityView;
  permits(feature: RuntimeFeature): boolean;
  enabled(feature: RuntimeFeature): boolean;
}
```

`settings` 与 `platformSnapshot` 是实时 supplier，后续 C3 可原子刷新。B 的 snapshot supplier 固定 null、hostedAdapterReady 固定 false；这两个缺失状态必须有反例测试。Brand schema 的解析归 brand 模块，budget/price config 的 schema 归 config 模块；capabilities 只消费验证后状态，不导入 brand/spend/config，不从磁盘读取业务配置，避免循环。`permits` 不调用 settings；`view`/`enabled` 在获得 permits 后计算 active。
- Produces config status 新字段 `runtimeCapabilities`；既有 `/api/edition` 暂时保留 `{edition:'oss',features:[]}` 兼容元数据，不再用它控制 MoMo 功能。新增 `/api/capabilities` 返回脱敏 view，scope/role 仍由已有 auth route 检查。

**Dependencies:** 不依赖 A。B1 先完成纯模块测试，B2 同一 owner 完成生产集成后一起 review；B1 结束不单独宣称用户功能完成。

- [x] **Step 1: 红测矩阵。** 覆盖 local、selfHosted、managedDesktop、hostedWorkspace、cloudHome；完整、缺字段、冲突 alias、未知 membership、过期 snapshot、desktop 注入 Full Access、云模式注入 hosted env。有效 snapshot 也不能让缺失 adapter 的 hosted readiness 变 200。

```ts
it("desktop model access cannot enable hosted access or fleet", () => {
  const caps = createRuntimeCapabilities({
    configuration: { mode: "managedDesktop" },
    settings: () => ({ validBrand: false, hasPrices: false, desktopModelsReady: true, hostedAdapterReady: false }),
    platformSnapshot: () => null,
    now: () => 1000,
  });
  expect(caps.enabled("hostedAccess")).toBe(false);
  expect(caps.enabled("fleet")).toBe(false);
});
```

- [x] **Step 2: 运行红测。** `pnpm exec vitest run server/platform/runtime-config.test.ts server/platform/capabilities.test.ts`。
- [x] **Step 3: 实现 helper 抽离与精确 aliases。** 旧 `OMB_ADMIN_URL`、`OMB_ADMIN_WORKSPACE`、`OMB_ADMIN_MEMBERSHIP`、`OMB_PUBLIC_URL` 继续支持；新增 `MOMO_PLATFORM_ORIGIN`、`MOMO_WORKSPACE_SLUG`、`MOMO_WORKSPACE_MEMBERSHIP`、`MOMO_PUBLIC_ORIGIN` 是等价别名，同时存在且归一化后不同就报配置错误。hosted 模式存在判断只检查前三个 identity 字段及其旧 aliases；`OMB_PUBLIC_URL` 或 `MOMO_PUBLIC_ORIGIN` 单独存在不意味着 hosted，也不与 Cloud home 冲突。只有 platform/workspace/membership identity 字段与 Cloud home 同时存在才拒绝；Cloud home 可使用共享 public-origin alias。保留 shared Full Access 原 operator-only 条件。
- [x] **Step 4: 实现 typed capability evaluator。** 按 §2.3 矩阵生成 permits/active；validBrand=false、monthlyUsd=0/NaN/undefined、hasPrices=false 必须分别使 active=false。snapshot 身份错配、过期、不支持的 feature 都 fail closed；promotion/renderer input 不能构造 snapshot。UI、brand、spend 和启动 loader 的生产替换全部归 B2，不在本步骤修改。
- [x] **Step 5: 模块绿测。** 运行上述新测试及 `server/enterprise.test.ts`；legacy loader 的旧单测单独保持通过只代表公开兼容函数仍可测试，不代表新生产启动加载 license。将类型与纯模块交给同一 owner 的 B2，不独立发布。

### Task B2: 保留品牌、预算、售价与 CSV 的公开行为

**Files:**
- Modify: `server/brand.ts`, `server/spend.ts`, `server/config.ts`, `server/index.ts`, `server/routes/usage.ts`, `server/routes/status.ts`
- Modify: `server/hosted-models.ts`, `server/cloud-home.ts`, `server/hosted-slack.ts`, `server/cli.ts`, `server/routes/mcp-servers.ts`, `server/drivers/codex.ts`, `server/drivers/acp/opencode-go.ts`（配置 helper import 与别名解析）
- Modify: `src/components/UsageBudget.tsx`, `src/state/config-status.ts`, `src/lib/usage-snapshot.ts`
- Modify: `server/brand.test.ts`, `server/spend.test.ts`, `server/spend-alert-write-failure.test.ts`, `server/prices.test.ts`, `server/usage-ledger.test.ts`, `server/spend-cap-api.test.ts`, `server/spend-cap-goal.e2e.test.ts`
- Modify: `src/components/UsageBudget.test.ts`
- Create: `server/platform/runtime-features.e2e.test.ts`
- Modify: `docs/verification/spend-cap.md`, `docs/verification/momo-runtime-platform.md`

**Interfaces:**
- Consumes B1 capability provider，既有 `brandSchema`, `SpendState`, `PriceList`, `priceFor`, `billableFor`, `usageCsv`。
- Produces `loadBrand({file?,allowed?})` 与 `spendState(cfg,dataDir,now?,allowed?)` 的 capability 注入；`allowed` 为来自 `permits('branding'|'budgets')` 的 boolean，不接受任意 feature string。原函数内部仍解析实际配置；view 的 validBrand 来自原 schema 的纯解析结果，不能由 loadBrand 回调 capability view。测试参数迁移同一任务完成。售价使用 `permits('pricing') && hasPrices`。
- 保持 wire：`budgets.monthlyUsd/warnAtPercent`、`billing.currency/prices`、`409 {code:'spend_cap'}`、CSV `billable_usd`。不把 native gateway quota 写入 runtime cost。

**Dependencies:** B1；B1/B2 一起 review，不依赖平台网络，可以在 A 结束前独立验收。

- [x] **Step 1: 写无 enterprise 的完整 fixture 红测。** 使用 `launchVerificationServer` 的临时 HOME 与 fake Claude，删除测试对临时 register/license 层的依赖。品牌采用两个数据目录；预算使用两次 0.01 美元的 fake turn 和 0.015 上限；runtime price 使用明确 driver/model 优先级。

```ts
it("uses driver price and cached input without inventing settled billing", () => {
  const value = billableFor({ driverKind: "claudeAgent", model: "fixture", input: 1000, cachedInput: 400, output: 500 }, {
    "claudeAgent/fixture": { inputPerMillion: 2, cachedInputPerMillion: 1, outputPerMillion: 4 },
    fixture: { inputPerMillion: 90, outputPerMillion: 90 },
    default: { inputPerMillion: 99, outputPerMillion: 99 },
  });
  expect(value).toBeCloseTo(0.0036);
});
```

- [x] **Step 2: 运行红测。** `pnpm exec vitest run --no-file-parallelism server/platform/runtime-features.e2e.test.ts server/spend-cap-api.test.ts`；验证旧 license gate 导致目标行为失败，不能改测试为模拟 entitlement。
- [x] **Step 3: 唯一生产接线并保持计算。** 生产启动取消 `loadEnterpriseLayer()` 与 license-warning source；不修改 `entitled()` 为恒真。B 的 hosted adapter 尚不存在，所有 hosted remote/legacy sign-in 路径 fail closed；新 `/api/capabilities` 和 config status 使用 B1 的脱敏 view。配置 helper import 统一迁到 B1。`loadBrand` 继续每次请求读品牌、无效回退 MoMo，HTML 首屏使用同源；`spendState` 与所有 `assertWithinBudget` 入口传正确 permits，金额是否配置仍由原函数计算。保留 monthly engine、alerts 文件、未知成本和 usageCaps unattended 语义；售价继续 query-time 重算，未知为 null，CSV 公式防护保留。fleet API 明确未就绪，不能因 admin license gate 消失而开放操作。
- [x] **Step 4: 验证所有调用入口和恢复。** 手动、routine、webhook、peer/bot handoff、memory helper 都在到顶后拒绝新调用；在途结果可超过上限，下一调用拒绝。检查管理员 SSE 恰好一条 warn/一条 cap、member 不收到；重启同一临时数据不重复提醒；月切换、提额恢复；write failure 的 alerts retry 行为不退化。品牌 refresh、非法文件、不同 workspace 不串、default 未登录 MoMo 名称均记录 HTTP/页面证据。
- [x] **Step 5: 绿测与文案。** 上述测试及 `server/brand.test.ts server/spend.test.ts server/spend-alert-write-failure.test.ts server/prices.test.ts server/usage-ledger.test.ts src/components/UsageBudget.test.ts server/request-auth.test.ts server/cloud-home.test.ts` 通过。`rg -n 'entitled\\(|loadEnterpriseLayer|edition.*features' server src --glob '!*.test.*'` 逐项核对生产 gate，旧 loader 函数只保留兼容性；实际启动不得动态 import enterprise。现有 Usage 页面标明“运行成本”和“售价估算”，不称实扣；UI 沿用 DESIGN。`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm test:packaged-server` 通过。证据对应 E1/E4/E5 的本地行为；hosted 全流程在 C2/C3 前不宣称通过。

## 5. 子计划 C：独立托管认证与运行时授权

### Task C1: 工作区成员、runtime 绑定和平台 handoff 服务

**Files:**
- Create: `apps/platform/migrations/0006_hosted_access.sql`
- Create: `apps/platform/src/workspace-access.ts`, `apps/platform/src/workspace-locks.ts`, `apps/platform/src/hosted-handoff.ts`, `apps/platform/src/hosted-routes.ts`
- Create: `apps/platform/scripts/runtime-access.ts`
- Modify: `apps/platform/src/server.ts`, `apps/platform/src/workspaces.ts`, `apps/platform/src/organizations.ts`, `apps/platform/src/model-access.ts`
- Modify: `packages/platform-contracts/src/runtime.ts`
- Create: `apps/platform/test/hosted-handoff.test.ts`, `apps/platform/test/workspace-access.test.ts`
- Create: `apps/console/app/pages/connect.vue`

**Interfaces:**
- Produces `workspaceRoleFor(db,userId,workspaceId): Promise<'admin'|'member'|null>`：必须同时存在有效组织 membership 与显式 workspace member grant；组织 owner/admin 可管理授权，但不会仅因登录自动取得所有 runtime 的会话。
- Produces operator-only CLI：`node --experimental-strip-types apps/platform/scripts/runtime-access.ts bind --workspace <uuid> --origin <exact-https-origin> --token-file <absolute-path>`，写 0600 runtime 凭据；同一 CLI 的 `member --workspace <uuid> --user <id> --role admin|member` 与 `grant --workspace <uuid> --features branding,budgets,pricing,hostedAccess,managedModels --expires-at <ISO>` 记录审计。读取配置来自显式 `--database-url-file`，不从用户 `.env` 偷读；fixture 传自己文件。该 CLI 无 provision、升级或 shell 执行能力。
- Produces fleet integration `setWorkspaceMember(db,actor:{kind:'operator';id:string}|{kind:'user';userId:string},workspaceId,userId,role:'admin'|'member'|null):Promise<void>` 和 `revokeWorkspaceAccess(db,workspaceId,reason:'suspended'|'deleted'|'binding_rotated'):Promise<void>`。用户 actor 需管理该组织，operator 身份由调用服务确认；它们在调用者已有事务内更新 membership/grants/bearers、authorization_version 与撤销 jobs，不自行提交事务。fleet 必须调用这些服务，不能直接改表绕过撤销。
- Produces `activeWorkspaceFeatures(db,workspaceId,now): Promise<ReadonlyMap<SoftwareFeature,Date>>` and `replaceWorkspaceEntitlementSource(client,{workspaceId,sourceKind,previousSourceId,nextSource,actor,now}): Promise<void>` within the caller transaction. `SoftwareFeature` is `branding|budgets|pricing|hostedAccess|managedModels`. `sourceKind` is `direct_operator|software_plan`; `previousSourceId` is a UUID or null for first issuance; `nextSource` is `{id:UUID,grants:Array<{feature:SoftwareFeature,expiresAt:Date}>}` or null for explicit revoke; `now` is a trusted server `Date`. `actor` is `{kind:'operator';id:string}`, derived from the approved CLI invocation or rechecked live operator session, never accepted as request input. For direct CLI the stable source is the workspace UUID (same on replacement); a software source is the immutable **grant row UUID**, never a revision head. Validate source/workspace scope with C1 storage, without `0009`/`0013`; W6 resolves its own previous/next row IDs under lock. Store one row per workspace/source/feature. End/install the source atomically, then compare the before/after union once: each feature's effective expiry is the latest unrevoked expiry strictly after `now`. Another covering source retains authority. These functions grant no wallet, assignment, fleet authority or Full Access. C3 later wires the materializer into these real mutations.
- Common C1 SQL lock helper/contract in `workspace-locks.ts`: organizations sorted by ID (lock before enumerating scoped workspace IDs), relevant org memberships sorted, workspaces sorted, then workspace memberships → runtime bindings → desktop devices, then model assignments → entitlement rows → handoff requests/codes/grants → model bearers → native credentials → snapshot heads/observations/applied → operation receipts → runtime jobs. Lock stable IDs in order within each class; omit unused classes. Read identifiers optimistically only to locate the locks and recheck authority and targets after acquisition. Reorder touched assignment and organization authorization writers to take affected workspace/binding rows before lower rows; do not append C3 behind existing credential mutations without taking the needed parent locks first. Never take tenant locks after descendant locks. Commit standalone job/host claims and W6 receipt reservations before taking tenant locks; A2 enrollment remains an independent domain (enrollment row before org in those flows; no workspace lock downstream and no reverse acquisition). C1 includes a barrier test racing source change with a separately locked model credential completion transaction using disposable fixture state; A3 adds real completion/lease tests, C3 adds GET/ACK, fleet adds revoke. This introduces no A3/C3/fleet imports in C1.
- Preserve the verified Better Auth session ID (`TEXT` historical provenance, no cascading session FK) and user ID in approval, code and grant. Approval and credential-only consume validate that exact session ID/user and live expiry from storage; consume never reads a platform browser cookie. Bind the code to the approval's workspace, binding and approved scopes/authorization versions; under lock reject rotation, lost scope, or expiry and never widen on consume. Produce `findLiveConsoleGrant(db,{workspaceId,bindingId,userId,accountSessionId}): Promise<{kind:'live';grantDigest:string}|{kind:'none'}|{kind:'denied'}>` and `verifyLiveConsoleGrant(db,{workspaceId,bindingId,userId,accountSessionId,grantDigest}): Promise<boolean>`. Hash the exact unpadded wire grant string with SHA-256 (lowercase hex). Require exact live account session, current explicit workspace role, current binding, `hostedAccess` and issued scope; choose newest eligible grant by issuance timestamp then stable ID. `none` means authorized with no usable grant, including expiry; `denied` covers revoked, wrong scope/target or authorization loss. Return only an internal digest. Ordinary runtime grants keep their lifetime on account logout when remaining conditions hold; Slack additionally requires a live account session at probe issue/redeem/result. Verify that exact digest; if the runtime has no matching local session, deny the operation and offer a safe fresh entry to the authorized member without switching digest or minting a session.
- Produces hosted wire 保持 v1：

```ts
type ConsumeHandoff = { contractVersion?: 1; workspace: string; code: string; verifier: string };
type CheckHandoff = { contractVersion?: 1; workspace: string; grant: string };
type HandoffIdentity = { contractVersion: 1; email: string; role: "admin" | "member"; grant: string };
```

`/connect` query 使用 `workspace`, `state`, `code_challenge`, `code_challenge_method=S256`；回调由注册 origin + `/api/auth/hosted/callback` 得出。consume/check 成功包含上述 identity（check 回显同一 grant，不轮换）。显式未知 version 409 `HOSTED_CONTRACT_MISMATCH`；omitted 接受为 legacy-v1。

Compatibility endpoints are exactly `POST /api/handoff/consume` and `POST /api/handoff/check`; dispatch these before the account guard, with only the v1 code/verifier or workspace-bound grant and current stored binding/authority. Reject cookies and unrelated bearer credentials; there is no second alias. Keep browser approval on the account-session dispatcher. C3 separately registers the exact runtime-only endpoints before Better Auth, accepts only `momo_runtime_`, and rejects ambient cookies/browser Origin. The C1 CLI only issues the runtime binding token; A3 issues the workspace model bearer. C1's isolated fixture may set a synthetic bound workspace to running after a controlled readiness response, because real C2/C3 is still pending. It must retain registered/provisioning negative admission cases and expose no production HTTP state-promotion route. Real release and hosted readiness before running is the later C3/fleet integration gate, not a C1 acceptance claim.

**Dependencies:** A1、A2、B1。A2 releases the shared platform/console integration files first; C1 produces entitlement authority before A3. Existing A1 revocation jobs are sufficient for C1 to queue cleanup before A3 implements the worker.

- [ ] **Step 1: 红测 version-before-consume 与身份边界。** 真实 PostgreSQL 两个 workspace、三名合成用户；测试 callback origin、expired/replay、错误 PKCE、跨 workspace、缺成员、suspended 状态、组织降权、服务故障。unsupported version 必须不能消耗原 code。

```ts
test("unsupported contract does not spend a handoff code", async () => {
  const issued = await issueFixtureHandoff({ workspace: "acme", email: "member@example.test" });
  assert.equal((await issued.consume({ contractVersion: 2 })).status, 409);
  assert.equal((await issued.consume({ contractVersion: 1 })).status, 200);
  assert.equal((await issued.consume({ contractVersion: 1 })).status, 401);
  await issued.close();
});
```

本任务在 `test/runtime-fixture.ts` 实现 `issueFixtureHandoff({workspace,email})`：通过 operator CLI 和真实 console/account approval 创建 code，返回闭包 consume（补齐实际 code/verifier）、close；不直接插入“已签发 code”来代替流程。
- [ ] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/hosted-handoff.test.ts test/workspace-access.test.ts`。
- [ ] **Step 3: 实现独立授权表。** 复用 `0004` 的 `momo_runtime_bindings`；`0006` 新增 `momo_workspace_members`、`momo_product_entitlements`（workspace、source kind/UUID、feature、explicit expiry、revocation time、operator audit；workspace/source/feature 唯一）、`momo_handoff_requests`、`momo_handoff_codes`、`momo_workspace_grants`。code/grant 各 32 字节随机，code TTL 至多 60 秒、connect request TTL 10 分钟、grant 至多 30 天，都不超相关已签授权界限。仅存 hash，PKCE 校验 S256，成功 consume 在事务内标记一次使用并签 grant；失败不泄露用户或 tenant 信息。`0006` 对现有 workspace model bearers/native credentials 添加单独的持久 `authority_expires_at`（与不可变的 sealed `expires_at` 分开，普通桌面不用该字段）、对当前 active workspace bearer 建唯一约束、为 A3 的到期扫描加按 `LEAST(expires_at, authority_expires_at), id` 排序的 workspace 活跃凭据有效截止时间索引；workspace bearer 记录绑定授权版本、assignment ID/revision 和选中的 native credential ID，桌面行不受这组 workspace 元数据约束。现有 `0004` 保持原 checksum。`0006` 兼容空的 workspace 模型表；不得给不具备当前约束的旧 workspace 行补造有效权限，若自有未发布 fixture 有旧行，在该 fixture 撤销后重新签发。

  权益缩短时在同一锁定事务用 `min` 降低已签发 code/grant（`hostedAccess`）及 workspace bearer/native credential（`managedModels`）的持久 cutoff；失去 feature 就结束相应能力、排既有 credential 的持久撤销，但不暂停工作区。保留相同有效 union 的凭据；延长权益不提高旧能力 cutoff，间断后另行签发，worker 未运行也不可能复活。所有 use/check 取 live union 与已签发有效期/cutoff 的交集；期满前后无调用时，A3 仍有索引扫瞄和事务重查。验证两来源重叠、软件替换不产生虚假丢权、直接授予撤销但软件仍有效、缩短后间断并在 worker 前重授、源变化与模型完成并发。
- [ ] **Step 4: 实现明确的浏览器授权流程。** GET platform `/connect` 校验已绑定且状态为 `running` 的 workspace、state 长度和 challenge 后存 request 并跳固定 console；console GET `/api/platform/v1/hosted-connect/:id` 读取可进入的 workspace；POST `/complete` 重新检查角色，返回精确 callback。登录/审批的 cookie origin/CSRF 使用现有统一规则。GET `/connect` 的请求数量沿用有界 source limit，不暴露 admin/member 邮箱列表。
- [ ] **Step 5: 实现 live check 与撤销。** consume/check 只向当前绑定 workspace 返回授权，role 是已批准/签发角色与当前角色的权限交集；任何 issued scope 丢失都 revoke，升权维持原 scope。组织或 workspace 成员移除、runtime binding revoke、workspace suspended 同事务使受影响 capability invalid 并为相应 credential 写既有 revocation jobs。故障返回 503，不能删除成员关系。验证审批后 consume 前 account logout、consume 后 account logout、同用户换新 account session、binding 轮换和批准后降权；普通 account logout 停止新浏览器授权与 Slack 判断，但不撤销已签发的普通工作区 grant（仅专门的“退出所有工作区”撤销），也不伪称 native session 已注销。
- [ ] **Step 5a: 区分引导和用户准入。** runtime 身份在绑定有效且 workspace 为 registered/provisioning/running 时可以读取 `runtime/self` 配置，供 fleet 启动和 readiness 验证；suspended/error/retained/deleted 拒绝。`/connect`、consume、check 和 workspace 模型 bridge 只在 running 时接受用户/模型调用。`/api/health/hosted` 是运行时能力探针，可以在 provisioning 时成功，不把它当用户授权。fleet 在 exact release health、UUID/slug/binding 和 hosted readiness 都符合后才持久标记 running。本文 fixture 也先实测 readiness，再由自己的受控数据库 setup 切换 running；普通 HTTP 没有状态提升入口。
- [ ] **Step 6: 绿测。** 上述测试、`pnpm platform:check`、`pnpm console:check` 通过；保存 real HTTP redirect chain、数据库 one-use 断言与无秘密日志检查。工作区状态必须来自 runtime binding readiness，`registered` 不能假装 running。

### Task C2: 不依赖 enterprise 的工作区认证 adapter

**Files:**
- Create: `server/platform/workspace-access.ts`, `server/platform/handoff-client.ts`
- Create: `server/platform/workspace-access.test.ts`, `server/platform/hosted-access.e2e.test.ts`
- Modify: `server/index.ts`, `server/sessions.ts`（仅如需公开内部 portal-session 遍历接口）
- Modify: `server/platform/runtime-config.ts`, `server/platform/runtime-config.test.ts`（显式 `MOMO_WORKSPACE_ID` UUID 与 slug 分字段；独立 adapter 缺少稳定 ID 时拒绝接入）
- Modify: `server/hosted-access.test.ts`（迁移 fixture 到新独立 adapter）
- Modify: `docs/verification/hosted-workspaces.md`, `docs/verification/momo-runtime-platform.md`

**Interfaces:**
- Consumes B1 `MoMoWorkspaceAccessOptions` / `WorkspaceAccess`，`SessionRegistry.issuePortal({email,grant,scopes})`, `revoke(id)`, `isLive(id)`，C1 wire 与 `HOSTED_CONTRACT_METADATA`。
- Produces `createWorkspaceAccess(options: MoMoWorkspaceAccessOptions): InternalWorkspaceAccess`, where `InternalWorkspaceAccess extends WorkspaceAccess` and adds the two Slack methods listed below. The public `WorkspaceAccess` interface (and `handlePublic`, `authorize`, `revalidate` signatures) stays unchanged. Treat `options.available()` as an injected supplier for current `hostedAccess` authority, independent of adapter/readiness state; C2 isolated tests supply it explicitly, production supplies false until C3 wires live snapshot authority. A configured adapter with valid authority may process `membership=local` or `membership=portal` login. Portal-only health and Full Access are separate C3 predicates; never feed `hostedAdapterReady`/`caps.enabled('hostedAccess')` back into the supplier or use the legacy `entitled()` loader.
- 若需要遍历，新增 `SessionRegistry.portalSessions(): ReadonlyArray<{id:string;email:string;grant:string;scopes:readonly Scope[]}>`；只从内部持有 membershipAuthority=portal 的记录派生，不在 HTTP/session list 输出 grant。
- `InternalWorkspaceAccess` provides `consolePortalSession(grantDigest:string): SessionRecord|null` and `authorizePortalSession(session:SessionRecord): Promise<{status:401|403|503;error:string}|null>` for the later Slack runtime probe (`null` means authorized for the second method). Resolve only an actual live `issuePortal` session by lowercase SHA-256 hex of its exact unpadded wire grant; preserve the internal portal marker and local allow-list narrowing, and use the same live remote grant validation as ordinary requests. Neither caller email nor loopback privilege may stand in for a session. If the exact digest has no local live session (including runtime logout), provide the later Slack flow a generic sign-in-required result; do not choose a different digest or mint a session. Bot view/edit remains the later handler’s real `store.bot`/`visibleTo(viewerFor(...))` decision.

**Dependencies:** B1、C1。不得读取原 `enterprise/server/workspace-access.ts`。

- [ ] **Step 1: 从公开协议写新 adapter 的红测。** 显式 v1/legacy-v1、unsupported versions、state/cookie 不匹配、同 cookie 并发 callback、PKCE verifier、错误 Host、Origin spoof、过期、replay、503、返回 identity 错配、10 秒 quiet SSE/browser stream 复核均覆盖。反例：普通 email session 或 userId=`portal:<value>` 没有内部 marker，不能获得 portal allow-list 豁免。

```ts
it("outage closes streams without permanently revoking the session", async () => {
  const run = await createHostedAccessScenario({ membership: "portal" });
  const session = await run.signIn();
  run.platformUnavailable(true);
  await run.revalidate();
  expect(run.closedStreams()).toContain(session.id);
  expect(run.sessions.isLive(session.id)).toBe(true);
  run.platformUnavailable(false);
  expect(await run.authorize(session)).toBeNull();
  await run.close();
});
```

`createHostedAccessScenario` 在本任务测试文件中使用临时 SessionRegistry、真实新 adapter、可注入 fetch 和 fake clock 构建；E2E 文件另用真实独立 Node 平台/工作区，不用该注入证明整机撤销时间。
- [ ] **Step 2: 运行红测。** `pnpm exec vitest run server/platform/workspace-access.test.ts`。
- [ ] **Step 3: 实现 state 与 cookie。** 每次 start 独立 32 字节 state、verifier、handoff cookie，TTL 10 分钟；cookie Secure/HttpOnly/SameSite=Lax/Path=/、host-only，绑定精确 public Host。每 source 10 个、全进程 1,000 个 pending，满时 429，不删除别人的 pending。callback 验证后在 await 前移除本地 state，清 cookie，只消费一次；success 发正常 scoped session。admin→`['admin','client']`，member→`['client']`。return path 只允许已验证本站相对路径，默认 `/`。
- [ ] **Step 4: 实现 HTTPS backchannel。** 只允许配置的 exact HTTPS origin；无 cookie、redirect:error、五秒 deadline，响应 JSON 最大 16 KiB。对 consume/check 都发送 contractVersion:1。unsupported response 一律 generic 503 `HOSTED_CONTRACT_ERROR`，绝不无版本重试；过期/无效 grant 401/403 撤销 session，网络/版本故障保留 session 并关闭 streams。校验 reply email、role、grant 与 session 原始身份一致，任何 issued scope 丢失都 revoke。
- [ ] **Step 5: 接入 runtime 的所有授权路径。** 每个远程请求现有 authorize hook 调新 adapter；event、browser、WebSocket/长连接遵循同一 revalidate loop，10 秒 cadence + 5 秒 timeout，quiet stream 目标不超过 15 秒。B1 的 partial config 仍阻止 pairing/email fallback。local membership 使用 SessionRegistry 既有 allow-list；portal 模式仅对 issuePortal 标记豁免。service-trust loopback 不变，operator recovery owner override 不扩散到远程调用。
- [ ] **Step 6: 新 fixture 绿测。** 不再由 `server/hosted-access.test.ts` 构造 import enterprise 的 wrapper；全部启动新 adapter 并把 enterprise dir 指向不存在目录。真实 hosted 进程测试记录 sign-in、503、恢复、demotion、stream closure 的单调时间；权限结束在 15 秒内断开 quiet stream，平台恢复后保留 session 能重核验。运行 `server/platform/hosted-access.e2e.test.ts server/hosted-access.test.ts server/sessions.test.ts server/request-auth.test.ts server/email-signin.test.ts`。 C2 also verifies an exact local portal grant digest disappears from the internal facade after runtime logout even when the account session remains; if both digests exist, looking up one never subsumes the other.

### Task C3: 托管 snapshot、公司模型策略和 readiness

**Files:**
- Create: `apps/platform/migrations/0008_runtime_settings.sql`
- Create: `apps/platform/src/runtime-settings.ts`, `apps/platform/src/runtime-routes.ts`
- Modify: `apps/platform/src/server.ts`, `apps/platform/scripts/runtime-access.ts`
- Modify: `apps/platform/src/model-access.ts`, `apps/platform/src/runtime-credentials.ts`, `apps/platform/src/runtime-jobs.ts`, `apps/platform/src/workspace-access.ts`（仅在既有 A1/A3/C1 writer 锁序内接入 generation materializer）
- Create: `packages/platform-contracts/src/runtime-settings.ts`（W1 共享严格 parser 的独立子模块）
- Modify: `packages/platform-contracts/package.json`, `pnpm-lock.yaml`（仅该子模块 export 与既有锁定依赖声明）
- Create: `server/platform/runtime-client.ts`, `server/platform/runtime-settings.ts`
- Modify: `server/platform/capabilities.ts`（托管模型就绪与登录适配器就绪分开；独立保留配置状态，授权过期仍关闭 hosted/model）
- Modify: `server/index.ts`, `server/hosted-models.ts`, `server/brand.ts`, `server/config.ts`, `server/hosted-slack.ts`
- Modify: `packages/platform-contracts/src/runtime.ts`
- Create: `apps/platform/test/runtime-settings.test.ts`, `server/platform/runtime-settings.test.ts`
- Modify: `server/hosted-models.test.ts`, `server/hosted-models-api.test.ts`, `server/hosted-slack.test.ts`

**Interfaces:**
- Consumes C1 runtime token and explicit product grants, A3 `ensureWorkspaceModelBearer` and `readWorkspaceModelBearer`, A4 workspace bridge, B1/B2 capability/settings and C2 `InternalWorkspaceAccess` with its independent authority supplier.
- Produces authenticated `GET /api/platform/v1/runtime/self` and `POST /api/platform/v1/runtime/self/applied` (W1 acknowledgment). Both are exact routes before Better Auth, require `momo_runtime_`, reject ambient browser cookies/Origin and select workspace solely from the live binding. GET returns:

```ts
interface RuntimeSnapshot {
  version: 1;
  bindingId: string;
  workspaceId: string;
  workspaceSlug: string;
  publicOrigin: string;
  accessState: "registered" | "provisioning" | "running";
  revision: number;
  settingsRevision: number;
  applyReceipt: string;
  issuedAt: number;
  expiresAt: number;
  features: RuntimeFeature[];
  brand: Brand | null;
  budgets: { monthlyUsd?: number; warnAtPercent?: number };
  billing: { currency?: string; prices?: PriceList };
  models: { catalog: ModelCatalog; token: string } | null;
}
```

`Brand` / `PriceList` 在 DTO 中使用结构类型并复用 schema 的字段约束，不能从 packages 导入 server。snapshot token 为 scoped `omb_workspace_`，不是 New API key。issuedAt/expiresAt 毫秒；TTL 至多 60 秒且不超过最近一个会改变实际输出的权限/模型有效期，runtime 每 10 秒刷新；禁止请求指定 workspace。GET 在短事务外请求 A3 ensure，随后在短事务里锁定并重查当下 binding、snapshot head 及当前 ready bearer/native credential；没有完整当下策略时 `models:null`（包括未获模型权益、无独立 assignment/wallet、gateway 暂不可用或正在准备），模型依赖不可阻止 hosted/config readiness。`registered` / `provisioning` 可 prepare，handoff/gateway 仍要求 `running`；快照里的状态不替代平台逐请求查询。

**Required producer detail:** Implement all of [workspace console Task W1](2026-11-21-momo-workspace-console.md#task-w1-complete-c3-settings-and-application-producers) as part of C3, including the strict settings parser, desired revision, durable effective generation, source writers, HMAC apply receipt, authenticated ACK, and separate issued/applied observations. Include W1 verbatim in the implementer brief. Wire A1/A3/C1 writers when C3 introduces `synchronizeRuntimeGeneration`; the later fleet supplies its own wiring. Re-materialize under the same writer locks before first ACK and validate current head/binding/auth version, issued proof and compatible installed decisions; exact committed retry under the same head and binding may return a no-write 204 after TTL. On the consumer serialize installation, durable cache write and ACK; no cached startup receipt and no restoration from an older response. Acknowledgment cannot activate authorization or change lifecycle.

**Dependencies:** A3、A4、B2、C1、C2。

- [ ] **Step 1: 红测绑定和降级。** snapshot workspace/publicOrigin/bindingId 错配、旧 revision、超时/过期、partial config、撤销 entitlement、非法品牌、模型下架、跨 runtime cache 文件、旧 alias 冲突均拒绝。平台 outage 下预算仍限制，hosted readiness 不再可用，普通本地 fixture 不受影响。

```ts
it("does not replace a valid snapshot with another workspace", () => {
  const accepted = acceptRuntimeSnapshot({ bindingId: "binding-a", workspaceId: "workspace-a", publicOrigin: "https://acme.example.test" }, {
    ...validRuntimeSnapshot(), workspaceId: "workspace-b",
  }, 1000);
  expect(accepted.ok).toBe(false);
});
```

本任务导出 `acceptRuntimeSnapshot(binding,input,now): {ok:true;snapshot:RuntimeSnapshot}|{ok:false;reason:string}`；测试 helper `validRuntimeSnapshot()` 返回本文所有必填字段，不读取本机配置。
- [ ] **Step 2: 运行红测。** `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/runtime-settings.test.ts` 和 `pnpm exec vitest run server/platform/runtime-settings.test.ts`。
- [ ] **Step 3: 实现配置版本与 runtime 拉取。** 平台 settings 单 row JSON schema、单调 revision、更新审计；operator CLI 提供 `settings --workspace <uuid> --file <absolute-json>`，验证 brand/budgets/billing，状态回报 distinguish desired/applied revision。runtime 使用固定 origin、token、redirect:error、5 秒 timeout；只有完整合法 snapshot 原子替换内存/0600 文件，文件绑定到 runtime ID。缓存启动仅可保留品牌/预算/价格，不赋予 hostedAccess 或模型授权；首次 live fetch 成功前托管远程请求拒绝。 B 的 capability evaluator 会令过期快照的 permits 失效，C3 必须显式分开“当前平台授权”和“已应用的运行约束/展示配置”：此前验证并绑定此 runtime 的月预算继续传入 spend engine，不能让 expired permits 使限制失效；品牌与售价的最后合法配置及过期同步状态也单独保留。该保留状态不得授予 hostedAccess、managedModels、fleet 或 Full Access。新增真实过期快照测试同时断言预算仍拒绝调用、托管与模型访问被拒绝；不能只测缓存文件仍存在。
- [ ] **Step 4: 接入已有模型策略。** 把 `hostedModelPolicy` 的 catalog/config 生成与 operator env 读取拆开，新增 `createHostedModelPolicy({dataDirectory,adminOrigin,workspace,catalog,token,env})`；旧配置 wrapper 保留验证与 Cloud home ignore。snapshot 更新模型时先阻止新 turn、停止被撤销 company instance 的在途任务、清模型相关 resume cursor，再原子安装新 policy。A4 的 bridge 仍每请求查最新授权，所以迟到/旧 snapshot 不能绕过下架。
- [ ] **Step 5: readiness 和相关 gate。** C2's injected authority derives from live, matched `hostedAccess` snapshot plus valid hosted configuration, independent of adapter output and `membership=portal`; support locally allowed portal-issued login while `membership=local` still narrows scopes in the SessionRegistry. Do not use the current portal-only capability predicate as C2's supplier. `/api/health/hosted` separately requires full hosted config, portal membership, configured adapter and live `hostedAccess`; preserve `service:'openmausbot'`, `HOSTED_CONTRACT_METADATA` and header. Keep `hostedModelsReady: boolean` (default false) independent of `hostedAdapterReady`; only the current snapshot's installed model policy with at least one usable managed instance marks it ready. `models:null`, all-shadow, loading, expiry or revoke turn it off. Emit `X-Omb-Hosted-Model-Policy:1` only with usable policy; plain `/api/health` does not prove authorization. Shared Full Access further requires operator flag, dedicated server and current portal-only readiness; no snapshot/HTTP flag enables it. Keep fixed-origin `/people` and `/slack` URLs marked unconfigured until downstream destinations work. Cover adapter-ready/models-null, all-shadow, and actual local-mode hosted login with an allowed and disallowed email plus no portal-only readiness/Full Access. Provisioning readiness never enables user admission and never requires model forwarding or paid wallet availability.
- [ ] **Step 6: 整机绿测。** 两个临时 hosted runtime 各取自己的快照；品牌、价格、模型不串；已授权 workspace 经三协议访问自己的钱包；换 slug/token、平台断线、成员撤销、workspace suspend、重启旧 cache 均拒绝。B2 的预算/CSV 回归再次运行只因本任务确实改到这些接线。记录 E1/E3/E4/E5 和 E6 readiness/model 部分；N1、fleet、Slack 页面仍未验收。

## 6. Task V1: 汇总可复验的接受证据

**Files:**
- Modify: `scripts/platform-runtime/fixture.ts`, `scripts/platform-runtime/browser-qa.mjs`
- Modify: `docs/verification/momo-runtime-platform.md`, `docs/verification/hosted-workspaces.md`
- Modify: `scripts/smoke-packaged-server.mjs`（增加缺失 enterprise 的运行路径断言）

**Interfaces:** fixture 支持 `--mode desktop|hosted|local`；模式明确且不可把运行中的普通端口当作 fixture。证据目录写 `manifest.json`, `requests.ndjson`, `protocol-results.json`, `revocation-timing.json`, `cleanup.json`，文件只保留合成 ID、状态、时间和经过筛选的汇总。

**Dependencies:** A5、B2、C3。

- [ ] **Step 1: 针对最终 diff 运行必需检查。**

```sh
pnpm platform:check
pnpm platform:test
pnpm console:check
pnpm console:build
pnpm typecheck
pnpm lint
node --test electron/managed-desktop.node-test.mjs
pnpm exec vitest run --no-file-parallelism server/platform/runtime-features.e2e.test.ts server/platform/hosted-access.e2e.test.ts server/hosted-models.test.ts server/hosted-models-api.test.ts server/managed-desktop.test.ts server/spend-cap-api.test.ts server/spend-cap-goal.e2e.test.ts
pnpm build
pnpm test:packaged-server
git diff --check
```

- [ ] **Step 2: 每个已实施模式启动独立 foreground fixture。**

```sh
node --experimental-strip-types scripts/platform-runtime/fixture.ts --mode desktop
node --experimental-strip-types scripts/platform-runtime/fixture.ts --mode hosted
node --experimental-strip-types scripts/platform-runtime/fixture.ts --mode local
```

三个命令分别运行、分别记录其输出；从第二终端仅使用该次打印的 URL/fixture JSON。使用 `pnpm control:omb doctor --url <printed-runtime-origin>`、真实 send/wait/messages 流程完成 fake-engine turn。保留 wait/messages JSON 和 launcher log。Ctrl-C 完成后确认它的 PID/端口/owner-label 容器全部消失；不杀进程名、不删 broad temp root。
- [ ] **Step 3: 保存实际接受矩阵。** 下表每格填入命令、观察值和证据文件，不用“单测通过”填满工作流。

| Case | 必须观察到的结果 | 对应范围 |
| --- | --- | --- |
| D01 组织桌面 | 现有 Electron client 登记、审批、续期、重启、撤销；账户/安装/设备/模型 bearer 互相代用均拒绝 | A03 |
| D02 三协议 | Messages / Responses / Chat 的两轮工具调用、长上下文、缓存 Token、首帧、取消/断连、原生 failover | A09 部分 |
| D03 归属和结算 | 两钱包不能串；用户 metadata 不变更归属；native usage 可查询；平台零额外 debit；key 撤销确认后所有 fixture relay 节点拒绝新请求 | A09/A10 部分 |
| R01 本地功能 | 平台断线/未配置仍可本地使用；enterprise 不加载；品牌和 409 预算保留；售价 CSV 保留 | A01/A07/A08/A12 部分 |
| R02 托管登录 | state/cookie/Host/PKCE/版本/expiry/replay/跨 workspace 反例，正常 portal 登录与重新核验 | A04 |
| R03 动态撤销 | 降权/移除/suspend 立即拒绝新请求；quiet stream 在目标 15 秒以内关闭；故障不永久删成员；promotion 不扩大旧 scope | A04/A14 部分 |
| R04 模式隔离 | local、selfHosted、managedDesktop、hosted 的正例；Cloud home 仍拒绝 hosted 混配并忽略旧 hosted model env | A12 部分 |
| R05 产品 gate | no hook/expired entitlement/partial config→hosted 503；普通 health 200 不代表 ready；desktop 和普通 HTTP 不能启 Full Access | A14 部分 |
| R06 包与会话 | 无 enterprise 动态加载的 desktop/server build；平台普通登录与 hosted 登录；session restart marker 仍防复活 | A13 部分 |

- [ ] **Step 4: 明确仍未证明的事项。** 文档必须写 Cloud home 自有模型供应未接通、完整 `/people`/`slack` 页面未验收、OIDC 未实施、支付/退款/对账未实施、Linux fleet 与升级恢复未验收、受限目录未删除。A06/A05/A11/A13 完整结论和 A15 不在本计划里宣称通过。
- [ ] **Step 5: 最终 review。** 逐个核对 spec E1–E6/N1 和 A01–A15：把本计划证据、后续计划边界对应起来；检查所有生产 import 不再加载受限实现、所有新凭据都有 purpose/tenant binding、所有后台任务能重启恢复、所有协议信息不默认写秘密。只在这些具体工作通过后宣告“本计划的三个子计划完成”。

## 7. 执行顺序和 review 交接

1. 确认 foundation / gateway 最终接受结果；读取当前 checkout 的差异，保留其他 agent 的未提交工作。
2. A1 与 B1 可并行；两者各完成独立 review。A2→C1→A3→A4→A5 形成第一条可交付链；B1→B2 形成第二条。
3. C1 先提供有来源的产品权益和绑定权限，A3/A4 才使用它签发及转发工作区模型；C2 依赖 C1/B1；C3 接入前等待 A4、B2、C2 的验收结果，并同时完成 workspace console W1 的 producer 合同。
4. V1 最后跑实际组合；没有新增 diff 或未解决问题时不重复无关全套测试。
5. 每个任务交付路径、接口变更、red/green 命令、真实 fixture evidence、风险/缺口及 cleanup 结果。用户已授权实施路线，不需要再问是否执行；本文件的编写任务本身只保存计划，不改变源代码或启动服务。

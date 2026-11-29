# MoMo operator console verification

The operator APIs use the platform's verified account and the single
`momo_platform_operators` authority. User and organization directory reads do
not authorize tenant membership, device access, or impersonation. The library
stores immutable brand revisions; an application updates only a chosen
workspace's desired brand. Its receipt does not acknowledge runtime installation.

## Isolated platform checks

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test test/operator-directory.test.ts test/brand-templates.test.ts test/operator-audit.test.ts
pnpm platform:check
```

These fixtures start their own PostgreSQL container, loopback platform server,
synthetic OTP mailbox and accounts. Operator grant/revoke goes through the
private-file bootstrap CLI against that database. Fixture shutdown closes its
listener and removes the database container; temporary CLI homes and private
files are removed. The printed evidence directory records resource lifecycle
without bearer tokens or OTP values.

Coverage:

- Live operator authorization, ordinary owner/admin/member denial and independent
  tenant membership; exact directory projections and counts.
- Literal email/name prefix filtering, bounded query parameters, scope-bound
  cursors and equal timestamps with PostgreSQL microsecond precision.
- Template create/revise/archive, immutable history, canonical branding,
  concurrent revision conflicts, durable operation replay and receipt reads.
- A single workspace application with current branding permission, running
  lifecycle and binding. Budgets, selling prices and another workspace remain
  unchanged. Stale settings conflict; exact replay preserves the historical
  result after feature loss or template archival.
- Asset size limits on the exact create/revise paths, declared and streamed
  overflow, canonical URL paths, JSON and cookie-Origin enforcement.
- The HTTP CLI uses a signed account bearer returned by real fixture OTP login,
  private files and the same request ID as the API. It reads the committed
  receipt, refuses public token files and fails after operator revocation.
- Recorded audit scopes and action-specific resource projections; unknown
  actions and malformed raw resource text never enter operator DTOs.

On 2026-11-22, directory 2 groups, template 4 groups and audit 2 groups passed
individually; the final CLI fixture was corrected to use one OTP account rather
than exhausting the shared fixture's five-request email-OTP limit. Platform
TypeScript and targeted lint passed. Independent review is in progress.

## CLI contract

The script accepts `--origin`, `--token-file`, and `--input`, each once. File
paths must be absolute and refer to current-user-owned regular files with mode
0400 or 0600. Symlinks and oversized inputs are refused. The account bearer is
obtained through ordinary verified account authentication; no actor ID or
new administrative secret is accepted.

```sh
node --experimental-strip-types apps/platform/scripts/brand-templates.ts \
  --origin https://console.example.test \
  --token-file /absolute/private/account-token \
  --input /absolute/private/template-request.json
```

Input envelopes:

- Create: `{ "operation": "create", "body": { "requestId": "uuid", "label": "Studio", "brand": { "name": "Studio" } } }`.
- Revision: `operation=revise`, `targetId=template UUID`, body with request ID,
  expected head revision, label and brand.
- Archive: `operation=archive`, template target ID and body with request ID and
  expected head revision.
- Apply: `operation=apply`, workspace target ID and body with request ID, exact
  template ID/revision and expected settings revision.
- Recover: `{ "operation": "receipt", "requestId": "uuid", "scope": "brand-template.create" }`;
  the other scopes are `brand-template.revise`, `.archive`, and `.apply`.

The CLI never follows redirects or retries a mutation automatically. An
unconfirmed response requires recovery of that request ID before deciding
whether to resubmit the identical private input. It prints only the sanitized
receipt. HTTPS is required except for explicit loopback fixture origins.

## Audit browser checks

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts --software-plans
# In another terminal, use the disposable launcher's fixture.json:
node scripts/platform-console/operator-audit-browser-qa.mjs /absolute/path/to/fixture.json
```

On 2026-11-22, four scenarios passed: real OTP with operator access and owner
403 through the Nitro proxy; scope isolation and the exact template revision
link; removal of records and operator navigation after a simulated API 403;
and 390 × 844 light/dark layout with no uncaught browser errors. The script
uses actual stored audit events from two synthetic organizations and a brand
template created through the platform API. The API test covers real operator
revocation; the browser's 403 scene isolates the client response to denial.

## Full browser and runtime acceptance

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts --operator-console
# In another terminal, use the disposable launcher's fixture.json:
node scripts/platform-console/operator-console-browser-qa.mjs /absolute/path/to/fixture.json
```

The launcher creates a disposable PostgreSQL instance and mailbox, snapshots
its built Nuxt console into the temporary HOME, and starts two isolated
`server/index.ts` runtimes with HTTPS fixture fronts and current C3 bindings.
It starts with the licensed extensions disabled. Both operators are granted
through the same private CLI used in production; the fixture-only HTTPS
control revokes an operator through that CLI. No configured models, live mail,
payment account, production workload or customer data is contacted.

On 2026-11-22, all eight browser scenario groups passed:

- OTP-backed live operator gate across SSR, Nitro and the direct platform API;
  owner, admin and member cannot access operator pages. A platform operator
  without tenant membership cannot read the tenant's members or devices.
- Bounded user and organization lookups, including an empty search and precise
  details, without putting other users' records in the SSR payload. The organization
  links open the matching software workspace list and prefill the brand search
  while still requiring explicit selection of the organization and workspace.
- Template form validation and lost success recovery using the same request ID
  and body. Tab storage holds only recovery metadata; it contains no brand input.
- Two separate operators produce a revision conflict; the original draft is
  retained and must be explicitly rebased. Older versions remain unchanged.
- An explicit application of historical template v1 changed alpha desired
  settings from v1 to v2, without changing its budgets or rates. While alpha's
  runtime poll was paused the UI reported a pending installation and its HTML
  stayed at the old brand. After resume, C3 acknowledged snapshot v4, the
  actual runtime served the selected brand from `/api/brand`, and HTML title
  and favicon changed. Beta's desired settings, HTML and applied revisions
  stayed unchanged throughout.
- An older target response cannot overwrite a different selection. Missing
  branding entitlement and an unbound target reject writes.
- Organization and platform audit are separate and link to the exact revision
  or workspace. Archiving preserves history while blocking a new application.
- 1440 × 1000 and 390 × 844 light and dark layouts fit. Real mid-session
  revocation removed the visible rows and operator navigation, denied reload
  and API use with the same cookie, and did not affect the second operator.
  No external image requests or unexpected browser errors were observed.

Evidence: `/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-console-fixture-P5QY5D/`.
`operator-console-browser-qa.json` records the synthetic operation and audit
IDs, exact versions, and checks; `operator-brand-*.png` records the four
appearance and viewport combinations. The launch-owned listeners, child
processes, database container and temporary HOME were removed after the run.

`pnpm console:check` and `pnpm platform:check` passed, as did 70 console tests
and 15 production Nitro proxy tests, including exact 512 KiB brand create and
revise paths. Complete fleet lifecycle, real payment acceptance, migration of
customer data, deployment and `enterprise/` removal are separate checks.

## Current operator workflow (2026-11-23)

当前 O1–O4 流程已通过[原审查者的独立复核](../../.superpowers/sdd/2026-11-23-momo-operator-current-review/actual-workflow-review.md)，报告摘要为 `75c7ef933c1ba72b390ee1182aa537f6206d5736d0541afd0404ba5f02de6fc6`。这轮关闭了当前构建与操作记录缺少身份绑定的问题；上面 November 22 的记录保持历史归属。

[完整操作报告](../../.superpowers/sdd/2026-11-23-momo-operator-current-workflow/report.md)和[82项证据清单](../../.superpowers/sdd/2026-11-23-momo-operator-current-workflow/final-evidence-manifest.json)绑定本轮命令、结果、界面、迁移与清理。初始5,026项源码加18项、78项普通依赖补录共5,122项，验收后与当前工作区一致；私有 Nuxt 产物为541个文件和9个内部相对链接，构建清单摘要 `2eb45ab46d146cdbfcb887fcdbcf7c9db0e49e97e38c9877ee653e603e045a27`。共享 `.output` 未修改。使用本机缓存的 PostgreSQL、Node24.13.0、Nuxt4.6.4、Playwright1.62.1和Chrome157；未安装依赖或接触日常数据。

- 目录2组、品牌模板4组、审计2组、当前 Nitro 代理11项、平台类型检查及私有生产构建通过；原定向页面测试与检查按相同源码复用。
- 当前浏览器8组通过，包括选中同一v1或当前v3后保留已确认工作区、切换版本后重新选择、Tab／ShiftTab和前进后退。实际 alpha 绑定版本保持1，设置1→2、应用快照3→4；暂停轮询时HTML不变，恢复后品牌、标题与favicon更新，预算和售价保留。beta在应用边界保持不变，之后主动撤销beta权益属于另一个拒绝场景。
- 新库、0015→0016→当前的升级、真实 PostgreSQL 容器重启和两个先后平台进程通过；用户、组织、模板、回执、设置、审计及迁移校验和保持一致。普通编辑与模板应用实测一次提交／一次409；归档竞争观察到合法的先应用后归档顺序。
- 10,000条合成审计的组织查询使用组织索引，扫描27条；平台范围在50%空组织分布下选择顺序扫描／排序，匹配5,002条。这是该数据分布的观察，未证明生产规模性能。四张1440／390明暗截图覆盖所示归档详情，未作为所有表单或完整无障碍验收。

复现使用该轮私有 `candidate` 下的标准 `fixture.ts --operator-console`，再将新生成的 `fixture.json` 传给保留的 `operator-console-browser-qa.mjs`；本机已安装的 Playwright 应使用 `index.mjs` ESM入口。确切命令、工具路径及失败后修正均在完整报告和命令回执中，重放应写入新证据目录，保留本轮冻结记录。

实际 launcher、Nuxt和两个运行端已退出，13个确切端口关闭，主流程数据库按完整ID确认删除，两个临时HOME已删除；后台与迁移尝试另有清理回执。两处回执精度限制保留：构建命令没有开始时间／日志摘要字段，但日志已由证据清单固定；`state_before.command` 因Python列表复用被序列化为after文件名，未改动的runner和独立before文件证明实际前态，不能把该命令字段当作原始argv。均未重写历史回执。

本轮不包含被拒绝的C2／P1审查或测试；全平台套件、完整发布、生产部署、客户迁移及 `enterprise/` 删除仍未验收。

## Fleet 只读查询

2026-11-23（Asia/Shanghai），以下两个流程使用了各自记录摘要的 Nuxt
生产构建和独立 PostgreSQL。夹具只登记合成任务和工作区，未派发任务或操作主机。

- **主机任务：** 登录控制台，在运营导航选择「主机任务」，输入完整任务 ID 后点
  「查看任务」。对处于 `queued` 的任务，页面显示「等待执行」、任务 ID、主机 ID
  和按登记顺序保存的目标工作区；刷新只发送 GET。实际验证了两个任务之间切换、
  延迟的旧响应不覆盖当前结果、未知 ID 显示 404，及撤销运营权限后清除页面数据。
  同一会话通过 Nitro、直接 API 或重新加载页面都被拒绝。六张任务相关表的摘要
  在整个流程前后相同，1440 和 390 像素的明暗主题均已检查。
- **已删除工作区：** 运营查询覆盖分页、503 后重试、切换组织时隔离延迟响应、
  空状态和真实撤权。夹具预置删除记录，未从运行中删除任何工作区。

任务详情的 `GET /api/platform/v1/operations/fleet/jobs/:id` 返回
`{ job: FleetJobSummary }`，每次检查当前平台运营权限，响应为 `private, no-store`。
下述旧候选只包含查询；本轮新增的登记和租户进度见后文。主机执行及 Linux
生命周期仍无验收结论，恢复或回滚入口仍未开放。

用明确选定的私有 Nuxt 构建、独立数据库和本地 Playwright 重放任务查询（以下为
工作区根目录中的命令）：

```sh
node --experimental-strip-types scripts/platform-console/operator-fleet-jobs-browser.node-test.mjs \
  --inspect-console /private/tmp/momo-fleet-console-EXAMPLE/apps/console/.output /absolute/new-inventory.json
MOMO_VERIFY_FLEET_CONSOLE_CANDIDATE=/private/tmp/momo-fleet-console-EXAMPLE/apps/console/.output \
MOMO_VERIFY_FLEET_CONSOLE_TREE=在上一步核对的摘要 \
OMB_VERIFY_PLAYWRIGHT=/absolute/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/chromium \
node --experimental-strip-types --test scripts/platform-console/operator-fleet-jobs-browser.node-test.mjs
```

验收运行使用摘要 `8d95d09ae3ccb7ae9ce8df7a67f59e7529cdedf51d28031c5a1c31a78ba740a7`；
[浏览器记录](../../.superpowers/sdd/2026-11-23-momo-fleet-jobs-console/browser-handoff.md)
保存操作、明暗主题截图和精确清理收据。
[后端记录](../../.superpowers/sdd/2026-11-21-momo-fleet-replacement/f5-job-read-evidence/report.md)
保存接口和隔离回归的证据。
[归档查询记录](../../.superpowers/sdd/2026-11-21-momo-migration-release/task-p5-deleted-workspaces-console-2026-11-23.md)
是另一份构建的结果，不能合为最终候选的整体通过记录。

### Fleet 登记、原请求恢复和租户进度

2026-11-23 的后续候选摘要为
`803cb8d8ee51a989aed89e2d125b15347a68541b1260e1f5846473eeb21a7243`，
源码集合摘要为 `a3336098cbaf18890bddc678e36c432a49f71d16dd57e31f043d702751f58404`。
[源码清单](../../.superpowers/sdd/2026-11-23-momo-fleet-console/source-sha256.json)、
[构建与浏览器记录](../../.superpowers/sdd/2026-11-23-momo-fleet-console/verification.json)
和[独立复核](../../.superpowers/sdd/2026-11-23-momo-fleet-console/independent-review.md)
分别保留。上面的浏览器命令可复现本轮脚本；需选用对应的新生产构建并重新核对摘要。

运营者进入「主机任务」后查找工作区，选择当前允许的操作并登记。彻底删除需要
输入完整工作区名称，确认框默认焦点为取消。请求结果未知时保存原请求；实际
验收中平台先提交登记，夹具丢弃其 `202` 响应，再撤销该主机。目标查找返回
`404` 后刷新页面，仍可逐字节重放原请求，取回同一任务；数据库只有一条对应
任务和一条 outbox。目标不可用时不能新建操作，运营权限撤销会清除重试记录。

组织用户在工作区设置页单独查看操作进度及当前生命周期，手动刷新只发送 GET。
主机成功回执显示为等待平台确认；批次只显示整批状态和更新时间，不暴露其他
工作区、主机、当前目标、phase 或错误。切换工作区或组织后，旧响应不会覆盖
当前页面。1440 和 390 像素的明暗主题、键盘操作、跨租户拒绝及撤权均已覆盖。

本轮 11 项浏览器流程、相关类型检查及生产构建通过。独立复核重算了 659 个
候选产物条目，确认相关源码一致、精确数据库容器和两个子进程退出、临时 HOME
删除及六个端口关闭。活跃与终态进度由隔离数据库预置；没有派发主机任务或
执行生命周期操作。此结果不覆盖生产代理、C2、支付及最终联合候选。

# MoMo 个人 24 小时任务执行实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不依赖 enterprise 的单机 Linux 服务上完成个人任务配置、实际调度、桌面断开期间运行、结果查看和恢复交付。

**Architecture:** 现有桌面连接一个普通自托管工作区，模型经个人 New API Key 调用；调度、记录和工具在同一个 Linux runtime。复用现有 systemd、配对与备份，不启动企业控制面。

**Tech Stack:** 现有 TypeScript/Node 24+、React/Electron、Linux systemd、New API；沿用当前锁定依赖。

**Spec:** [个人 24 小时任务执行方案](../specs/2026-11-25-momo-personal-always-on-design.md)。

## 2026-11-30 执行记录

已完成专用 Linux 部署与独立桌面普通配对、控制台原密钥流程、合成模型聊天与一次工具执行、原界面创建和实际到期运行、桌面退出期间执行、systemd 进程恢复、主机重启补跑，以及独立持久目录的加密备份恢复。具体结论以[同候选验收记录](../../verification/momo-personal-always-on.md)为准；下方原始清单继续保留完整要求，不能将当前演示等同所有退出条件通过。

Task 2 已补齐实际文件读取、Ask 允许一次、合成摘要与原会话/Run logs 结果，以及两条 New API 消费关联；真实 OmniFlow 调用仍未通过，模型清单读取 200 不作为推理通过。用户已明确本轮验收不限制额度；06:40 经 New API 单次真实请求返回上游 502，正在等待 OmniFlow 关联诊断，未盲目重试。Task 4 的正式观察于北京时间 2026-11-30 00:49:12 开始，最早 2026-12-01 00:49:12 满 24 小时，届时还须读取运行记录。观察窗口内已补桌面退出/重连与 systemd 恢复后实际到期，另已验证 Linux 安装包在模型请求中途 SIGKILL 后同 run/thread 恢复、等待授权并完成；超过 12 小时 Missed 由同候选现有隔离测试补证。企业路线、macOS 独立账号与系统加密验收仍按原范围保留或暂缓，不作为个人方案完成前提。

## Global Constraints

- 一台 Linux 主机，一个非 root 服务用户，一个独立持久数据目录。
- 开发验证使用可销毁 Linux、临时 HOME/数据、样例资料、测试模型和测试钱包；不操作用户日常数据或真实余额。
- 本轮不删除 `enterprise/`，不修改原授权校验，不恢复被拒 C2/P1 操作，不开展企业专项。
- 保留全部未提交成果；原企业方案与验收条件不改变。
- 不新建调度器、监督器、持久队列、平台认证或观察器；只有实际阻断允许最小修复。
- 不发布或默认安装上游包；交付使用当前源码的固定私有包和摘要。
- 时区显式为 `Asia/Shanghai`；只证明已配置并实际演示的任务类型。
- 真实个人渠道使用与隔离验收分开，需要指定环境、凭据和试用预算。

本轮未修改产品服务、配对或模型驱动源码；服务/配对条件式回归不触发全套重复运行；新工具接线只补跑既有 `server/openai-tools.e2e.test.ts`，3/3 通过。新样例的实际回执解析失败仅修复隔离 provider，保留首次失败并以修正版重新完成整条样例流程；该 provider 与正式观察的模型/Key/任务分开，原观察配置未变。

## Task 1：S1 单机运行与桌面连接

**复用文件：** `scripts/build-npm-package.mjs`、`scripts/bundle-server.mjs`、`server/cli.ts`、`server/service-cli.ts`、`server/service-unit.ts`、`server/pair-cli.ts`、`docs/self-hosting.md`。

**产出：** 当前候选及摘要、目标架构记录、专用实例地址和普通配对成功证据，交给 Task 2；不在报告中记录配对码或凭据。

- [x] 记录当前源码和未提交内容的边界，沿用已有成果；确认目标架构和可销毁 Linux，不使用日常服务。
- [x] 在当前源码的专用副本、空 Vite 环境目录中，通过现有 `pnpm build:server`、`pnpm exec vite build` 和 `node scripts/build-npm-package.mjs` 形成一个当前候选；仅在干净专用暂存区打包，不覆盖已有交付件。
- [x] 核对候选不含企业 overlay、测试凭据或用户数据；以固定 Node 和普通用户安装到专用路径，保留现有打包检查器回执。旧 arm64 候选证据不自动转用于其他架构。
- [x] 通过安装后的 CLI 启动普通 `serve`；仅在该实例使用现有配对入口。核对没有原企业环境、平台 binding 或 Fleet 依赖；普通未配对请求仍拒绝。
- [x] 用隔离桌面配置连接该实例，查看真实会话并确认断开/重新连接仍为同一个工作区。保留日常桌面与现有演示数据。
- [x] 有实际失败时，先用现有测试复现并作最小修复；不为成功路径新增基础设施。仅修改服务/配对时运行对应回归：

```sh
pnpm exec vitest run server/service-cli.test.ts server/service-unit.test.ts server/pairing-base.test.ts
```

**退出条件：** 当前个人候选在 Linux 无企业目录时实际运行，隔离桌面普通配对成功；不以仅生成服务文件或健康 200 替代完整连接。

## Task 2：S2 New API 与真实任务结果

**复用文件：** 现有 `openaiCompat` 驱动、`server/openai-tools.e2e.test.ts`、`server/routines.ts`、现有 Automations/Run logs；`docs/verification/openai-tools.md`、`docs/verification/routines.md`。

**输入：** Task 1 的同一候选和实例；独立测试 New API、测试钱包与合成上游。

**产出：** 一条实际聊天/工具执行及一项保存的定时任务，包含任务 ID、会话 ID、结果与网关日志关联，交给 Task 3。

- [x] 复用现有 New API 演示构造方式建立专用测试网关；私密文件保存测试 Key，不输出到聊天、命令行或证据。配置一个允许模型并检查模型清单。
- [x] 通过隔离桌面向同一 Linux 实例发送样例任务；验证 New API 收到实际请求、桌面显示回复及必要工具执行。需要工具时用真实工具写入专用测试目录，不以脚本预置文件冒充模型执行。
- [x] 在现有界面创建一个短期到期任务，时区 `Asia/Shanghai`；结果进入既有会话/Run logs。权限不足必须显示等待/失败，不放宽全局审批。
- [x] 核对任务定义、下一次时间及真实 Scheduled 触发记录，区分手动 Run now；核对两次模型请求分别对应两条不同的网关消费记录，合计记账 6 点；本次未做钱包余额前后对账。
- [x] 如模型接线发生修改，定向运行 `pnpm exec vitest run server/openai-tools.e2e.test.ts`；调度 UI/HTTP 验证沿用 `docs/verification/routines.md` 和 `scripts/verify-routines.ts`，不新增第二套调度测试框架。
- [ ] 用户已指定环境并解除本轮测试费用上限；真实渠道单次请求返回 502，待上游诊断后用专用真实渠道 Key 完成本人样例任务。前述自动化验证仍使用假模型；S2 保持合成环境通过、真实使用未验收。

**退出条件：** 经网关的样例任务有可核对结果、保存的任务定义和实际到期触发；现有聊天成功不能单独计为定时任务可用。

## Task 3：S3 桌面断开与 Linux 恢复

**复用文件：** `server/service-cli.ts`、`server/service-unit.ts`、`server/routine-catch-up.ts`、`server/routine-recovery.ts`；服务/调度现有回归文件。

**输入：** Tasks 1–2 的同一候选、数据目录、模型和任务；只在该可销毁实例执行中断。

**产出：** 实际服务安装/开机启用、客户端离线触发和重启恢复记录，交给 Task 4。

- [x] 用安装后 CLI 的 `service install` 生成 unit，核对固定 Node/包路径、独立 HOME、数据目录、非 root 用户及现有 `Restart=always`；已有同名服务时拒绝覆盖。再仅对可销毁主机执行其打印的安装命令，记录实际服务启用状态。
- [x] 断开隔离桌面，跨越一次真实任务到期；服务器留存 Scheduled 运行与结果。重新连接后在同一工作区查看它。
- [x] 在任务间隔内终止该测试服务进程，确认由现有 systemd 恢复；再重启专用 Linux 主机，核对服务实际开机启动、原任务和历史保留、下一次到期执行。
- [x] 在专用任务上验证停机追赶/中途失败的既有语义，核对 Missed、失败/中断和需要用户处理；不自动重放未知外部副作用。
- [x] 只在相关代码改变或既有证据不覆盖时运行下列定向回归；它们不替代实际 systemd 验收：

```sh
pnpm exec vitest run server/routines-startup.test.ts server/routine-recovery.test.ts server/routine-recovery.e2e.test.ts server/routine-catch-up.test.ts server/routine-unattended-approval.e2e.test.ts
```

**退出条件：** 客户端断开时实际执行；进程/主机恢复后仍是同一工作区并继续后续任务；没有双调度器或重复服务。

## Task 4：S4 备份、24 小时观察与移交

**复用文件：** `scripts/verify-workspace-backup.ts`、`docs/verification/workspace-backups.md`；Tasks 1–3 的同一候选。

**新建交付文件：** `docs/verification/momo-personal-always-on.md`、`docs/verification/evidence/momo-personal-always-on-2026-11-25/`、`docs/personal-always-on.md`。不创建新监督/观察服务。

- [x] 在新测试目录按现有备份契约恢复样例工作区；核对会话、文件、任务定义与历史，明确凭据/配对不迁移、任务恢复后暂停。重新配置测试连接并显式启用样例任务，再观察一次触发。
- [ ] 以最终候选进行至少 24 小时实际观察，采用低频任务、实际时间和现有运行记录；保存开始/结束时间、客户端离线区间、恢复事件、成功/失败结果。不能用加速时钟代替时长，不创建 Codex 定时任务来代替产品调度器。
- [x] 若相关源码或配置改变，补受影响验证并重新开始相应观察。合成上游与真实渠道的结论分别记录，不合并为真实业务运行通过。
- [ ] 对候选、必要接线与最终完整流程进行一次独立复核；[当前合成部署复核](../../verification/evidence/momo-personal-always-on-2026-11-30/closeout-independent-review.md)已归档，最终新结果仍须核对。
- [x] 编写个人操作说明：固定包身份、安装/服务激活、连接/配对、模型配置、定时任务、Run logs、停止/启动、手动更新、备份恢复和已知限制。例子不含真实密钥或可直接访问日常实例的凭据。
- [x] 更新 `docs/platform/implementation-status.md` 的个人阶段状态，保留原企业各项未完成标记。实际个人部署仅在用户指定目标后执行；本任务不发布软件或购买资源。

**退出条件：** 运行、断开、恢复、结果与备份形成同候选证据；观察满 24 小时；真实渠道尚缺或用户暂停的项目明确列出，不称为全部完成。

## 执行顺序与成本

Task 1 → Task 2 → Task 3 → Task 4。可以并行做只读复核和文档，但同一候选的构建、服务与数据操作串行。AI 操作粗估 8–16 小时，另留 24–48 小时观察；新业务连接器、环境/渠道等待另计。

企业平台延期不影响本计划的普通配对和个人 Key；以后需要多租户开户、统一登录、成员/额度管理时，按原企业方案重新评估，不在本轮偷加控制面。

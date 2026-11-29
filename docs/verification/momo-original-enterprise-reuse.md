# 原企业功能复用接入（2026-11-23）

用户已将本轮目标改为复用原企业功能，先接入 MoMo 用于学习、评估及演示，后续再逐步自主替代。本轮不删除 `enterprise/`，也不把企业复用记为替代完成。修改前基线及未提交内容已保留在 [基线快照](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-reuse-baseline-1/manifest.json)。

## 已接回的流程

| 模块 | 当前启用路径 | 尚未证明的部分 |
| --- | --- | --- |
| Fleet 主机执行 | 原 `fleet.ts` 规划器 → `fleet-cli.ts` 执行器 → Linux 用户、systemd、Caddy、nftables；原 `fleet-agent.ts` Unix socket | 主机串行核心生命周期已实测；平台同步、并发与生产恢复另验 |
| Fleet 管理界面 | 原 MoMo 应用的设置 → 工作区／Installations → `/api/fleet` → 原 agent | 同时需要登录管理员、实时 `admin` entitlement 和可用 socket；当前没有有效 key，页面不开放 |
| 企业加载与状态 | 原 `loadEnterpriseLayer`、签名验证、`/api/edition`、启动及设置中的许可状态 | 未验证有效许可证下的成功流程 |
| 原托管登录 | 完整 `OMB_ADMIN_*` 原配置 → 原 enterprise adapter | 无 key 和兼容身份服务，当前明确拒绝；不退回邮箱或配对 |
| MoMo 现有业务 | 品牌、预算、报价、账号、Nuxt 控制台与 New API 的既有成果保留 | Nuxt 的工作区登记／v2 主机任务没有自动变成原 Fleet 创建；不能把登记当作运行成功 |

原企业 adapter 仅在完整原托管配置且没有 MoMo 平台 UUID、binding、token-file 身份时选择。此路径使用原配置和受管模型政策，不同时运行自主托管 adapter 或 MoMo snapshot 状态源。MoMo 绑定路径保持原关闭边界。原 v1 Fleet 拒绝 v2 registry 及新版安装标记，不迁移或改写这些数据。

`fleet upgrade` 当前明确拒绝自动升级。原上游 `openmausbot@latest` 安装没有恢复；MoMo 固定版本发行包与既有升级／回滚能力仍需后续最小接线。

## 配置与阻塞

1. **有效许可证缺失**：用户已确认当前没有版权方签发的 `admin` key。原签名、公钥、到期及 entitlement 校验保留，没有生成可通过验证的测试许可证。有效授权到位前，企业管理及托管正向演示受阻。
2. **身份服务缺失**：原 adapter 需要 HTTPS 管理门户，以及 `/connect`、`https://identity.example.test/api/handoff/consume`、`https://identity.example.test/api/handoff/check`；`identity.example.test` 是外部身份服务的文档占位主机，这些不是 runtime 路由。本仓库 enterprise 层不自带这个外部控制面。MoMo 现有登录与 handoff 接口尚未证明和此协议兼容，不能直接改个域名就声称接通。
3. **授权环境分开**：原 root agent 的 systemd unit 不自动继承控制台服务器的 `OMB_LICENSE_KEY`。合法 key 到位后，还需给 agent 单独设置受保护的服务环境，再验证新租户的授权环境传递；不能把 key 放进命令行。
4. **New API 联合调用**：原 Fleet 受管模型地址受原门户 origin 和工作区路径约束，当前 MoMo/New API 已有接入成果不能自动等同于原门户网关兼容。需要同一工作区、相同授权与模型凭据的连续验收。
5. **继承运行限制**：原 agent 内部串行处理变更，直接 root CLI 与另一进程没有共享该队列。本轮仅串行运行；没有宣称跨进程并发、断电恢复或生产可用。

源码评估与生产权利分别按 [enterprise/LICENSE](../../enterprise/LICENSE) 记录。保留许可证和版权声明；默认构建继续排除企业 overlay。学习评估从本地源码加载时显式设置 `OMB_ENTERPRISE_DIR`；生产启用、第三方托管及分发仍须满足原许可条件。

原配置接线项如下，均为环境配置，不接受来自租户页面的值：

```dotenv
OMB_ENTERPRISE_DIR=/absolute/path/to/enterprise
OMB_ADMIN_URL=https://admin.example.test
OMB_ADMIN_WORKSPACE=alpha
OMB_ADMIN_MEMBERSHIP=portal
OMB_PUBLIC_URL=https://alpha.example.test
```

不要在同时配置原 `OMB_ADMIN_*` 和 MoMo binding 身份的进程中尝试启用两条托管路径。`OMB_LICENSE_KEY` 待合法材料到位后通过受保护的服务环境配置；本记录不包含任何 key。

## 已有验证证据

- [原 Fleet 恢复](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-fleet-restoration.md)：原五个受影响 suite 通过；仅 OS 记录型依赖、临时文件与 Unix socket，不代表 Linux 实际创建。
- [原 enterprise runtime](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-enterprise-runtime-restoration.md)：真实 core 隔离服务器中缺 key／错 key 的原托管入口及 readiness 均为 503，邮箱／配对为 403，子进程和精确 fixture 目录已清理。
- `server/routes/status-fleet.test.ts`：管理角色与实时 entitlement 双重拒绝、原有操作映射、有界请求、缺 socket、传输故障以及原 edition 成员过滤。
- 本轮补充的两个实际错误修复：无效品牌 JSON 只返回固定错误；socket 组设置失败不回放子进程输出，并关闭已创建的监听。
- [聚焦独立复核](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-reuse-review.md)：当前恢复接线未发现阻断隔离学习演示的新增问题；许可与外部服务、授权环境和并发限制保留。

当前 `pnpm build:server` 已通过。构建 `dist-server/index.js` 的 SHA-256 为 `5d0a1e73a756fd1352c51df548cb93c914cb4bae7dba641c0d2c003ee1e9c8d0`，`openmausbot.js` 在 retained 删除修复后为 `e6aef255a5ed1c01b010676b28dddb7904221d14334a828397f422a32b724fb6`。不含 enterprise overlay 和新 native 观察器，未签发、发布或部署生产。

## 实测流程与未完成边界

同版构建已在一台无宿主挂载的全新 Ubuntu ARM64 VM 完成原 Fleet init → 创建合成 `alpha` → 实际租户进程健康 200 → CLI 与 operator 经 Unix socket 读回 `active`。主进程 PID 为 1304、系统用户为 `omb-alpha`；agent socket 为 `root:momodemo`、`0660`。guest 核对全部 2,039 个构建文件摘要，旧包只提供 Linux Node 24.19.0 和离线依赖。4 个 guest 单元已停止、VM 与专用目录已删除、SSH 端口已关闭。见[实测结果](../../.superpowers/sdd/2026-11-23-momo-fleet-integration-assist/actual-prep/reuse-flow/core-linux-1/result.json)。

此结果只覆盖主机执行和回读，不含公共 DNS／HTTPS、邮箱投递、企业管理 UI、登录或模型调用。初始 CLI 构建为 `a88d819f…`，不能和后续修复候选混为同版。

其后旧候选在新的 Linux fixture 中完成主机 allow-list 成员增删、暂停／恢复、保留数据删除及拒绝名称复用，`beta` 保持原进程、健康、配置、路由与围栏。彻底删除 retained 工作区实际退出 2，保留[原失败与清理证据](../../.superpowers/sdd/2026-11-23-momo-fleet-integration-assist/actual-prep/reuse-flow/core-linux-lifecycle-1/result.json)。问题仅为 `deletePlan` 的普通状态 guard 拒绝 retained。

已做一行最小修复：仅显式 `keepData=false` 的 retained 彻底删除进入原删除步骤；不改变 root、CLI `--yes`、API 管理员与实时 entitlement 校验。provisioning/error 仍拒绝；新增断言覆盖未确认 retained 删除不执行、原 registry 和相邻工作区不变。70 项受影响测试、定向 lint、构建和局部独立复核通过。

修复后的 CLI 构建 `e6aef255…` 已在另一台全新、无宿主挂载的 Ubuntu ARM64 VM 完整通过相同 guest 脚本和原断言：创建 `alpha/beta` → 主机成员配置增删 → 暂停 `MainPID=0` → 恢复 `active` 且 health 200 → 保留 UID、数据、哨兵、名称、端口和内核围栏 → 拒绝同名重建 → 显式彻底删除。最后 `alpha` 账号、主目录、registry 记录和内核围栏全部消失，`beta` 的进程、配置和路由保持、健康仍为 200。5 个单元已停止，VM、宿主专用目录均已删除，SSH 51006 已关闭。见[最终主机生命周期结果](../../.superpowers/sdd/2026-11-23-momo-fleet-integration-assist/actual-prep/reuse-flow/core-linux-lifecycle-2/result.json)。旧候选失败保留，未拼接为新候选通过。

以上成员结果仅证明租户 allow-list 文件生效配置被正确写入和读回，不代表平台成员同步、真实登录及已登录会话撤销完成。串行隔离验收也不证明跨进程并发、升级回滚或联合恢复。

完整的“控制台创建 → 登录授权 → New API 模型调用 → 控制台真实状态”尚未完成；待合法许可和配套服务可用后再贯通，不用 CLI、诊断或组件结果替代。

C2 托管认证、支付 P1 既有审核拒绝不重试、不转交、不绕过。macOS 独立账号及系统加密仍按用户要求暂缓。旧替代方案中的剩余项保留为后续计划。

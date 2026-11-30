# MoMo 平台接入与后续替代进度

更新日期：2026-11-30（Asia/Shanghai）。完整企业方案尚未验收；个人隔离演示已部署用户指定服务器，合成资料任务及运行中恢复已通过，真实模型与完整 24 小时观察尚未验收。以下区分源码测试、独立打包测试和跨服务验收；每行的“通过”只适用于该行所列范围。

同日 15:45 已完成并部署用户确认的邮箱密码流程：桌面独立登录／注册／找回密码入口、Nuxt Cookie 登录、同一 New API 用户及钱包、模型实际扣量、跨端重置撤销旧 Key／会话及桌面同账号恢复均由同一候选联合通过。新安装版已重启并实际看到中文登录页，服务器个人任务进程保持。新流程与旧 OTP 历史记录的区别、既有账号设置首次密码的方法和未绑定原生用户／MFA 等边界见[邮箱密码账号接入](password-account-2026-11-30.md)。

本轮已将上游正式版 `v0.1.187`（`238f2c67eae3`）的全部历史合并至 `codex/upstream-v0.1.187`，保留 MoMo 品牌、个人账号、平台／New API 接线和人工更新策略。最新生产 UI／server／companion 构建、隔离运行包及当前 Electron 个人账号 → 模型调用 → 扣量 → 退出撤权流程已通过，独立源码复核通过。源码同步和实际覆盖范围、数据格式 2 的升级／回退限制及候选产物见[上游兼容同步记录](upstream-sync-2026-11-30.md)。以下较早的个人服务器与企业阶段成果仍归属各自候选，不能自动升级为新版验收。

随后已按用户要求替换并启动完整 0.1.187 桌面，个人服务器于 12:27:26 完成固定包切换；9 个任务、1 个启用任务及原有历史保持，两端健康、控制台、网关和未配对浏览器拒绝检查通过。服务器实际 Node 的独立 fixture 完成合成对话、定时触发及重启保留，资源已清理。平台／控制台无功能差异而复用现役版本。详情见[实际部署与回退记录](deployment-2026-11-30-v0.1.187.md)。新版连续 24 小时观察尚未完成，真实 OmniFlow 和 OS 加密专项仍未验收。

同日 14:59 已启用用户授权的 QQ SMTP，15:01 由服务器产品 mailer 发出一次真实隔离验证码邮件，用户已确认收件。独立账号数据库中首次注册、登录、验证码哈希与重用拒绝、退出失效通过，测试资源已清理；现用桌面与控制台可获取真实邮箱验证码。未创建现役真实账号、授予管理员或迁移测试钱包，见[SMTP 接入记录](smtp-2026-11-30.md)。

桌面个人账号接线已完成本轮测试账号验收：现有邮箱 OTP → 个人钱包 → 有限模型 Key → Electron 私有运行时 → New API 对话、扣量和退出撤权。首次引导可进入账号设置，正常刷新保留在途模型任务；取消或退出清空旧验证码。最终同一候选完成真实组件／preload／控制器／utility、临时 PostgreSQL 与原生网关联调，相关独立复核通过。邮件、钱包加额、模型上游和存储适配器使用合成依赖；OS safeStorage 继续暂缓，不计为通过。arm64 本地安装包已构建、检查内容并在后续部署中实际启动完整打包主程序；未签名、公证。详情及演示截图见[桌面个人账号验收](../verification/momo-desktop-account.md)。

## 当前优先级（用户于 2026-11-25 调整）

优先交付[个人 24 小时任务执行](../superpowers/specs/2026-11-25-momo-personal-always-on-design.md)：一套普通单机 Linux 服务、现有桌面普通配对、个人 New API Key 和现有任务调度，不依赖 enterprise。2026-11-30 已在用户指定的全新 Ubuntu amd64 主机部署固定个人候选、New API、业务后端及控制台；管理入口通过 SSH 回环转发访问。业务后端负责测试账号与个人模型密钥，不接管个人运行时的普通配对认证。

| 个人流程 | 本轮实际结果 | 剩余条件 |
| --- | --- | --- |
| Linux 与桌面连接 | 无 enterprise 的固定运行包以 momo-runtime 运行；独立 Electron 配对成功，主机重启后重连同一工作区 | 同一 SSH 转发上的未配对浏览器实际 401；macOS 独立账号／系统加密仍暂缓，且不是本轮个人方案的完成前提 |
| 控制台 → New API → 任务 | 原 OTP 登录、个人钱包、创建／交付／确认密钥与列表可见；运行时使用该密钥，模拟聊天和 Ask 允许一次的固定文件 MCP 实际执行。Electron 原界面创建的 00:55 一次性任务也已真实到期完成，界面可查看结果 | 已补实际读取三条专用资料、Ask 允许一次、合成汇总 29.5、保存报告与两条网关消费记录合计记账 6 点（未核对钱包前后余额）；OmniFlow gpt-5.4-mini 的真实推理仍未成功；用户已解除本轮测试费用上限，06:40 单次真实请求返回上游 502，待关联诊断；持续观察不调用付费上游 |
| 桌面离线调度 | 确认独立桌面进程完全退出后，文本任务到期自动完成并保存结果；工具任务的授权等待记录保留 | 只证明已配置的文本与固定文件工具；未配置的工具、Mac 文件和外部授权不会自动迁移 |
| 进程／主机恢复 | systemd 在主进程退出后自动恢复；整机重启后六服务自启，同工作区与历史保留，停机期间到期任务自动完成。新增实际模型请求中途 SIGKILL 后，同 run/thread 标记 restarted、首次请求该次读取的 Ask 授权，获准后完成；超 12h Missed 由同候选现有隔离测试补证 | 24 小时稳定观察仍在进行，单次恢复不能代替持续可用性 |
| 加密备份恢复 | 同候选恢复到独立持久目录，六项任务先全暂停；重接测试密钥、显式启用样例任务后真实 scheduled 完成。两线程七条原消息与三份样例文件内容一致，恢复目标已停止 | 服务器工作区外的演示文件、New API SQLite、平台 PostgreSQL 和私有配置不在工作区备份范围；不声称整机联合恢复 |
| 24 小时观察 | 旧版 2026-11-30 00:49:12 +08 开始，每 30 分钟使用合成模型，经原调度器执行；截至 06:42 窗口内 12/12 次完成，无漏跑或重复到期记录，已补窗口内断开、恢复和后续到期；12:27:26 已切换 0.1.187 | 旧版记录保留为历史；新版连续 24 小时最早 2026-12-01 12:27:26 +08 后核对，不能拼接跨版本记录，当前不能计为通过 |

复现与证据见[个人验收记录](../verification/momo-personal-always-on.md)，连接及使用见[个人常驻操作说明](../personal-always-on.md)。本轮未修改产品底层或重新实现调度器；沿用当前源码固定候选和既有 API。SMTP 已在后续接入 QQ；支付及企业托管继续关闭，测试钱包额度不是实际充值。

原企业自主替代、原企业复用接入及商业平台联合交付延期，待用户规模和管理需求增加时重新确定优先级。全部代码、未提交成果与验收记录保留；原方案功能及删除门槛不变，个人阶段完成不能标为原企业方案全部完成。下方 2026-11-23 的范围和结果作为此前阶段记录保留。

## 此前执行范围（用户于 2026-11-23 调整）

本轮优先复用原项目 `enterprise/` 和配套 Apache-2.0 Fleet 核心，接入 MoMo 品牌、部署配置及已有模型服务，用于学习、评估和实际流程演示。企业代码自主替代、移除目录以及仅为替代路线服务的 P0–P6 剩余开发和专项验证暂停，转入后续计划。下面的旧替代验收记录继续保留，不能据此推断本轮已完成或仍须扩建替代基础设施。

- **恢复复用**：原 Fleet 规划器、CLI 执行器、root agent、Unix socket API 桥接和现有管理页面；原 enterprise 动态加载、版本与许可证状态、托管访问适配器。
- **最小接线**：复用实时 `admin` entitlement；原 `OMB_ADMIN_*` 托管配置和 MoMo 平台绑定模式互斥，避免两套认证或状态接管同一请求。原 Fleet 仅接受原 v1 布局，不操作现有 v2 安装；自动安装上游 `latest` 继续禁用。
- **保留成果**：基线 `0615d300c77e7f92531003f530b01f8bd570e978`、分支 `codex/next-task`，修改前字节与全部 tracked diff 已保存在 [original-reuse-baseline-1](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-reuse-baseline-1/manifest.json)。既有替代源码和验收记录保留，不整体回滚。
- **实际阻塞**：用户当前没有版权方签发的有效 `admin` 许可证，配套 `/connect`、`/api/handoff/consume`、`/api/handoff/check` 身份服务也未配置。企业管理 API 和托管登录继续按原校验拒绝启用；恢复源码接线不等于已可生产使用。许可、版权和授权校验均保留；企业层复用如实记为“复用”，不是“自主替代完成”。
- **交付顺序**：控制台创建 → Linux 实际启动 → 登录授权 → 经 New API 调用自有模型 → 控制台真实状态；随后成员、暂停恢复、两种删除及固定版本升级与回滚。缺少许可和外部服务的流程单独列为受阻，CLI 或诊断成功不代替完整流程。
- **原有限制继续生效**：C2 托管认证和支付 P1 已被拒绝的操作不重试、不转交、不绕过；macOS 独立账号与系统加密验证继续暂缓。停止旧 native 观察器修复和首次诊断专项扩张。

本轮接线和实测结果记录在 [原功能复用接入验收](../verification/momo-original-enterprise-reuse.md)。

## 本轮复用交付结果

| 流程 | 实际结果 | 边界与下一步 |
| --- | --- | --- |
| 原 Fleet 创建和主机启动 | 当前构建在全新 Ubuntu ARM64 VM 完成 init → create alpha → health 200 → list；真实租户进程以 omb-alpha 运行，operator 经 0660 Unix socket 读回 active | [同版结果及清理](../../.superpowers/sdd/2026-11-23-momo-fleet-integration-assist/actual-prep/reuse-flow/core-linux-1/result.json)。VM、临时目录及 SSH 已清理；不代表企业 UI、登录或模型成功 |
| 原企业 runtime 与管理 API 接线 | 原动态加载及实时授权、原 Fleet HTTP 桥、原 edition 状态恢复；真实隔离服务器缺 key／错 key 拒绝托管访问，实际 API 拒绝无授权 Fleet 读写 | [接入验收](../verification/momo-original-enterprise-reuse.md)及[独立复核](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/original-reuse-review.md)。缺合法 key、兼容身份服务和原门户 New API 路径联合接入 |
| 原 Fleet 串行主机生命周期 | 修复 retained 彻底删除状态阻断后，同一新候选完整通过成员配置增删、暂停恢复、保留数据删除、同名重建拒绝、彻底删除；beta 原进程、配置、路由和健康保持 | [当前候选实测及清理](../../.superpowers/sdd/2026-11-23-momo-fleet-integration-assist/actual-prep/reuse-flow/core-linux-lifecycle-2/result.json)。只覆盖主机 allow-list 与串行 CLI，不含平台同步、登录或生产并发；固定 MoMo 升级仍拒绝，升级回滚接线未完成 |

## 既有替代成果与后续清单

下表继续记录自主替代路线原成果及其验收范围；本轮原 core 复用的已通过流程以以上单列结果为准，不能混淆两种实现或不同候选。

| 工作 | 状态 | 已有结果及下一步 |
| --- | --- | --- |
| 平台账号与组织 | 基础验收通过 | 邮箱验证码、组织、成员邀请、角色、工作区登记、安装凭据；基础控制台浏览器14组通过 |
| Nuxt UI 控制台 | 基础、品牌设置、模型及工作区报表页面已验证 | 两个独立账号保存各自品牌，真实运行端确认应用；私有 Nuxt 生产构建配两个运行端验证报表权限、费用分列及 CSV 下载。两个页面分别有构建证据。 |
| 工作区设置与软件权益 | 设置、运行端和报表已有隔离验收 | 设置浏览器6组、OIDC浏览器10组已有通过记录。工作区报表已补齐真实 Nuxt 页面和跨 Nitro 断开/重试验证；后台绑定撤销保留独立证据；People/Slack 的托管组合另列。 |
| MoMo 软件套餐与权益 | 隔离验收及当前完整浏览器重跑通过 | 版本、发放、撤销、并发冲突和精确重试；此前 CLI、迁移、HTTP 及独立 New API 结算 7/7。2026-11-22 当前构建副本在新数据库上以原版浏览器脚本完整通过8/8，无页面异常，fixture已停止；先前创建套餐处偶发超时的原因未确认。证据见 `docs/verification/momo-software-plans.md` |
| 独立 New API 管理扩展 | 本地验收通过 | 钱包映射、幂等Key创建、短期交付、撤销、模型与消费读取；三数据库、多进程缓存撤销及慢缓存有界读取均已验证和复核 |
| 平台与网关联调 | 本地验收通过 | 平台46项、网关fixture4项、控制台22项、浏览器11组通过；最终慢缓存修复复核通过，lint7警告已清理并复核 |
| 本地品牌、预算、售价替代 | 自托管候选及控制台相关范围通过 | 修正三个帮助入口忽略工作区支持链接、品牌标语未显示、未查询发行源却显示“已是最新”、以及 BYOK 报价被估价覆盖。预算、月度提醒和原始报表金额见下方 E1/E4/E5。 |
| 桌面组织接入与模型桥 | A1–A4、C1 已通过；A5 系统加密暂缓验收 | 原五项及新增清理失败报告问题均已通过独立复审；已有27条原生消费记录与1257额度扣减一致的隔离证据。用户于2026-11-22决定先验证其他项目，独立macOS账号未创建，系统加密这一项保持未验收 |
| 独立托管认证 | 平台 handoff 已通过；C2 修复待复核 | 本地成员缓存问题已修复并通过116项受影响测试，覆盖合计227项；自动复核被工具策略拦截，尚未验收，生产授权仍关闭 |
| Linux Fleet | 固定选版、单实例重启和停止状态的实机观察通过；生命周期未完成 | 固定 arm64 归档 `8b71ba8e…` 已用于两个选版目录和双工作区 Ubuntu systemd 验证。alpha 停止但仍启用时拒绝确认；禁用后两个读回确认无任务、原进程退出、原网络空间无监听，账号和数据保留，beta 仍 HTTP 200。[停止证据](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-stopped/verification.json)与[选版证据](../verification/momo-fleet-release-selection.md#actual-systemd-selection)各自保留。平台登记与连接器断线回执已有隔离结果；租户进度查询及控制台登记已独立复核，包含主机撤销后的原请求恢复。新原生夹具完成首次写入、四处中断和已提交空存储重新打开共11个场景；[范围](../verification/momo-fleet-store.md#fresh-publication-and-committed-empty-store-reopening)仅限夹具，生产 writer 未启用。实际生命周期写入、受信生产监督、托管 readiness 与租户最终确认仍开放。 |
| OIDC | 协议、账号关联和独立浏览器/托管夹具验收通过 | 36 项协议、数据库和平台 HTTP 断言通过；生产构建的 Nuxt 上 10 个 HTTPS 浏览器场景通过，含两个独立签发方、过期、跨租户、显式工作区授权、退出和成员撤销。静默流 2.894 秒关闭；夹具注入运行时 readiness，未证明 C3 实机与生产 IdP 接入 |
| 支付 | G1–G4和C1控制台有本地通过记录；P1独立复核被拦截 | C1当前报告记录72项控制台、18项代理及9组Chromium场景通过，包括一次合成收银台提交；不等同P1/G5或真实商户验收。P1 客户端适配器/outbox 审查被自动审核以 possible cybersecurity risk 拒绝，未重试或绕过；支付默认关闭，P1/G5组合验收及完整A11尚未通过 |
| 原生模型价格说明 | M1–M5及合并候选的消费、页面、后端、同钱包组合与隔离启动验收通过 | 12笔原生结算逐笔一致，390px明暗主题费率可读；故障恢复、30次后端测试、同钱包充值消费及争议裁决均已复审；新增Linux进程启动完成74次HTTP检查、四次财务快照一致及日志退出清理的独立复审，仅限暂停支付的合成环境，生产接入仍待验收 |
| 运营查询、品牌模板与审计 | 当前私有构建的 O1–O4 完整操作流程已独立验收 | 当前源码、私有 Nuxt 产物和操作脚本身份已绑定；目录2组、品牌模板4组、审计2组、当前代理11项及浏览器8组通过。真实双运行时验证单工作区品牌应用、等待及确认、另一工作区不变、撤权、冲突与归档；同版本重复选择的修复已在当前页面实测。新库、0015→0016→当前迁移、真实数据库与平台进程重启、数据保留和并发写入也经独立复核。构建回执缺开始时间／日志摘要字段、before 命令记录存在可变参数历史，原记录及解释保留；全平台测试和完整发布仍开放。[当前证据与边界](../verification/momo-operator-console.md#current-operator-workflow-2026-11-23) |
| Fleet 主机初始化、凭据和离线包暂存 | 三项独立验证通过 | 新主机初始记录与平台注册使用一致的域名；隔离 PostgreSQL 证明用同一初始身份登记，以及轮换、撤销、提交结果不明和文件清理。普通用户暂存绑定初始路径，在写入前根据应用来源和配方摘要重新推导身份并匹配发行记录；已暂存摘要为 `89df62cd…` 的原始 arm64 重放归档，核对 2,718 个文件并确认清理，未启动归档内程序。见[复现与边界](../verification/momo-fleet-bootstrap.md)；主机安装、派发和升级未接通。 |
| Fleet 队列、领取与回执 | 事务内复核和连接器断线重放已有隔离证据 | 重新核对操作者权限、目标归属、排队顺序及恢复来源；到期任务保留占位并进入 `recovering`。隔离 HTTPS 中分别丢弃领取与最终回执的已提交响应，重开连接器后按同一标识重放，夹具主机只接收一次；工作区仍为 `running`，下一任务仍排队。[证据与复现](../verification/momo-fleet-dispatch.md)。生产主机执行、种子实际安装和租户最终确认仍未接通；平台种子交付见下方独立条目。 |
| Fleet 执行前撤权 | 平台 HTTP／数据库流程已独立复核 | 暂停、保留和彻底删除在同一事务中先调用 C1 撤权再发执行许可；同一领取重试只执行一次，撤权失败或期间超时会回退授权、审计、快照及任务变更。已实测 binding／保留权益锁先于 host，其他工作区不变；暂停保留成员及权益。27 项相关验证通过，五个最终容器和三个监听已清理。[复现与边界](../verification/momo-fleet-dispatch.md#restriction-before-an-execution-grant)。尚未执行真实主机操作、网关撤销 worker 或平台生命周期最终确认，派发默认关闭。 |
| Fleet 控制台登记与进度 | 原请求恢复、运营查询和租户进度已独立复核 | 新 Nuxt 候选 `803cb8d8…` 实测提交后丢失响应、撤销主机、刷新并逐字节重试，数据库仍只一条任务及 outbox；租户页区分整批进度和生命周期，跨工作区与组织旧响应隔离，撤权、窄屏和明暗主题通过。活跃和终态是预置记录，未执行主机任务；先前已删除工作区查询与主机清单仍各自保留。[本轮范围与证据](../verification/momo-operator-console.md#fleet-登记原请求恢复和租户进度)。 |
| Fleet 运行时种子交付 | 平台与主机 HTTPS 客户端范围已独立复核 | 创建／恢复任务按主机 generation、凭据 revision、claim、工作区和租期加密交付；同请求重试不换 binding/token，ACK 清密文并支持丢响应重放。真实 PostgreSQL／HTTP 与 TLS 断线实测均保留，过期撤权提交且不影响替换 binding。工作区仍是 `provisioning`，实际安装、readiness、激活和终态仍开放。[契约与证据](../verification/momo-fleet-seeds.md)。 |
| Fleet 首次创建预留 | 持锁预留与种子命令对接已独立复核 | 真实 TLS／PostgreSQL 将登记任务的固定 slug、创建时间和种子绑定为无明文 token 的命令；Linux native owner 在 OS 操作前持锁预留 UUID、UID／GID、目录和双端口，精确重试不重复写，三处持久写入后丢响应均保留恢复占位。源码、原始流程记录和补录的受影响检查已复核，8个容器及相关进程、端口已复查清理。此项未创建账号或启动服务；仅支持 genesis 上首个未完成 provision，后续任务、OS 执行和终态仍开放。[范围与复现](../verification/momo-fleet-provision-reservation.md)。 |
| Fleet 运行时健康身份 | 实际隔离进程与独立复核通过 | 运行时启动时读取绑定工作区的私有健康配置；专用凭据只允许读取诊断身份，错误凭据拒绝，配置 API 仍拒绝，托管 readiness 仍 503、完整健康检查仍失败。36项相关检查及实际进程日志已复核，进程、私有目录和端口已清理。此响应只报告启动配置，不证明安装字节、systemd 监听归属或运行终态；既有 Linux 归档不含本改动，最终候选需重建。[范围与复现](../verification/momo-fleet-health.md#runtime-diagnostic-response)。 |
| Fleet Linux 冷准备 | 冻结执行器的实际 OS 流程已独立复核 | 5个隔离 Linux 场景验证真实 native 预留后创建独立数值账号、私有 runtime／health 文件及 root 配置；账号冲突、发行文件损坏和错误种子拒绝，真实只读 passwd 故障保留部分账号资源并记录 unknown/recovering。12个容器及4个 TLS 目录已复查清理。[冻结候选与复核](../../.superpowers/sdd/2026-11-23-momo-fleet-provision-executor/independent-review.md)替换了 systemd 工厂且使用合成 HTTPS 响应，未连真实平台数据库，也未启动、ACK 或完成创建；后续真实 worker 接线变更形成新候选，不能继承本项通过。 |
| Fleet 真实 worker 冷准备组合 | 原实际流程已独立核对，传输修复局部复核通过 | 固定 systemd parent／产品 worker、同一 native 持锁 session、真实 HTTPS 平台及 PostgreSQL 已完成停止状态冷准备；同一883文件候选还实测监视器故障时封闭、账号子进程和 worker 退出、保留 unknown/recovering。systemd 单元文件仅 root 私有暂存，模板 masked、Caddy站点文件配置503、无运行端启动／seed ACK／租户 running。原候选的 HTTPS 异常状态缺陷已在独立修复候选关闭；该修复以真实 TLS／合成200响应验传输，没有重跑 PostgreSQL／systemd。两份资格分别归属各自摘要。[流程与边界](../verification/momo-fleet-prepare-integration.md)。 |
| Fleet 创建中断恢复准入 | 平台 observation 与持锁 metadata 两项修复已独立复审 | 平台在登记和领取恢复任务时检查已锁工作区仍为 `provisioning`，四种状态漂移均拒绝，历史精确重试保留原子任务。持锁存储和独立 publication helper 共用精确源 journal 校验，人工处置状态拒绝；同一子任务三处持久化中断可精确接续。两项各有冻结候选、真实 PostgreSQL／TLS 或 Linux native 证据及清理记录，不能拼为完整恢复。授权上下文、恢复 seed、命令绑定与控制台的前置各有独立结果；当前仍需真实产品 writer、中断后 worker、同一 native owner 和 OS 续作的同候选组合。[范围与复现](../verification/momo-fleet-pending-recovery.md)。 |
| Fleet 恢复交付与操作入口 | candidate6 同一开机冷恢复完整流程已独立验收 | 同一冻结归档 `2cfaca50…` 已在真实 Linux／Node24.19、systemd parent／worker／native owner、HTTPS 平台及 PostgreSQL 上跑通：先由产品 writer 保存 v2 token 摘要承诺，再中断实际账号命令；同 parent 切换 selector 用途在 ready／平台请求前拒绝；原租期自然到期后，通过实际 Nuxt 页面登记 HTTP202 子任务。三个物理发布断点均以磁盘原字节重开，实际新 seed 私有文件匹配，确认前持续持锁。完整数据库证明一条恢复材料、两条未 ACK 种子及零终态事件；工作区仍 provisioning、masked／inactive／PID0。正常停止为 `sealed:false` 且所有本地 I/O／进程 join；专有 VM、数据库与监听已精确清理。原审查者已核对同一候选完整证据并接受冷恢复范围；此前 actual1–5 保持演练归属。运行时启动、readiness、激活与实际入口503仍未验收。[最终独立复核](../../.superpowers/sdd/2026-11-23-momo-fleet-actual-cold-recovery/independent-review/final-actual6.md)。 |
| Fleet 冷恢复组合收口 | 三项源码修复与 candidate6 同候选实机组合均已通过独立复核 | 主流程 fix1 的逐写 authority／租期门槛、借用失效与物理锁释放分离，以及 selector 承诺绑定的 v3 准入已通过源码复核；私有 helper fix5 与 HTTPS transport fix2 分别通过原审查者定向复核。candidate6 的929个冻结文件和897个部署条目、199项受影响检查及完整 server 类型／scoped lint 已核对。最终安装 wrapper 在同一 guest 的真实 IPv4 TLS 与域名 DNS／SNI 八项场景通过，包括 socket 关闭后仍等待已发起 DNS 回调。三断点续作、持锁确认、完整数据库与精确清理已由原审查者独立复核，最终报告摘要 `f5908ce8…`；结论只覆盖本候选冷恢复，不借用旧候选结果。[冻结预审](../../.superpowers/sdd/2026-11-23-momo-fleet-actual-cold-recovery/independent-review/final-actual6-intake.md)、[原始证据索引](../../.superpowers/sdd/2026-11-23-momo-fleet-actual-cold-recovery/review-package/review-package.json)。 |
| Fleet 启动前围栏 | candidate4 首次创建／同开机恢复完整流程已独立验收 | 冻结产品归档 `ca5b5157…` 与候选 `6582bb0b…` 在两个独立VM完成实际worker应用／读回后的中断。正向重开仅3条只读命令，采用相同内核规则并确认一次；缺表分支仅清单读取，在原授权仍有效时持锁保存unknown，未修补，后续真实准入拒绝。16项UID／双端口／双协议栈探针通过，数据库均无ACK或终态，租户仍masked／inactive／PID0；两次资源均精确清理。原审查者终审 `69f8a62b…` 核对275项原始证据、冻结及部署文件后通过。本项只覆盖首次创建，保留数据／多工作区／增量更新／重启／运行端启动仍开放。[流程与复现](../verification/momo-fleet-fence.md#held-worker-first-provision-recovery)。 |
| Fleet 诊断运行包 | 固定包、用途受限诊断及离线来源补验已独立通过 | 新归档 `80a5e837…` 在启动前OS禁网的独立容器中完成真实安装、进程／套接字和诊断HTTP验证。fix1以完整类型／链接清单、固定缓存和OS禁网重建，npm、Linux归档及安装清单均逐字节相同，原审查者 `a477afff…` 已接受来源及同产物证据复用；原运行两项历史缺口仍保留。五个确切容器和两个私有构建目录已清理。此项不证明systemd首次启动、root安装或托管接入。[资格与复现](../verification/momo-fleet-health.md#packaged-linux-diagnostic-response)。 |
| Fleet 受限诊断首次启动 | 完整接线及两项修复已独立复核并应用本地，首次启动未验收 | [fix1候选](../../.superpowers/sdd/2026-11-23-momo-fleet-contained-startup/fix1/HANDOFF.md)冻结111个源码文件；原生门控、持久化一次许可、真实worker/checker接线和关闭等待已实现，原审查F1–F4的源码缺口已关闭。新增畸形高位字节误判已由[四文件修复及复核](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/framing-supplement-review.md)关闭。限定站点CA纳入不可变身份，保留正常TLS验证。Noble加载器同一文件的两个合法别名另有[单文件修复](../../.superpowers/sdd/2026-11-23-momo-fleet-contained-startup/loader-supplement/HANDOFF.md)，逐一核对规范路径、设备／inode和字节，未弱化不同库拒绝。编译及局部进程／套接字检查不等同实际首次启动；42个源码文件已按冻结字节应用本地工作区并保留应用前备份，未提交／推送或部署原生二进制。另在专用VM完成四个依赖安装后的loader测量并清理，缓存确实变化，[精确范围已独立验收](../../.superpowers/sdd/2026-11-23-momo-fleet-loader-prereq-review/actual1-review.md)。构建入口已支持三个产物；[八输入／三产物测试与文档补充件](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/builder-supplement-review.md)已独立通过并应用，本项不重复编译。独立的[同连接被动HTTP专项复核](../../.superpowers/sdd/2026-11-23-momo-http-witness-supplement-review/fix1-review.md)已关闭序号12落盘时连接存续、完整响应先收到、报文序号与内核socket绑定三项源码缺口；正向夹具的有限版本接线已独立通过。首次Linux实测在Caddy子进程双JSON输出处失败；[单行协议修复](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/enclosure3-review.md)已复核，第二次实测通过Caddy和恢复任务步骤，但观察器在armed前退出，尚未发布诊断请求。[固定失败阶段码与有限接线补充](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/enclosure4-review.md)已独立复核；第三次实测定位到 `native-object-load`，仍未 armed 或发布诊断请求，errno／具体程序及拒绝原因尚未确定。该加载调查及后续观察器工作已按用户最新复用策略暂停，保留原失败证据，不再作为本轮接入前置。三次VM、数据库、平台目录及端口均已清理核对，第三次保留[明确失败阶段与清理记录](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/diagnostic-positive-actual-3/root-failure-postcheck.json)；另保留[首轮](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/diagnostic-positive-actual-1/root-failure-postcheck.json)和[第二轮记录](../../.superpowers/sdd/2026-11-23-momo-fleet-pending-recovery/diagnostic-positive-actual-2/root-failure-postcheck.json)；[组合待测包的958文件来源闭包](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/source-closure-review.md)已独立通过；正向实际首次启动仍待完整夹具复核与执行。真实工作进程的接收端替换注入被执行代理以服务冒充风险拒绝，未重试或转交；该负向分支仍未验收。管理器任务仅作上下文；诊断不授予托管readiness、访问、ACK或激活。[实施边界](../../.superpowers/sdd/2026-11-23-momo-fleet-contained-startup/fix1-bootstrap-brief.md)。 |
| Fleet 旧安装重开 | fix1 冻结候选的同次开机只读准入已独立复核 | 原五项审查问题已关闭。实际 worker 在竞争锁持有、有效快照漂移和源要求人工处理三个交接窗口均拒绝并回收；恢复原始输入后成功重开，原 reservation 和 revision 2 保持。复审核对188项 fix1、69项未变原始凭据及892个部署文件；结果只归属 fix1 冻结闭包。未验收恢复执行、seed ACK、激活、实际 HTTP 503、重启系统或 recover 子任务重开。[复审与边界](../../.superpowers/sdd/2026-11-23-momo-fleet-existing-installation-fix1/independent-review.md)。 |
| Fleet 持锁存储 owner | 产品存储往返及显式打包已独立复核 | Linux arm64／Node 24.19.0 上验证真实竞争锁、双工作区保留终态发布和重新打开，预留 UID／目录／端口保持；严格 CAS、fsync／读回和产物 slot 已验证。checkpoint 是合成记录，不证明服务停止或账号操作；生产 supplier 仍 `retirement_required`，前任及排队 writer 退休、安装准入和监督恢复仍开放。[复现与范围](../verification/momo-fleet-store-owner.md)。 |
| Fleet 进程托管与交接 | 产品 supervisor 限定范围已独立复核 | 固定 ChildProcess 在退出、close、IPC 和两个输出管道全部关闭后才启动后任；实际 Linux owner/session 的9场景通过，原产品 worker 仍拒绝且不改存储。故障后拒绝重启，5个容器已复查清理。可信新安装、旧 writer／队列退役及生产 supplier 仍开放。[复现与证据](../verification/momo-fleet-owned-supervisor.md)。 |
| 工作区显式成员管理 | 平台与生产控制台流程已独立复核 | 组织管理员可添加、调整和移除显式授权；原请求重试返回历史回执再读当前状态，真实降权后转只读、末位管理员保护、超过50人的分页排重已实测。Nuxt候选 `495d6004…` 的同轮证据与清理已核对；主机allow-list同步、真实托管及Fleet组合仍开放。[复现与边界](../verification/momo-workspace-portal.md#平台工作区成员管理)。 |
| Fleet 新空主机安装准入 | 限定安装与实际产品 worker 已独立复核 | 独立 native installer 持安装锁发布空store、安装journal和实际parent绑定；Linux arm64／Node24.19.0 的实际worker首开、读、关闭及同parent后继通过。18场景，12容器已复查清理；只支持无活跃systemd/system bus的新空主机，普通systemd、parent恢复、非空store及实际任务仍开放。[证据与边界](../verification/momo-fleet-fresh-host-admission.md)。 |
| Fleet 普通 systemd 空主机准入 | 冻结准入候选已独立复核 | Ubuntu arm64／systemd255 的实际 PID1→parent→产品 worker→native store 流程及16项场景通过；前任完整关闭 IPC／输出／exit／close 并 join 后才启动同父后继。旧安装、旧进程、unit／job冲突拒绝，监视故障封闭；安装锁仅正常关闭时保持到 join，异常路径的文档已修正。13个容器与专有 VM 已复查清理。[本轮证据与范围](../verification/momo-fleet-systemd-parent-admission.md)。仅支持空 genesis 和同一存活 parent；真实任务、非空重开、重启恢复仍开放，新组合另验。 |
| Fleet systemd 原生构建入口 | 真实 Linux 构建及独立复核通过 | 新增仓库内显式 builder，校验独立 compiler／源码输入、构建期间变化及 ELF 架构，原两产物源码快照输出严格三文件目录；当前构建入口已支持八输入／三产物和四文件目录，其[测试及文档同步补充件](../../.superpowers/sdd/2026-11-23-momo-fleet-first-start-fix1-review/builder-supplement-review.md)已独立复核并应用。固定 Linux arm64 夹具完成真实编译及 readelf 检查，两个容器已复查清理；系统头文件和链接库由固定镜像供应，未逐项锁定。[构建及复现](../verification/momo-fleet-systemd-native-build.md)。本项仅覆盖列明的原生源码快照，主机包接线、实际安装及最终候选仍需分别验收。 |
| Fleet 数值 UID 隔离 | 独立规则与真实 VM 租户边界已独立复核 | 固定归档的双工作区共享 loopback，各自 API／webhook 可达、互访拒绝；另有 IPv6 listener、直接／systemd 文件权限、保留状态及用户名重映射检查。4个 VM 已精确清理；Caddy 仅数值 UID 进程，未验外部 TLS，生产 CLI 尚未接线，完整生命周期仍开放。[范围与证据](../verification/momo-fleet-fence.md)。 |
| 房间自动记忆预算 | 自托管源码流程已独立复核 | 一条房间消息估算 $0.003 达到上限，helper 请求为 0、笔记不变；提额后只捕获新消息，单次 helper 报告 $0.01，两条房间消息合计账本 $0.016。运行时和三个端口已清理；未改变产品代码，不计为最终安装包或其他模式验收。[复现与证据](../verification/spend-cap.md#source-fixture-room-capture-reaches-the-cap-and-resumes)。 |
| 原生在途压缩预算 | 自托管源码流程已独立复核 | 假 Claude 的第三 turn 在原生 PreCompact 暂停时降额，新 turn／Compact now 均 409，helper 未派发；在途 turn 只增一条 $0.01。重启保留同会话和唯一压缩记录，提额后四行共 $0.04。8 个 PID、2 个端口和临时目录已复查清理；不拆分 CLI 内部压缩费用，不证明可取消在途 provider 请求，最终安装候选及其他模式仍开放。[复现与证据](../verification/spend-cap.md#source-fixture-native-compaction-already-in-flight)。 |
| Cloud home月度预算 | 两文件修复与personal源码实际闭环已独立验收 | 原先保存预算后仍可超额新调用的缺口已修复；仅预算支持开关变化，模型及托管授权规则不变。run04实测50%提醒、到顶的新发送／Compact now／webhook拒绝、真实在途请求估价超限、定时任务失败、记忆模型步骤暂停、同数据正常重启及提额后一次新调用，累计报告 `$0.03` 加估价 `$0.004`。原审查者 `cd2ee643…` 核对同源码原始记录与全部资源清理后接受此范围。同上限收费后的跨重启提醒去重和进程内UTC跨月已有独立验收；Team管理员通知缺口已修复并在同一80文件源码图完成接口及独立页面补充验收。其他凭据组合和最终运行包仍开放。[流程与复现](../verification/spend-cap.md#cloud-home-source-budget-lifecycle)。 |
| Cloud home模型供应 | H5 本地全量验收通过 | 同一冻结候选 [七项矩阵全部通过](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/protocol-results.json)。Home 和 Team 的三种模型流均有实际回复，各模式扣 49、49、69 点测试额度，另一钱包不变。两次浏览器配对、六个指定会话解密核对、工具隔离、成员撤销、密钥轮换、实际断联和进程中断恢复通过。夹具资源已清理，专用 VM 已停机。生产渠道与多节点撤销不在本轮范围内。 |
| People / Slack兼容入口 | W5范围源码审查通过，实际托管组合验收未完成 | root重跑4项平台HTTP/配置通过；另有11项runtime、72项控制台、18项代理及5组浏览器记录，已补齐runtime Slack探针接线。显式成员增删与角色变更的独立平台／控制台流程另列；主机配置同步未完成；真实多租户Bot权限/会话撤销组合仍未证明，生产托管授权保持关闭 |
| 公网部署入口 | 真实TLS账号、机器及桌面模型入口已验证；支付与托管组合仍开放 | 账号/机器入口同域与分域18组、121项HTTP断言通过；新增原生模型同域与分域26组、185项HTTP断言及独立复核通过，三协议逐笔账单与每种拓扑546额度扣减一致。7个精确容器ID已确认清理。回调默认关闭8组边界通过；三个Linux arm64候选镜像已构建。上述结果不包含支付、托管认证或生产部署验收 |
| 本地发布候选 | 私有 npm 自托管与独立 Linux arm64 离线安装通过；桌面为较早的内容候选 | v4（树 `2a0e1f22…`）从 PATH 启动实际 npm 安装、对话、重启、BYOK、跨月提醒和记忆任务。另用 v4 组装自带 Node 的[离线包](../verification/momo-linux-offline.md)，联网装配与禁网重放字节一致，摘要 `2592535f…`；UID 10001 在无系统 Node/npm 的禁网环境完成安装、原生依赖加载和启动。它不含后来新增的 H5 入口，也未接入 Fleet。共享产物未替换；未签发或发布。见[候选与边界](../verification/momo-release.md)。 |
| 迁移与恢复 | 五组件文件恢复及备份后撤销重放通过；联合运行恢复未完成 | 原五组件与损坏归档结果保留。新增同一停写点恢复后、开放入口前的两条撤销重放：旧head拒绝且不改库，当前head应用2条，重复应用0条；成员404、安装401、未撤销主体200，原扣费32点保留，新调用后64点。[本轮证据](../verification/evidence/momo-release-2026-11-23/coordinated-revocations.json)及[独立复核](../../.superpowers/sdd/2026-11-23-momo-fleet-recovery/coordinated-revocations/independent-review.md)。Fleet仍为合成文件；平台worker、真实Fleet/托管绑定、生产撤销权威及可移交备份集仍开放。 |
| 移除enterprise目录 | 迁移与发布验收方案已完成，删除未开始 | 已覆盖dry-run迁移、可信代理、旧测试退役、包内清查及恢复演练；E1–E6、N1全部通过后才删除 |

## 当前验证边界

测试使用临时HOME、独立数据库、合成账号、假模型上游及明确的fixture端口。没有使用用户日常工作区、真实余额、邮件或支付渠道。已结束的浏览器fixture均已清理。

网关原生协议验收、管理扩展验收、平台集成和浏览器结果各自记录；不能由其中一个通过推断完整商业平台已可上线。工作区登记只保存元数据，不能视为已经创建Linux运行实例。

## 完整方案的收口门槛

下面区分已有单项通过记录与尚未完成的组合验收。单项通过后如相关源码发生变化，最终候选仍需绑定源码摘要并复验；没有将计划中的复选框统一改为完成。

| 替代项 | 当前门槛 |
| --- | --- |
| E1 品牌 | 私有 npm 两个独立完整界面验证名称、Logo、强调色、图标、标语及帮助地址；独立覆盖托管公开页默认/非法回退与断联重启、Nuxt 两账号保存及应用。完整已登录托管首屏链路仍依赖 E3。 |
| E2 工作区生命周期 | Linux systemd 的固定选版、单实例重启及停止／禁用已有实机证据。candidate6 的产品 writer、真实 worker、HTTPS 平台和 PostgreSQL 在同一开机完整验证了中断首次创建的冷恢复，包括控制台登记、三处物理断点续作、持锁私有文件确认、完整数据库及精确清理，并通过最终独立复核；未启动运行端。平台显式成员变更与生产控制台也已独立复核。同一持锁worker的围栏应用、真实读回、中断后只读采用及缺表拒绝已由candidate4完成独立实机验收；仍仅首次创建／同开机。主机成员同步、实际创建至运行、暂停恢复、保留／彻底删除、逐实例健康与升级回退仍未验收。 |
| E3 托管登录 | 平台handoff已有通过记录；C2修复独立复核受自动审核限制，未验收 |
| E4 预算 | 私有包已实测 BYOK 报告价、估价、在途超额、提额恢复、409、跨月与重启提醒去重。v4 的同引擎记忆整理、自动捕获，以及独立 helper 的记忆整理、自动捕获、技能审查和直接会话压缩分别有验收证据。源码后续修复了 Compact now 缺少 `spend_cap`，并在 Claude 原生摘要启动前重查预算；[范围及复现](../verification/spend-cap.md)。自托管房间自动捕获的预算暂停及提额后新消息恢复已独立复核；原生在途压缩的降额拒绝新调用、聚合 turn 归账及重启恢复也经独立复核。房间成员上下文重置在达额时保留请求、新发送及已排队工作拒绝、提额后仅一次新会话恢复的隔离流程也已独立复核。Cloud home保存预算却不执行的缺口已修复并通过personal源码实际闭环独立验收，包含到顶拒绝、真实在途估价超限、自动入口暂停、重启持久化与提额恢复；同上限收费后的跨重启提醒去重和进程内UTC跨月已另经原审查者验收；Team私有会话触发预警但管理员收不到通知的缺口已修复；管理员live／history／replay、成员排除、读取权限、实际收费后重启去重和达额409已独立验收。另一个同源码的单次扣费页面场景验证预警回调和通知条目打开Spending、可见原会话不变；系统通知使用替身，未验真实OS投递。其他运行模式组合与最终安装候选仍开放，CLI 内部请求不能单独取消或拆分费用。这些局部记录不能合并成最终候选通过。 |
| E5 售价和报表 | 私有 Nuxt 生产页面的价格优先级、缓存、已知/估算成本与售价、零价/缺价、两个币种及实际 CSV 下载通过。响应头前取消、另一当前构建的正文部分传输后断开与同快照重试分别有独立证据；后者采用公开说明的本地 Nitro 传输替身，账本保持、权限拒绝均通过独立复核。各记录保留自己的候选归属。运行时估算与网关实扣分开；所有运行模式组合仍开放。 |
| E6 关联能力 | 已有readiness、共享授权、模型和People/Slack的单项记录；真实托管组合仍开放 |
| N1 OIDC | 协议、关联、两签发方HTTPS浏览器夹具已验收；生产IdP配置属于外部接入，未配置 |

| 最终验收编号 | 当前缺口或边界 |
| --- | --- |
| A01 品牌 | 两个自托管完整界面显示各自品牌和支持链接；托管公开页及两账号设置分别验证，不等同已登录托管完整首屏或原生桌面启动。 |
| A02 账号/组织 | 基础HTTP与控制台有通过记录；真实托管组合依赖E3/E2 |
| A03 设备 | A1–A4有通过记录；A5系统加密由用户暂缓，不能计入通过 |
| A04 托管登录 | C2复核未完成，生产授权关闭 |
| A05 OIDC | 本地协议及浏览器范围已通过，未配置生产IdP |
| A06 Fleet | 保留登记、计划、排队任务和已删除工作区查询已有证据。固定 arm64 包和[两工作区 systemd 选版](../verification/momo-fleet-release-selection.md#actual-systemd-selection)通过：alpha 启动所选包，beta 保持。新增独立数值 UID 围栏在真实 VM 通过双工作区网络／文件边界与保留状态检查，进程 supervisor 的确切 child 交接也已独立复核；新空且无活跃systemd主机，以及普通systemd空genesis准入分别有独立结果。新增真实worker／同一native持锁session／平台数据库冷准备及中断流程已按原摘要独立核对，后续传输修复另有局部复核；仅root私有暂存，未启动／ACK／确认创建。非空重开、旧前任退役、托管健康、升级回滚及完整生命周期仍未通过。 |
| A07 原预算 | v4 自托管的 BYOK、提醒、同引擎后台记忆，以及跨引擎 helper 记忆整理、自动捕获、技能审查和直接会话压缩各有隔离证据。另有源码级手动压缩 409 及排队原生摘要预算回查的修复结果。新增自托管房间自动捕获的暂停／恢复／费用归账已独立复核；另有原生在途压缩的降额拒绝新调用、聚合 turn 归账及重启恢复独立证据。房间成员上下文重置的达额请求保留、新发送／排队工作拒绝、提额后一次新会话恢复流程也已独立复核；所有运行模式组合及包含修复的最终安装包尚未验收。CLI 内部请求不能单独取消或拆分费用。 |
| A08 原售价/CSV | 私有 Nuxt 页面、两运行端和两份实际下载（各52条、17列）通过；价格优先级变动时已知成本不变。跨 Nitro 的响应头前取消另有证据；当前运营构建还以本地传输替身实测正文96/347字节后断开，同快照重试347字节一致、账本不被读取改变、新快照才见新增行，经独立复核。未证明浏览器下载恢复、活动扫描取消、生产代理及各运行模式组合，也未将不同候选拼为最终通过。[正文中断补验](../verification/momo-workspace-usage.md#csv-body-interruption-2026-11-23) |
| A09 网关 | 管理扩展、三协议及真实 TLS 的隔离记录保留；[H5 全量](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/protocol-results.json)覆盖 Cloud 的跨钱包隔离、原生协议和凭据断点恢复。托管工作区的组合验证与最终发布候选另验。 |
| A10 结算 | 已结算原生 SQLite 钱包恢复前后余额和记录一致；再调用一次新增一条扣费。真实渠道、结算中断时恢复和跨库对账仍开放。 |
| A11 支付 | P1独立复核被自动审核拒绝，G5及完整支付闭环未通过，默认关闭 |
| A12 运行模式 | v4 npm 自托管、v4 衍生 Linux arm64 离线运行包及此前桌面模型桥有独立验收。[H5](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/verified-evidence.json)在同一轮通过两角色的 Cloud Linux 交付及断网重启；托管组合和 macOS 系统加密未验收。 |
| A13 移除回归 | 受限目录仍保留，未进入删除和缺目录回归 |
| A14 关联功能 | People/Slack兼容入口已有局部证据；真实多租户Bot/会话撤销组合开放 |
| A15 运维恢复 | 五组件的隔离文件恢复、独立加密私密材料、原扣费与备份后最新两条合成撤销重放已有同轮结果并经独立复核。仍需真实 Fleet、平台 worker、托管绑定、独立生产撤销权威、可移交备份集以及订单对账/升级回退。上游更新保持人工。 |

## 本轮可复查的结果（2026-11-23）

- [运行包及安装](../verification/momo-release.md)：v2/v3 归档、v4 安装与预算回归、Linux 解包启动及早期 macOS 内容检查分别标识。
- [预算与跨月提醒](../verification/spend-cap.md)：0.018 USD 报告成本、0.0048 USD 在途估价和显式零价均经假模型真实请求验证。
- [控制台用量与 CSV](../verification/momo-workspace-usage.md)：同批数据的已知成本始终为 0.375 USD；价格表变化后的售价合计分别为 51.05、57.80、69.30 USD。断开连接后重试的 347 字节 CSV 与对照一致。
- [平台与模型钱包恢复](backup-restore.md)、[独立工作区恢复](../verification/workspace-backups.md)：已有单项记录及[五组件恢复报告](../../.superpowers/sdd/2026-11-23-momo-fleet-recovery/final-run/report.json)和[归档损坏负对照](../../.superpowers/sdd/2026-11-23-momo-fleet-recovery/postgres-integrity/verification.json)。
- [五组件备份后撤销重放](../verification/evidence/momo-release-2026-11-23/coordinated-revocations.json)：在开放前拒绝旧head、重放两条撤销，重复执行不改库；成员和安装分别404/401，未撤销主体可用，恢复后只新增一笔原生扣费，已独立复核。
- [Cloud H5 全量验收](../../.superpowers/sdd/2026-11-21-momo-cloud-home-models/H5-evidence/full-arm64-2026-11-23/verified-evidence.json)：固定运行包树 `5ddd7115…`、New API 二进制 `42a08219…` 和本轮源码/控制台摘要；七项矩阵、逐笔扣费及 VM 停机收据见[复现与范围](../verification/momo-cloud-home-models.md#2026-11-23-local-qualification)。
- [Fleet systemd 实测](../verification/momo-fleet-release-selection.md#actual-systemd-selection)：固定产物在两工作区安装，实际只切换并重启 alpha；记录两个进程组、端点及清理结果。
- [Fleet 停止状态实测](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-stopped/verification.json)：停止但未禁用时拒绝确认；停止并禁用后保留 alpha 数据、确认原进程退出，beta 保持健康，VM 已清理。
- [Fleet 空存储重新打开](../../.superpowers/sdd/2026-11-23-momo-fleet-store-reopen/verification.json)：11个固定 Linux arm64/Node 24.19.0 场景，锁与文件内容不变，坏状态在同步前拒绝，12个容器已清理；生产监督与普通任务仍未验收。
- [Fleet arm64 离线发行](../verification/momo-linux-offline.md#fleet-离线发行本地验收)：锁定构建依赖、核对运行时锁与原生模块后的候选 `8b71ba8e…` 装配与禁网重放字节一致，通过 28 项目标检查并确认清理。同一归档的[私有安装与收据](/Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-23-momo-fleet-private-install/qualified-package.json)在删去暂存后经新进程复用，重核 2,719 个文件；未触发激活。

## 文档入口

- 架构与完整替代矩阵：`docs/superpowers/specs/2026-11-21-momo-platform-enterprise-replacement-design.md`
- 当前网关管理计划：`docs/superpowers/plans/2026-11-21-momo-gateway-management.md`
- 下一阶段运行时计划：`docs/superpowers/plans/2026-11-21-momo-runtime-platform.md`
- 主机管理计划：`docs/superpowers/plans/2026-11-21-momo-fleet-replacement.md`
- 工作区设置与软件权益：`docs/superpowers/plans/2026-11-21-momo-workspace-console.md`
- 支付与充值：`docs/superpowers/plans/2026-11-21-momo-payments.md`
- 迁移、移除与本地发布验收：`docs/superpowers/plans/2026-11-21-momo-migration-release.md`
- 原生模型价格说明：`docs/superpowers/plans/2026-11-21-momo-model-pricing.md`
- 企业登录：`docs/superpowers/plans/2026-11-21-momo-oidc.md`、`docs/verification/momo-oidc.md`
- 运营查询、品牌模板与审计：`docs/superpowers/plans/2026-11-21-momo-operator-console.md`
- 官网对接：`docs/platform/website-integration.md`
- 测试入口与清理要求：`docs/verification/README.md`

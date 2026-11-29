# MoMo 个人常驻：2026-11-30 实际部署记录

本记录仅覆盖本轮同一候选、专用演示账号和数据目录的实际结果。部署目标为新建 Ubuntu 22.04 amd64 主机 `101.200.154.169`；Mac 日常应用与数据未用于验证。企业替代方案保持后续计划，不以本轮个人流程完成企业验收。

## 候选与部署边界

| 项目 | 固定身份／位置 |
| --- | --- |
| Runtime 归档 | `momobot-0.1.174.tgz`，23,344,677 bytes |
| Runtime SHA-256 | `843ffa3ffa6e5a23ab16e739f3a9fcde730e89ff92b1b120c0c87587244a61e8` |
| 本地归档 | `/Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-30-momo-personal-always-on/candidate/archives/momobot-0.1.174.tgz` |
| 构建收据 | 同目录上级 `evidence/candidate-receipt.json`、`evidence/final-integrity.json` |
| 服务器入口 | `/opt/momo/releases/personal-20261130-843ffa3/node_modules/momobot/cli.js` |
| Node | `/opt/momo/node-v24.13.0-linux-x64/bin/node` |
| 专用数据目录 | `/var/lib/momo-runtime/personal-demo` |
| 环境 ID | `af200cc6-aea6-4997-8bf7-656c4918c4af` |
| 平台／控制台权限修正版 SHA-256 | `af1d552df962ab287078ce6884e6325bbb95a480d10857dbdfcce7c7d0cc02ce` |
| New API 扩展二进制 SHA-256 | `1e3934b954ac0be983509002fcdbb019f58973978cc7eb91364220870401da03` |

运行包不含 `enterprise/` 源码，使用普通配对与个人模型接入。`momobot`、`momo-gateway`、`momo-platform`、`momo-console`、`momo-mail`、`momo-synthetic-model` 六个服务已启用并启动，应用入口仅监听回环，通过固定主机指纹的 SSH 通道访问。

平台原 PostgreSQL 14 数据库已应用冻结的 24 份迁移。曾出现平台账号无法遍历迁移目录的问题：归档保留了私有 stage 的 `0700`／uid501。部署公共构建文件已规范为 root-owned 目录 `0755`、文件 `0644`；权限修正版仅改变归档元数据，产品文件字节不变，私有配置仍为 `0600`。

## 已观察到的完整流程

| 流程 | 实际结果及对应标识 |
| --- | --- |
| 普通连接与授权 | 普通配对成功；Ask 模式下对固定测试文件的一次 MCP 写入经用户授权后完成，文件 SHA-256 为 `47ff2c5313137ec17f00871d3112e8e0ef325a7e562edf6bdd7417693eb691a7`。见 [文件读回](evidence/momo-personal-always-on-2026-11-30/fixed-file-result.json)。 |
| 控制台与平台密钥 | `momo-demo@example.test` 经原 OTP 登录，使用原创建、交付、确认接口完成测试密钥流程；个人钱包 `6866e506-f718-401f-a2ac-1ebef6954c71`。未以管理接口创建结果或 SQL 补写代替平台操作。 |
| 原界面创建与到期执行 | Electron 自动化页通过“新建 → 自己设置 → 一次 → 保存”创建北京时间 00:55 的任务；routine `8719303d-44f4-4b4d-a4ad-f5adf22a563e`、run `c6b8852b-f2ef-4e99-abe1-632172d3dfee` 为 `completed`、`triggerSource=schedule`、`manual=false`。界面“最近的执行”展示同次成功结果；未调用“立即运行”。见 [界面创建任务](evidence/momo-personal-always-on-2026-11-30/ui-created-routine.json)。 |
| 桌面退出后到期运行 | 独立演示桌面的精确 PID `97507` 于 `2026-11-29T16:34:48Z`（北京时间 2026-11-30 00:34:48）确认退出；routine `1fb6352c-2fd4-443a-a9c7-6266b6f3bdec` 的 scheduled run `dac8922f-be48-46a9-9682-efed2c7a3f7f` 为 `completed`。 |
| 进程退出后的 systemd 恢复 | `MainPID` 从 `9276` 变为 `10873`，`NRestarts` 从 `0` 变为 `1`，环境 ID 保持不变；随后 routine `f7e45ae7-b91c-4fb8-961d-40d2c2c818b5` 的 scheduled run `1822a82b-4da6-48ff-936b-2cda4baa5d3e` 为 `completed`。该项不代替主机重启验收。 |
| 主机重启后的恢复 | boot ID 从 `fe983d16-2063-47c3-a0c7-94a4235896db` 变为 `fd5492b9-3b56-400c-9546-f259b6d78720`；六个服务开机自启，环境 ID 和原历史保持。停机期间到期的 routine `7dee5ebf-89a1-4d05-a767-e26dbac18597` 产生 run `2a6c3ebd-b2aa-4a86-917c-0a0219355a7d`，状态 `completed`、`triggerSource=schedule`、`manual=false`。见 [重启前](evidence/momo-personal-always-on-2026-11-30/host-reboot-before.json)／[重启后](evidence/momo-personal-always-on-2026-11-30/host-reboot-after.json)。 |

专用文本 bot 为 `cd18e326-750c-41ac-af13-8007500349da`，thread 为 `fa36cd2f-2ca0-40b3-8e3e-deb6dcb3350e`，使用 Ask 模式且 MCP 列表为空。上述离线文本调度与独立的一次 MCP 授权写入分别记录，不将无工具文本任务称为已验证任意服务器工具。

独立桌面已重新连接同一工作区并展示定时结果，控制台可查看平台测试密钥和实际测试用量，New API 首页可打开。离线证据见 [桌面退出](evidence/momo-personal-always-on-2026-11-30/desktop-offline-confirmation.json)／[到期运行](evidence/momo-personal-always-on-2026-11-30/offline-scheduled-confirmed.json)；进程恢复见 [重启计数](evidence/momo-personal-always-on-2026-11-30/process-crash-recovery.json)／[后续调度](evidence/momo-personal-always-on-2026-11-30/process-recovery-scheduled-result.json)。

## 2026-11-30 收口：资料任务与授权边界

普通浏览器经同一 SSH 转发，在不提供会话的情况下请求 `/api/bots`、`/api/routines` 均实际返回 **401**；原独立 Electron 仍可使用已配对会话连接同一环境。见[未配对拒绝](evidence/momo-personal-always-on-2026-11-30/unpaired-access-denied.json)。

资料样例使用原运行包、原定时器与既有 Ask 审批机制，新增的只是本轮专用只读 MCP 和独立合成 provider：

- bot `6653c015-cdb6-48d6-9da8-4c552f33d022`，routine `94d83a6f-8e67-4860-bce6-4c470def383a`。
- 固定输入 `/var/lib/momo-personal-demo/sample-task/input.json`，包含新生成 sampleId、三项无秘密资料和金额；工具不接受路径参数，也不提供写入操作。
- 实际 scheduled run `3e76e963-2e92-4a82-a084-c04bcec6eed2` 在北京时间 **06:28:53** 到期，先进入 Waiting；在独立桌面点击 **允许一次** 后完成。输出条目数 **3**、合计 **29.5**、sampleId 和来源 SHA-256 均与服务器原文件一致，报告消息已保存并读回。
- New API 对应两条消费记录 `39`、`40`，均属于专用测试 Key `4`、合成渠道 `3`，消费账本各记 3 点，合计 **6 点测试额度**。本次样例没有钱包余额前后对账；provider 的 token 数是合成数据。
- 原界面的“最近的执行”显示本次成功，打开后可见授权、摘要和来源。没有用 Run now、脚本预写摘要或数据库补写代替任务执行。

首次运行 `5291ab67-2827-4287-94ee-2721377b0955` 在工具读取成功后失败：隔离 provider 没有解开原驱动的 `{ok, result: string}` 包装。只修复该 fixture 解析；失败历史保留。成功运行对应修正版 provider SHA-256 `cfe7c812799c5b5b1a56f25733d1e3cc45dd675023ebe25898a1efcba9ddabac`，MCP SHA-256 `c75c37906f1b0ea20af3f43bcbe30be71dd22b07992408ba08ac64574b970a2b`。运行包及原持续观察 provider、模型、Key、任务、unit 均未修改。

见[完整资料任务](evidence/momo-personal-always-on-2026-11-30/sample-task-success.json)、[首次失败](evidence/momo-personal-always-on-2026-11-30/sample-fixture-initial-failure.json)。这是合成模型对真实工具回执进行固定汇总；**真实智能模型摘要仍未验收**。Ask 授权仅允许本次读取，没有启用全局 Full Access；后续任务没有适用授权时仍会等待用户处理。独立样例 provider 是临时验收进程，已在验收后停止；其专用 routine 暂停、MCP 禁用、渠道 3 和测试 Key 4 停用，结果与历史保留。六个主要服务均 active，原半小时观察 provider 和任务继续运行。见[临时夹具清理](evidence/momo-personal-always-on-2026-11-30/sample-fixture-cleanup.json)。不能据此宣称这项演示依赖已安装开机服务。

此次新接线另补跑同候选既有 `server/openai-tools.e2e.test.ts`，三种兼容驱动的隔离工具回归通过，见[原始命令与范围](evidence/momo-personal-always-on-2026-11-30/openai-tools-regression.json)。它不替代上述 Linux 实际链路。

同候选冻结源码还通过现有隔离 recovery/catch-up 测试，覆盖运行中 SIGTERM 后同 run/thread 恢复为 completed，以及 13 小时过期出现唯一 Missed、没有执行线程并报告到主会话。见[恢复语义范围](evidence/momo-personal-always-on-2026-11-30/recovery-semantics.json)。12 小时边界采用现有测试时间构造，没有伪装成真实等待 13 小时；恢复提示要求检查已完成工作，不能保证任意外部副作用恰好一次。

### Linux 安装包：任务执行中强杀与恢复

同一部署包的 scheduled run `4b8aa972-4230-401e-bbf9-536180e7858c` 在北京时间 **06:30:55** 进入 running；暂停的独立样例 provider 的接收队列实际已有模型请求字节后，才对 `momobot` 的主进程执行 SIGKILL。systemd 主 PID 从 `4422` 变为 `5840`，NRestarts 从 1 变为 2，环境身份保持不变。

恢复后的同一 run/thread 标记 `retried=restarted`，进入 Waiting，通过既有 Ask 机制首次请求本次读取授权；桌面显示检查已完成工作、防止重复动作的恢复提示。点击允许一次后，该 run 完成为 completed，报告保存到原结果会话；只保留一份原 routine 指令和一条该 run 的回执。没有重新创建任务或放宽权限。见[强杀前](evidence/momo-personal-always-on-2026-11-30/inflight-recovery-before.json)、[恢复与等待](evidence/momo-personal-always-on-2026-11-30/inflight-recovery-after.json)、[最终完成](evidence/momo-personal-always-on-2026-11-30/inflight-recovery-completed.json)。

这次中断发生在收到模型响应之前，工具只有只读样例能力；不证明已经产生的任意外部写入具有事务或恰好一次保证。重要外部副作用仍需目标系统的幂等机制和恢复后核对；本轮不新增队列或副作用重放系统。

## 最终独立备份恢复

早期 `/tmp` 恢复目录在主机重启后被清理；最终复测将证据根移至 `momo-runtime` 的持久 HOME，同一脚本与候选再次完成完整流程，以下结论来自最终复测。

最终源工作区导出的加密备份为 563,260 bytes，SHA-256 为：

```text
d14676f6a968e5bd75a4ed87ad4fa4356af3ffa33bac26acbec8438c8b03c19e
```

备份在独立目标 `/var/lib/momo-runtime/momo-personal-restore-zU8fz6` 执行恢复，观察到：

- 六个 routine 恢复后全部暂停。
- 重新配置平台测试密钥并显式启用原一次性任务后，产生新的 scheduled run `3a4156b7-3de8-45e7-bb50-043503e377cf`，状态为 `completed`；其他恢复任务仍暂停，目标进程随后停止。
- 两个线程的七条原始消息，其 `id`、时间、角色、类型和正文逐条一致；三份样例 Markdown 原始字节一致。

首次比较中的额外正文是恢复后新运行生成的报告消息 `1622c31c-0062-4c04-9bc9-ccb1c2404ed6`，已通过该 run 的 `report.messageId` 精确识别；原消息没有丢失或变化。见 [最终恢复事件](evidence/momo-personal-always-on-2026-11-30/restore-final-events.json)／[消息与文件读回](evidence/momo-personal-always-on-2026-11-30/restore-content-readback.json)。

固定 MCP 测试文件 `/var/lib/momo-personal-demo/artifacts/verification.txt` 位于工作区外，不在工作区备份范围；其未进入恢复目标符合备份边界。本项也不包含 New API、平台数据库或私有配置的联合恢复。

## 复现入口

1. 使用 [个人操作说明](../personal-always-on.md) 中固定 `known_hosts`、SSH 转发及独立 Electron launcher。工作区入口为 `http://127.0.0.1:18799`，New API 为 `http://127.0.0.1:18803`，控制台为 `http://127.0.0.1:13001`。
2. 使用本轮测试账号、固定候选和专用数据目录；查看上述 bot、thread、routine 与 Run logs 的实际状态。需要新增验证时使用独立样例任务及文件，不操作日常数据。
3. 复现离线调度时，先记录计划时间与时区，再确认独立桌面精确进程退出；到期后检查 `scheduled` 来源、运行 ID、时间及结果。
4. 复现进程恢复时，记录 `systemctl show momobot -p MainPID -p NRestarts` 和环境 ID，停止精确目标进程，再核对 systemd 恢复、原任务保留及下一次实际到期结果。主机重启另行核对开机服务和后续任务，不能合并为同一结论。
5. 备份按 [工作区备份契约](workspace-backups.md) 导出，仅在新独立恢复目标确认替换和重启。核对正文、历史、文件及暂停状态，重新接入测试模型后显式启用一个样例任务；保留安全副本和两侧比对结果。

以上步骤记录现有操作方式，不授权对日常实例执行破坏性复现。

## 24 小时观察与未完成项

正式观察开始于 **2026-11-30 00:49:12.475 +08:00**，最早 **2026-12-01 00:49:12.475 +08:00** 满 24 小时。routine `c5b773d0-de7f-46df-aa2c-bd653537b4fb` 每 30 分钟只调用合成 `gpt-4o`，使用平台测试密钥（仅允许该模型，2026 年 12 月 7 日到期）。见 [观察起点与候选身份](evidence/momo-personal-always-on-2026-11-30/observation-start.json)。

- 同候选持续观察尚未满 24 小时；截至北京时间 **2026-11-30 06:42:17**，已观察约 **5.885 小时**，窗口内应到期 **12 次**半小时 scheduled run 全部 completed，均为自动 Scheduled，无漏跑或重复到期记录，六项主服务 active。见[最新只读快照](evidence/momo-personal-always-on-2026-11-30/observation-authorized-closeout-progress.json)；早期快照保留。
- 窗口内已补一次独立桌面重连及精确 PID 退出（06:20），其离线期间服务强杀后由 systemd 恢复（06:21），新任务实际到期完成（06:22），桌面于 06:26 重连并显示该结果。原观察定义保持不变，普通恢复事件没有拼接候选或替代观察时长。见[断开](evidence/momo-personal-always-on-2026-11-30/observation-desktop-disconnect.json)、[服务恢复](evidence/momo-personal-always-on-2026-11-30/observation-service-recovery.json)、[重新连接](evidence/momo-personal-always-on-2026-11-30/observation-desktop-reconnect.json)。
- 可确定性演示的模型为合成上游。真实 OmniFlow `gpt-5.4-mini` 历史推理报限流，模型清单读取 200 不代表实际容量。用户已明确本轮真实验收不限制额度；北京时间 **06:40:23** 经 New API 发送一次真实请求，收到 HTTP **502**、`upstream_error / Upstream request failed`。网关日志确认渠道 2 转发失败，请求号 `202611292240226287424928268d9d6XW0420eT`；未继续盲目重试。该次 502 与历史 429 不能认定同一原因，现有客户端错误不足以区分 OmniFlow 网络、协议转换或供应商故障；需要关联脱敏 Ops/服务日志。见[本次授权请求回执](evidence/momo-personal-always-on-2026-11-30/real-model-authorized-probe.json)、[只读诊断](evidence/momo-personal-always-on-2026-11-30/real-model-502-diagnosis.md)及[历史阻塞](evidence/momo-personal-always-on-2026-11-30/real-upstream-blocker.json)。真实资料摘要与工具闭环保持未验收，费用授权已不是阻塞。
- `momo-mail` 是回环 `2525`、仅接受 `.test` 收件人的测试 SMTP sink；没有配置正式邮箱投递。钱包使用测试额度，不表示支付或充值闭环通过。
- 不包含企业托管认证、Fleet、五组件联合恢复、移除 `enterprise/` 或商业发布验收。

脱敏证据已归档于 [本轮证据目录](evidence/momo-personal-always-on-2026-11-30/)，不含密钥、OTP、会话 Cookie 或原始私有邮件。本记录仅确认上述个人演示流程，不表示正式生产环境或真实模型渠道已通过。
